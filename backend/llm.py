"""OpenClaw gateway client — vision + text, sync httpx.

环境变量:
    EDU_LLM_BASE_URL   通过 EDU_LLM_BASE_URL 环境变量配置
    EDU_LLM_API_KEY    required (or .env file)
    EDU_LLM_MODEL      default: openclaw
"""
import base64
import json
import os
import threading
import time
from pathlib import Path
from typing import Any, Iterator

import httpx
from dotenv import load_dotenv

# LLM 网关默认值. 生产环境通过 backend/data/.env 覆盖.
# 支持任何 OpenAI 兼容 API (OpenAI / Azure / 本地 Ollama / 自建网关).
DEFAULT_BASE_URL = "https://api.openai.com/v1"
DEFAULT_MODEL = "gpt-4o-mini"
ENV_FILE = Path(__file__).parent / "data" / ".env"

# 加载 .env. override=False 保证真实环境变量优先, 不被文件覆盖
load_dotenv(ENV_FILE, override=False)


_HTTP_LIMITS = httpx.Limits(
    max_connections=16,
    max_keepalive_connections=8,
    keepalive_expiry=60.0,
)
_TRANSIENT_HTTP_STATUSES = frozenset({429, 502, 503, 504})
_TRANSIENT_ERRORS = (
    httpx.ConnectError,
    httpx.ConnectTimeout,
    httpx.RemoteProtocolError,
)


def _retry_delay_seconds(attempt: int, retry_after: str | None = None) -> float:
    if os.environ.get("EDU_TEST_MODE") == "1":
        return 0.0
    if retry_after:
        try:
            parsed = float(retry_after.strip())
            if 0.0 < parsed <= 5.0:
                return parsed
        except ValueError:
            pass
    return 0.6 * (attempt + 1)


class LLMError(Exception):
    pass


class LLMClient:
    def __init__(self):
        self.base_url = os.environ.get("EDU_LLM_BASE_URL", DEFAULT_BASE_URL).rstrip("/")
        self.api_key = os.environ.get("EDU_LLM_API_KEY")
        self.model = os.environ.get("EDU_LLM_MODEL", DEFAULT_MODEL)
        self._client_lock = threading.Lock()
        self._http_client: httpx.Client | None = None

    def _get_http_client(self) -> httpx.Client:
        with self._client_lock:
            if self._http_client is None or self._http_client.is_closed:
                self._http_client = httpx.Client(limits=_HTTP_LIMITS)
            return self._http_client

    def close(self) -> None:
        with self._client_lock:
            if self._http_client is not None and not self._http_client.is_closed:
                try:
                    self._http_client.close()
                except Exception:
                    pass
            self._http_client = None

    def _headers(self) -> dict:
        h = {"Content-Type": "application/json"}
        if self.api_key:
            h["Authorization"] = f"Bearer {self.api_key}"
        return h

    def configured(self) -> bool:
        return bool(self.api_key)

    # -------- 核心调用 --------
    def chat(
        self,
        messages: list[dict],
        temperature: float = 0.3,
        max_tokens: int = 3000,
        response_format_json: bool = False,
        timeout: float = 180.0,
        max_retries: int = 2,
        disable_thinking: bool = False,
    ) -> str:
        if not self.configured():
            raise LLMError("LLM not configured: set EDU_LLM_API_KEY")
        payload = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
        }
        if response_format_json:
            # OpenAI 兼容: 某些网关支持
            payload["response_format"] = {"type": "json_object"}
        if disable_thinking:
            payload["enable_thinking"] = False

        url = f"{self.base_url}/chat/completions"
        client = self._get_http_client()
        data: Any = None
        for attempt in range(max(0, max_retries) + 1):
            try:
                resp = client.post(url, json=payload, headers=self._headers(), timeout=timeout)
                if (
                    resp.status_code == 400
                    and "enable_thinking" in payload
                ):
                    # 兼容不支持 enable_thinking 字段的 OpenAI 网关：静默去参后重发一次
                    payload.pop("enable_thinking", None)
                    resp = client.post(url, json=payload, headers=self._headers(), timeout=timeout)
                if resp.status_code in _TRANSIENT_HTTP_STATUSES and attempt < max_retries:
                    delay = _retry_delay_seconds(attempt, resp.headers.get("Retry-After"))
                    if delay > 0:
                        time.sleep(delay)
                    continue
                resp.raise_for_status()
                data = resp.json()
                break
            except _TRANSIENT_ERRORS as e:
                if attempt < max_retries:
                    delay = _retry_delay_seconds(attempt)
                    if delay > 0:
                        time.sleep(delay)
                    continue
                raise LLMError(f"network: {e}")
            except httpx.HTTPStatusError as e:
                raise LLMError(f"gateway {e.response.status_code}: {e.response.text[:200]}")
            except httpx.RequestError as e:
                raise LLMError(f"network: {e}")

        try:
            return data["choices"][0]["message"]["content"].strip()
        except (KeyError, IndexError):
            raise LLMError(f"unexpected response: {json.dumps(data)[:200]}")

    @staticmethod
    def _normalize_tool_calls(raw_calls: Any) -> list[dict[str, Any]]:
        if not isinstance(raw_calls, list):
            return []
        normalized: list[dict[str, Any]] = []
        for idx, item in enumerate(raw_calls):
            if not isinstance(item, dict):
                continue
            fn = item.get("function") or {}
            if not isinstance(fn, dict):
                continue
            name = str(fn.get("name") or "").strip()
            if not name:
                continue
            args = fn.get("arguments")
            if isinstance(args, dict):
                args_str = json.dumps(args, ensure_ascii=False)
            elif args is None:
                args_str = "{}"
            else:
                args_str = str(args)
            call_id = str(item.get("id") or f"call_{idx}_{int(time.time() * 1000)}")
            normalized.append({
                "id": call_id,
                "type": "function",
                "function": {"name": name, "arguments": args_str},
            })
        return normalized

    def chat_with_tools(
        self,
        messages: list[dict],
        tools: list[dict] | None = None,
        tool_choice: Any = "auto",
        temperature: float = 0.3,
        max_tokens: int = 2000,
        timeout: float = 90.0,
        max_retries: int = 2,
        disable_thinking: bool = False,
    ) -> dict[str, Any]:
        """OpenAI-compatible function-calling completion (non-streaming)."""
        if not self.configured():
            raise LLMError("LLM not configured: set EDU_LLM_API_KEY")
        payload: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
        }
        if tools:
            payload["tools"] = tools
            if tool_choice is not None:
                payload["tool_choice"] = tool_choice
        if disable_thinking:
            payload["enable_thinking"] = False

        url = f"{self.base_url}/chat/completions"
        client = self._get_http_client()
        data: Any = None
        for attempt in range(max(0, max_retries) + 1):
            try:
                resp = client.post(url, json=payload, headers=self._headers(), timeout=timeout)
                if resp.status_code == 400 and "enable_thinking" in payload:
                    payload.pop("enable_thinking", None)
                    resp = client.post(url, json=payload, headers=self._headers(), timeout=timeout)
                if resp.status_code in _TRANSIENT_HTTP_STATUSES and attempt < max_retries:
                    delay = _retry_delay_seconds(attempt, resp.headers.get("Retry-After"))
                    if delay > 0:
                        time.sleep(delay)
                    continue
                resp.raise_for_status()
                data = resp.json()
                break
            except _TRANSIENT_ERRORS as e:
                if attempt < max_retries:
                    delay = _retry_delay_seconds(attempt)
                    if delay > 0:
                        time.sleep(delay)
                    continue
                raise LLMError(f"network: {e}")
            except httpx.HTTPStatusError as e:
                raise LLMError(f"gateway {e.response.status_code}: {e.response.text[:200]}")
            except httpx.RequestError as e:
                raise LLMError(f"network: {e}")

        try:
            choice = data["choices"][0]
            msg = choice.get("message") or {}
        except (KeyError, IndexError, TypeError):
            raise LLMError(f"unexpected response: {json.dumps(data)[:200]}")
        content = msg.get("content")
        if isinstance(content, list):
            content = "".join(
                str(part.get("text") or "")
                for part in content
                if isinstance(part, dict)
            )
        return {
            "content": str(content or ""),
            "tool_calls": self._normalize_tool_calls(msg.get("tool_calls")),
            "finish_reason": choice.get("finish_reason"),
            "usage": data.get("usage") if isinstance(data, dict) else None,
        }

    def chat_stream_with_tools(
        self,
        messages: list[dict],
        tools: list[dict] | None = None,
        tool_choice: Any = "auto",
        temperature: float = 0.3,
        max_tokens: int = 2000,
        timeout: float = 90.0,
        max_retries: int = 1,
        disable_thinking: bool = False,
    ) -> Iterator[dict[str, Any]]:
        """OpenAI-compatible SSE streaming completion supporting both text deltas and tool_calls.

        Yields:
            {"type": "delta", "text": "..."}
            {"type": "done", "content": "...", "tool_calls": [...], "finish_reason": "..."}
        """
        if not self.configured():
            raise LLMError("LLM not configured: set EDU_LLM_API_KEY")
        payload: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
            "stream": True,
        }
        if tools:
            payload["tools"] = tools
            if tool_choice is not None:
                payload["tool_choice"] = tool_choice
        if disable_thinking:
            payload["enable_thinking"] = False

        url = f"{self.base_url}/chat/completions"
        client = self._get_http_client()
        emitted_any = False

        for attempt in range(max(0, max_retries) + 1):
            content_parts: list[str] = []
            tc_acc: dict[int, dict[str, Any]] = {}
            last_tc_idx = 0
            finish_reason: str | None = None
            retry_without_thinking = False
            retry_transient = False
            retry_delay = 0.0

            try:
                with client.stream(
                    "POST", url, json=payload, headers=self._headers(), timeout=timeout
                ) as resp:
                    if resp.status_code == 400 and "enable_thinking" in payload and not emitted_any:
                        payload.pop("enable_thinking", None)
                        retry_without_thinking = True
                    elif (
                        resp.status_code in _TRANSIENT_HTTP_STATUSES
                        and attempt < max_retries
                        and not emitted_any
                    ):
                        retry_delay = _retry_delay_seconds(attempt, resp.headers.get("Retry-After"))
                        retry_transient = True
                    else:
                        if resp.status_code >= 400:
                            err_body = resp.read().decode("utf-8", errors="replace")[:200]
                            raise LLMError(f"gateway {resp.status_code}: {err_body}")

                        ctype = (resp.headers.get("content-type") or "").lower()
                        if "application/json" in ctype and "text/event-stream" not in ctype:
                            # 某些兼容网关即使传 stream=True 也直接回 JSON
                            raw_body = resp.read().decode("utf-8", errors="replace")
                            data = json.loads(raw_body)
                            choice = data["choices"][0]
                            msg = choice.get("message") or {}
                            text = str(msg.get("content") or "")
                            if text:
                                emitted_any = True
                                yield {"type": "delta", "text": text}
                            yield {
                                "type": "done",
                                "content": text,
                                "tool_calls": self._normalize_tool_calls(msg.get("tool_calls")),
                                "finish_reason": choice.get("finish_reason"),
                            }
                            return

                        for raw_line in resp.iter_lines():
                            line = (raw_line or "").strip()
                            if not line or line.startswith(":"):
                                continue
                            if not line.startswith("data:"):
                                continue
                            data_str = line[5:].strip()
                            if data_str == "[DONE]":
                                break
                            try:
                                chunk = json.loads(data_str)
                            except json.JSONDecodeError:
                                continue
                            choices = chunk.get("choices")
                            if not isinstance(choices, list) or not choices:
                                continue
                            c0 = choices[0]
                            if not isinstance(c0, dict):
                                continue
                            if c0.get("finish_reason"):
                                finish_reason = str(c0["finish_reason"])
                            delta = c0.get("delta")
                            if not isinstance(delta, dict):
                                continue
                            delta_text = delta.get("content")
                            if isinstance(delta_text, list):
                                delta_text = "".join(
                                    str(part.get("text") or "")
                                    for part in delta_text
                                    if isinstance(part, dict)
                                )
                            if isinstance(delta_text, str) and delta_text:
                                emitted_any = True
                                content_parts.append(delta_text)
                                yield {"type": "delta", "text": delta_text}
                            delta_tcs = delta.get("tool_calls")
                            if isinstance(delta_tcs, list):
                                for tc in delta_tcs:
                                    if not isinstance(tc, dict):
                                        continue
                                    raw_idx = tc.get("index")
                                    if raw_idx is not None:
                                        idx = int(raw_idx)
                                        last_tc_idx = idx
                                    elif tc.get("id"):
                                        idx = len(tc_acc)
                                        last_tc_idx = idx
                                    else:
                                        idx = last_tc_idx
                                    slot = tc_acc.setdefault(
                                        idx,
                                        {"id": "", "type": "function", "function": {"name": "", "arguments": ""}},
                                    )
                                    if tc.get("id"):
                                        slot["id"] = str(tc["id"])
                                    fn = tc.get("function")
                                    if isinstance(fn, dict):
                                        if fn.get("name"):
                                            slot["function"]["name"] += str(fn["name"])
                                        if fn.get("arguments"):
                                            slot["function"]["arguments"] += str(fn["arguments"])
            except _TRANSIENT_ERRORS as e:
                if attempt < max_retries and not emitted_any:
                    delay = _retry_delay_seconds(attempt)
                    if delay > 0:
                        time.sleep(delay)
                    continue
                raise LLMError(f"network: {e}")
            except LLMError:
                raise
            except httpx.RequestError as e:
                raise LLMError(f"network: {e}")

            if retry_without_thinking:
                # 去掉 enable_thinking 后再发一次
                continue
            if retry_transient:
                if retry_delay > 0:
                    time.sleep(retry_delay)
                continue

            ordered_calls = [tc_acc[k] for k in sorted(tc_acc.keys())]
            yield {
                "type": "done",
                "content": "".join(content_parts),
                "tool_calls": self._normalize_tool_calls(ordered_calls),
                "finish_reason": finish_reason,
            }
            return

    # -------- 辅助: 图片转 data URL --------
    @staticmethod
    def compress_image_bytes_to_data_url(
        raw: bytes,
        mime: str = "image/jpeg",
        *,
        max_edge: int = 1400,
        quality: int = 78,
        force_compress: bool = False,
    ) -> str:
        """将内存中的图片字节按需降采样压缩并编码为 data URL (用于多模态对话, 不落盘)."""
        if force_compress or len(raw) > 1_200_000 or mime in ("image/png", "image/webp"):
            try:
                from io import BytesIO
                from PIL import Image, ImageOps

                img = Image.open(BytesIO(raw))
                img = ImageOps.exif_transpose(img)
                if img.mode not in ("RGB", "L"):
                    img = img.convert("RGB")
                w, h = img.size
                long_edge = max(w, h)
                if long_edge > max_edge:
                    scale = max_edge / long_edge
                    img = img.resize((int(w * scale), int(h * scale)), Image.LANCZOS)
                buf = BytesIO()
                img.save(buf, format="JPEG", quality=quality, optimize=True)
                raw = buf.getvalue()
                mime = "image/jpeg"
            except Exception:
                pass
        b64 = base64.b64encode(raw).decode("ascii")
        return f"data:{mime};base64,{b64}"

    @staticmethod
    def image_to_data_url(
        image_path: str | Path,
        max_edge: int = 1600,
        quality: int = 80,
        force_compress: bool = False,
    ) -> str:
        p = Path(image_path)
        ext = p.suffix.lower().lstrip(".")
        mime = {
            "jpg": "image/jpeg", "jpeg": "image/jpeg",
            "png": "image/png",  "webp": "image/webp",
            "gif": "image/gif",
        }.get(ext, "image/jpeg")

        raw = p.read_bytes()
        return LLMClient.compress_image_bytes_to_data_url(
            raw,
            mime=mime,
            max_edge=max_edge,
            quality=quality,
            force_compress=force_compress or len(raw) > 1_500_000,
        )

    # -------- 高层封装 --------
    def vision_chat(self, text: str, image_paths: list[str | Path], **kw) -> str:
        """Vision 调用. 首次按默认档位, 若 LLM 网关返回 4xx 且报 image 相关错误,
        自动用更狠压缩 (1024px q60) 重试一次."""
        def _call(max_edge: int, quality: int, force: bool) -> str:
            content: list[dict] = [{"type": "text", "text": text}]
            for p in image_paths:
                content.append({
                    "type": "image_url",
                    "image_url": {
                        "url": self.image_to_data_url(
                            p, max_edge=max_edge, quality=quality, force_compress=force
                        )
                    },
                })
            return self.chat([{"role": "user", "content": content}], **kw)

        try:
            return _call(1600, 80, False)
        except LLMError as e:
            msg = str(e).lower()
            is_image_err = (
                ("gateway 400" in msg and ("image" in msg or "url" in msg or "payload" in msg))
                or "gateway 413" in msg
            )
            if not is_image_err:
                raise
            # 更狠压缩后重试一次: 1024px q60, 强制压缩
            import logging
            logging.getLogger(__name__).warning(
                "vision_chat first attempt failed, retry with 1024px q60: %s", e
            )
            return _call(1024, 60, True)

    def json_chat(self, prompt: str, image_paths: list | None = None, **kw) -> Any:
        """请 LLM 返回 JSON. 容错解析 (去 markdown 代码块)."""
        if image_paths:
            raw = self.vision_chat(prompt, image_paths, response_format_json=True, **kw)
        else:
            raw = self.chat(
                [{"role": "user", "content": prompt}],
                response_format_json=True,
                **kw,
            )
        return _parse_json_loose(raw)


def _parse_json_loose(raw: str) -> Any:
    """LLM 往往把 JSON 包进 markdown. 多级 fallback.

    失败时抛 LLMError, 让调用方决定要不要走二次清洗.
    """
    s = raw.strip()
    # 1. 直接解析
    try:
        return json.loads(s)
    except json.JSONDecodeError:
        pass
    # 2. 去掉 markdown 代码块
    if s.startswith("```"):
        s = s.strip("`")
        if s.lower().startswith("json"):
            s = s[4:]
        s = s.strip()
    try:
        return json.loads(s)
    except json.JSONDecodeError:
        pass
    # 3. 提取首个 { 到最后一个 }
    lo = s.find("{")
    hi = s.rfind("}")
    if lo != -1 and hi > lo:
        try:
            return json.loads(s[lo : hi + 1])
        except json.JSONDecodeError:
            pass
    # 4. 提取首个 [ 到最后一个 ]
    lo = s.find("[")
    hi = s.rfind("]")
    if lo != -1 and hi > lo:
        try:
            return json.loads(s[lo : hi + 1])
        except json.JSONDecodeError:
            pass
    raise LLMError(f"could not parse JSON from LLM response: {raw[:200]}")


def parse_json_or_retry(client: "LLMClient", raw: str, max_retries: int = 1) -> Any:
    """解析 LLM 输出为 JSON. 第一次失败就回投给 LLM 让它清洗一遍.

    为什么值得做: _parse_json_loose 的 4 级 fallback 都是纯文本启发式,
    偶尔 LLM 会吐出 "这是 JSON: ..." 带前言, 或中英文混杂的标点导致 4 级都失败.
    二次清洗的成功率很高, 因为只需要 LLM 复制粘贴已经存在的数据.

    max_retries=1 就够用了, 再多调一次就成本过高.
    """
    # 第一次尝试本地解析
    try:
        return _parse_json_loose(raw)
    except LLMError:
        pass

    # 本地解析失败, 让 LLM 自己清洗一次
    for attempt in range(max_retries):
        cleanup_prompt = (
            "下面这段文本里含有 JSON 数据, 但混入了其他内容 (说明文字、代码块标记、中文标点等). "
            "请提取出**完整的 JSON**, 只返回纯 JSON, 不要任何前缀/后缀/说明/代码块.\n\n"
            f"原文本:\n{raw[:4000]}"
        )
        try:
            cleaned = client.chat(
                [{"role": "user", "content": cleanup_prompt}],
                temperature=0.0,  # 确定性输出
                max_tokens=3000,
                response_format_json=True,
            )
            return _parse_json_loose(cleaned)
        except LLMError:
            continue

    # 二次清洗还是不行, 抛最终错误
    raise LLMError(f"could not parse JSON after {max_retries} retries. raw={raw[:200]}")


# 单例
_client: LLMClient | None = None


def get_llm() -> LLMClient:
    global _client
    if _client is None:
        _client = LLMClient()
    return _client


# -------- Prompts --------
SYSTEM_ROLE = (
    "你是一位资深的初中学科老师, 善于分析学生的试卷, 识别错题、诊断学习问题、"
    "并出题训练。所有回答使用简体中文, 对学生友善。"
)

EXTRACT_MISTAKES_PROMPT = """请仔细看这张试卷照片, 找出其中**被标记为错误**(扣分/打叉/老师批注错误)的所有题目。

对于每道错题, 输出以下信息, 严格返回 JSON 格式:

{
  "subject": "数学|科学|英语|语文|社会 (根据试卷判断, 未知填'其他')",
  "mistakes": [
    {
      "question_number": "题号或定位(如'1'、'选择3'、'大题二(1)')",
      "question_text": "完整题目文字, 数学公式用 $...$ LaTeX 包裹 (如 $ax^{2}+(3a-5)x+2(a-5)=0$, $\\sqrt{bx_{1}-x_{2}}$)",
      "wrong_answer": "学生写的错答案",
      "correct_answer": "正确答案 (简短, 如 $x_{2}=-2$, $c=49$)",
      "solution_steps": "完整解题过程, 用 Markdown + LaTeX 格式 (见下方要求)",
      "reason_guess": "计算错|审题漏|不会做|步骤乱|知识遗忘|其他",
      "knowledge_point": "涉及的知识点, 简短(如: 一元二次方程判别式)",
      "confidence": 0.0~1.0
    }
  ]
}

**solution_steps 格式要求 (重要):**
写成一个初二学生能看懂的、完整的推导过程:
- 每一步用 **加粗标题** 开头, 换行写推导
- 数学公式用 $...$ 包裹 (LaTeX 语法)
- 分数用 $\\frac{a}{b}$, 根号用 $\\sqrt{expr}$, 上标用 $x^{2}$, 下标用 $x_{1}$
- 不要跳步, 让初中生能跟上
- 最后一步有 "所以答案是 $...$"

规则:
- 如果图片模糊看不清某题, 在 question_text 里写 '模糊' 并 confidence < 0.4
- 没标扣分的对题不要包含
- 如果没有任何错题, 返回 { "subject": "...", "mistakes": [] }
- 所有数学公式必须用 $...$ LaTeX 包裹, 不要用纯 Unicode 的 √ ² 等
- 直接返回 JSON, 不要任何解释文字或 markdown 代码块
"""

FULL_ANALYSIS_PROMPT = """请从整份试卷的角度, 分析这位学生的答题情况, 不只是看错题。

严格返回 JSON:

{
  "subject": "科目",
  "exam_estimate": "估计试卷类型(月考/期中/练习等)",
  "estimated_score": "估分 (如'110/120')",
  "strengths": ["这份卷子做得好的 2-3 个方面"],
  "weaknesses": ["暴露的 2-4 个薄弱点, 具体到知识点或题型"],
  "knowledge_gaps": ["需要补的具体知识点 3-5 个"],
  "advice": "给学生的针对性建议, 150-300 字, 具体可执行",
  "priority_focus": "如果只能专攻一点, 应该是什么"
}

直接返回 JSON, 不要任何解释文字或 markdown 代码块。
"""

GENERATE_PRACTICE_PROMPT = """基于下面这道错题, 出 {count} 道类似难度/考察同一知识点的训练题, 用来帮学生巩固。

原错题:
科目: {subject}
知识点: {knowledge_point}
题目: {question_text}
错在哪: {reason}

严格返回 JSON:

{{
  "items": [
    {{
      "question_text": "题目全文 (数学公式用 $...$ LaTeX 格式, 例如 $x^2+3x-5=0$, $\\\\sqrt{{x+1}}$)",
      "expected_answer": "标准答案 (简短, 如 x=-2, c=49)",
      "solution_steps": "详细解题过程 (见下方格式要求)",
      "difficulty": "easy|medium|hard"
    }}
  ]
}}

**solution_steps 格式要求 (重要):**
写成一个初二学生能看懂的、完整的推导过程. 用 Markdown 格式:
- 每一步用 **加粗标题** 开头, 换行写推导
- 数学公式用 $...$ 包裹 (LaTeX 语法)
- 分数用 $\\\\frac{{a}}{{b}}$, 根号用 $\\\\sqrt{{expr}}$, 上标用 $x^{{2}}$, 下标用 $x_{{1}}$
- 不要跳步, 每步之间有逻辑连接词 ("因此", "代入得", "所以")
- 最后一步必须有 "所以答案是 $...$"

示例:
"**先因式分解原方程:**\\n\\n$ax^{{2}}+(3a-5)x+2(a-5)=0$\\n\\n可写成 $(x+2)(ax+a-5)=0$\\n\\n**所以两个根是:**\\n\\n$x=-2$, $x=\\\\frac{{5-a}}{{a}}$\\n\\n**因为 $a>0$, 比较两根大小:**\\n\\n$\\\\frac{{5-a}}{{a}}-(-2)=\\\\frac{{5+a}}{{a}}>0$\\n\\n所以 $x_{{1}}=\\\\frac{{5-a}}{{a}}$, $x_{{2}}=-2$"

要求:
- 难度与原题相当或略高
- 题面与原题不同 (换数字/换情境/换问法), 但本质考同一知识点
- 每题的 expected_answer 必须明确、简短、可对照
- question_text 和 solution_steps 中的数学公式必须用 $...$ LaTeX 包裹
- 直接返回 JSON, 不要任何解释文字或 markdown 代码块
"""

DAILY_TIP_PROMPT = """你是一位温暖务实的初中老师。根据学生 {student_name} 今天的学习状态,
给她**一句简短具体的建议**(40-70 字), 告诉她今天应该优先做什么或者提醒她一个容易忽视的点。

今天的状态数据:
- 连续打卡: {streak_days} 天
- 本月已打卡: {month_days} 天
- 错题本: {mistakes_total} 道, 已掌握 {mistakes_mastered} 道
- 本周训练: 做对 {practice_correct} / 已做 {practice_graded} / 共 {practice_total} 题
- 最近 3 道错题的薄弱点: {weak_points}

要求:
- **只输出那一句建议**, 不要任何前缀后缀
- 语气温暖但不煽情, 像朋友而非说教
- 指向具体的行动 (例: "今天先把数学错题本里的'一元一次方程'那道题重做一遍")
- 不超过 70 个字
- 不要带引号
"""

MONTHLY_REPORT_PROMPT = """你是一位资深的初中老师, 正在为学生写月度学习复盘报告。

这是 {student_name} 在 {month} 的学习数据:

【考试情况】
{exams_summary}

【错题情况】
- 本月新增错题: {new_mistakes_count} 道
- 失分归因分布: {reason_distribution}
- 涉及科目分布: {subject_distribution}
- 典型错题节选:
{top_mistakes_excerpt}

【打卡情况】
- 应打卡天数: {plan_days}
- 实际打卡任务数: {checkin_count}
- 打卡完成率估算: {completion_rate}
- 训练题集: {practice_set_count} 份, 共 {practice_item_count} 题, 正确率 {practice_correct_rate}

【主动性 / agency 指标】(阶段 3 新增 — 这是看她有没有"主体感"的关键)
- 本月她主动设定了 **{weekly_goals_set}** 次周目标 (共 4-5 周)
- 本月她跳过了 **{tasks_skipped}** 个模板任务
- 本月她用自己的话替换了 **{tasks_replaced}** 个模板任务
- 这些数字 > 0 说明她开始把学习当成自己的事而不是被动完成任务

请写一份 **Markdown 格式** 的月度复盘报告, 结构如下:

# {month} 月度复盘 — {student_name}

## 一、本月亮点
(2-4 条, 具体到数据或事件. 如果 agency 指标 > 0, 优先表扬她的主动性 — 这比任何分数都重要)

## 二、需要关注的问题
(2-4 条, 指向具体的失分归因、薄弱知识点、或执行力问题)

## 三、数据背后的学习状态解读
(1 段, 150-300 字, 把冷冰冰的数据翻译成"这孩子当下在想什么/遇到什么".
 特别关注: 她有没有开始主动选择? 她对学习的态度从"被动跟随"走到哪一步了?)

## 四、下个月的三个行动
1. **xxx** — 具体做什么, 为什么
2. **xxx**
3. **xxx**
(这些行动最好能让她**继续练习主动选择**, 而不是再给她加负担)

## 五、给家长的一句话
(1 句, 告诉家长怎么帮她, 或者怎么不越界)

---
要求:
- 语气温暖但不浮夸, 说人话
- 关键结论附上数据 (如 "数学错题占 48%")
- 行动要可执行, 不要空话
- 直接输出 Markdown, 不要代码块包裹, 不要加任何前后缀
"""

ESSAY_OCR_PROMPT = """请识别这张作文照片的完整文字内容。

要求:
- 逐字还原, 包括标点符号
- 如果有涂改/修正痕迹, 以最终版本为准
- 如果是作文纸, 只提取学生写的内容, 忽略印刷格线
- 如果有标题, 单独提取

严格返回 JSON:

{
  "title": "作文标题 (如果能识别, 否则填 null)",
  "content": "作文正文全文",
  "confidence": 0.0~1.0,
  "issues": ["识别可能不准确的部分说明"]
}

直接返回 JSON, 不要任何解释文字或 markdown 代码块。
"""

ESSAY_OCR_MULTI_PROMPT = """以下 {n} 张图片是同一篇作文的连续页面 (按顺序: 第 1 页, 第 2 页, ...). 请识别全部页面并按顺序拼接为一篇完整作文。

要求:
- 严格按图片顺序拼接, 不要遗漏页面或段落
- 跨页同一段落要合并 (前页末尾未结束的句子, 接到后页开头, 不要插入换行)
- 段落之间用单个换行
- 逐字还原, 包括标点符号
- 涂改/修正以最终版本为准
- 只提取学生写的内容, 忽略印刷格线、页码、装订标记
- 标题只在首页有, 单独提取一次

严格返回 JSON:

{{
  "title": "作文标题 (从首页识别, 否则填 null)",
  "content": "拼接后的作文正文全文 (所有 {n} 页)",
  "confidence": 0.0~1.0,
  "issues": ["识别可能不准确的部分说明"]
}}

直接返回 JSON, 不要任何解释文字或 markdown 代码块。
"""

ESSAY_ANALYSIS_PROMPT = """你是一位资深的初中语文老师, 善于批改作文. 请对以下作文进行详细批改.

作文类型: {essay_type}
题目/话题: {topic}
字数: {word_count}

作文正文:
{content}

严格返回 JSON:

{{
  "score": 0~100,
  "grade": "A+|A|B+|B|C+|C|D",
  "strengths": ["亮点 2-4 条, 具体引用原文中的好句子/好段落"],
  "weaknesses": ["不足 2-4 条, 具体指出问题在哪一段/哪句话"],
  "structure_analysis": "结构分析: 开头是否引人/主体是否充实/结尾是否有力, 150 字以内",
  "language_analysis": "语言分析: 词汇是否丰富/句式是否多变/有无修辞亮点, 150 字以内",
  "content_analysis": "内容分析: 立意是否深刻/选材是否新颖/详略是否得当, 150 字以内",
  "improvement_suggestions": ["具体可执行的改进建议 3-5 条, 每条 ≤ 50 字"],
  "model_sentences": [
    {{"original": "原文中可以改进的句子", "improved": "改写后的版本", "reason": "为什么更好"}}
  ],
  "overall_comment": "总评 100-200 字, 语气温暖但真诚, 先肯定再建议"
}}

要求:
- 评分标准参考中考作文评分 (内容 25 + 语言 25 + 结构 25 + 书写 5 = 80 分制换算到百分制)
- strengths 和 weaknesses 必须引用原文, 不能空泛
- model_sentences 至少给 2 个改写示例
- 直接返回 JSON, 不要任何解释文字或 markdown 代码块
"""

GRADE_PRACTICE_PROMPT = """请判断学生的作答是否正确, 并给出简明点评。

题目: {question_text}
标准答案: {expected_answer}
学生作答: {student_answer}

严格返回 JSON:

{{
  "correct": true|false,
  "score": 0~100,
  "feedback": "1-3 句点评, 指出对在哪或错在哪, 以及改进方向"
}}

规则:
- 数值题允许小数点/四舍五入的合理差异
- 文字题看关键点是否覆盖, 不必一字不差
- 直接返回 JSON
"""

SCAN_SOLVE_PROMPT = """请仔细看这张题目照片, 识别题目并给出完整解答。

要求:
- question_text: 用文字 + LaTeX ($...$) 还原题目, 数学符号必须用 LaTeX
- subject: 学科(数学/物理/化学/英语/语文/生物/历史/地理/政治), 看不出填"其他"
- knowledge_point: 涉及的核心知识点(简短, 如"一元二次方程"/"光的折射"/"化学反应配平")
- difficulty: easy / medium / hard
- answer: 最终答案(简洁, 一两句话, 包含 LaTeX)
- solution_steps: Markdown + LaTeX 格式的完整解题步骤. 至少 3 步, 让初中生能跟上, 不要跳步
- common_mistakes: 这道题学生常见的 1-2 个错误点 (用作"错因"提示)

如果照片里没有题目 (空白/模糊/无关), 返回 question_text="" 和 error 字段说明。

严格返回 JSON:

{
  "question_text": "...",
  "subject": "...",
  "knowledge_point": "...",
  "difficulty": "medium",
  "answer": "...",
  "solution_steps": "...",
  "common_mistakes": "...",
  "error": null
}

直接返回 JSON, 不要任何解释文字或 markdown 代码块。
"""

ESSAY_MODEL_PROMPT = """你是一位资深的初中语文老师。请根据用户确认的作文元数据，写一篇**同主题、同类型**的优秀范文供学生学习参考。

作文主题: {topic}
作文类型: {essay_type}
目标学生作文字数: {word_count} 字

要求:
- 字数: 与学生原文接近 ({target_words} 字左右), ±100 字内
- 中考作文一类卷标准, 但要"接地气" — 不是堆砌辞藻, 是真实可学的好作文
- 结构清晰: 凤头、猪肚、豹尾
- 至少有一处可圈可点的细节描写或巧妙构思
- 不接收也不推断学生原文内容, 写一篇全新的、独立的好文
- 主题字段仅用于把握方向, 不是完整命题

严格返回 JSON:

{{
  "title": "范文标题",
  "content": "范文正文 (使用 \\n 分段)",
  "highlights": ["可学习要点 1 (一句话, 比如 '用对话推动情节')", "要点 2", "要点 3"],
  "structure_note": "结构分析, 一两句话说清楚开头-发展-高潮-结尾"
}}

直接返回 JSON, 不要 markdown 代码块。
"""
