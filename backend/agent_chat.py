"""「小趋势」统一学习 Agent 核心引擎 (Single Brain · 6 工具 · 多模态拍题 · 严格隐私/角色/确认卡门控).

架构不变量:
1. 零正则/关键词意图路由: 一切工具选择与回复组织均由主模型结合对话上下文与 6 个工具 Schema 自主决策。
2. 隐私物理隔离: 绝不读取 reflections.content、journal_media 正文/音视频分析、essays.content。
3. 防泄题边界: 绝不读取 desk_store 中的 blueprint / internal_solution / final_answer_tokens。
4. 角色与租户隔离: 所有学业读写强制使用服务端注入的 owner_id; 家长角色对学习数据严格只读,
   desk_summary 仅返回 3 句话温和周报, 严禁写入学习业务表或发送多模态拍题图片。
5. 写入与反馈门控:
   - edu_record_intent 仅冻结 edu_write_intents 草稿 (10 分钟 TTL), 须用户点卡调 confirm 才落业务表。
   - draft_dev_feedback 仅构造脱敏确认卡, 绝不落库, 须用户点卡调 POST /api/dev-feedback。
   - 对话附带的题目照片仅在内存中压缩并传给当前轮多模态模型，绝不落盘或写入 SQLite。
"""
from __future__ import annotations

import json
import logging
import uuid
from typing import Any, Iterator

from agent_queries import (
    build_bootstrap_payload,
    execute_edu_query,
    search_methods,
)
from agent_tools_schema import (
    DIMENSION_STAGE_LABELS,
    EDU_AGENT_TOOLS,
    TOOL_STAGE_LABELS,
    build_system_prompt,
)
from agent_write_intents import (
    cancel_write_intent,
    confirm_write_intent,
    draft_write_intent,
)
from db import db, row_to_dict, rows_to_dicts
from dev_feedback_service import (
    build_dev_feedback_draft_card,
    now_iso_utc,
    redact_feedback_text,
    sanitize_feedback_route,
    serialize_feedback_for_user,
)
from llm import LLMError, get_llm
from llm_audit import llm_audit

logger = logging.getLogger(__name__)

MAX_TOOL_ROUNDS = 5
MAX_HISTORY_MESSAGES = 16
MAX_CHAT_IMAGE_BYTES = 4 * 1024 * 1024  # 4 MB 原始拍照上限 (内存降采样后传给模型，不落盘)

__all__ = [
    "EDU_AGENT_TOOLS",
    "MAX_CHAT_IMAGE_BYTES",
    "ToolGateway",
    "build_bootstrap_payload",
    "cancel_write_intent",
    "confirm_write_intent",
    "run_agent_turn_stream",
]


# ---------------------------------------------------------------------------
# ToolGateway + CapabilityPolicy
# ---------------------------------------------------------------------------

class ToolGateway:
    """服务端统一工具网关，强制执行租户隔离、家长只读与隐私红线."""

    def __init__(
        self,
        *,
        actor_user: dict[str, Any],
        owner_id: int | None,
        conversation_id: int,
        surface: str,
        current_route: str,
    ):
        self.actor_user = actor_user
        self.actor_uid = int(actor_user["id"])
        self.actor_role = str(actor_user.get("role") or "student")
        self.is_parent = self.actor_role == "parent"
        self.owner_id = owner_id
        self.conversation_id = conversation_id
        self.surface = surface if surface in ("mobile", "web") else "mobile"
        self.current_route = sanitize_feedback_route(current_route)
        self.emitted_cards: list[dict[str, Any]] = []

    def execute(self, name: str, raw_args: dict[str, Any]) -> dict[str, Any]:
        args = raw_args if isinstance(raw_args, dict) else {}
        if name == "edu_query":
            return execute_edu_query(
                actor_user=self.actor_user,
                owner_id=self.owner_id,
                is_parent=self.is_parent,
                args=args,
            )
        if name == "edu_search_methods":
            return search_methods(owner_id=self.owner_id, args=args)
        if name == "edu_study_coach":
            return self._edu_study_coach(args)
        if name == "edu_record_intent":
            result, card = draft_write_intent(
                actor_user=self.actor_user,
                owner_id=self.owner_id,
                conversation_id=self.conversation_id,
                args=args,
            )
            if card:
                self.emitted_cards.append(card)
            return result
        if name == "draft_dev_feedback":
            return self._draft_dev_feedback(args)
        if name == "query_my_dev_feedback":
            return self._query_my_dev_feedback(args)
        return {"ok": False, "error": f"unknown_tool:{name}"}

    # -------- 3. edu_study_coach --------
    def _edu_study_coach(self, args: dict[str, Any]) -> dict[str, Any]:
        action = str(args.get("action") or "").strip()
        if action not in ("generate_practice", "start_feynman", "open_desk", "export_weekend_sheet", "navigate"):
            return {"ok": False, "error": "invalid_coach_action"}
        if self.is_parent and action != "navigate":
            return {"ok": False, "error": "parent_action_not_allowed", "message": "家长视角仅支持查看与页面导航。"}

        title = redact_feedback_text(args.get("title"), max_len=48) or "学习下一步"
        summary = redact_feedback_text(args.get("summary"), max_len=160)
        subject = redact_feedback_text(args.get("subject"), max_len=20) or None
        kp = redact_feedback_text(args.get("knowledge_point"), max_len=60) or None
        mistake_id = args.get("mistake_id")

        default_routes = {
            "generate_practice": "/practice",
            "start_feynman": "/practice",
            "open_desk": "/desk",
            "export_weekend_sheet": "/mistakes",
            "navigate": "/today",
        }
        route = sanitize_feedback_route(args.get("route")) or default_routes[action]

        verified_mistake_id: int | None = None
        if action == "generate_practice":
            if mistake_id is None or not self.owner_id:
                return {"ok": False, "error": "mistake_id_required"}
            try:
                mid = int(mistake_id)
            except (TypeError, ValueError):
                return {"ok": False, "error": "invalid_mistake_id"}
            with db() as conn:
                m = conn.execute(
                    "SELECT id, subject, knowledge_point FROM mistakes WHERE id = ? AND owner_user_id = ?",
                    (mid, self.owner_id),
                ).fetchone()
            if not m:
                return {"ok": False, "error": "mistake_not_found"}
            verified_mistake_id = int(m["id"])
            subject = subject or m["subject"]
            kp = kp or m["knowledge_point"]

        card = {
            "card_type": "study_action",
            "action_id": f"sa_{uuid.uuid4().hex[:10]}",
            "action": action,
            "title": title,
            "summary": summary,
            "subject": subject,
            "knowledge_point": kp,
            "mistake_id": verified_mistake_id,
            "route": route,
        }
        self.emitted_cards.append(card)
        return {"ok": True, "card_emitted": True, "card": card}

    # -------- 5. draft_dev_feedback (严格纯起草，零写库) --------
    def _draft_dev_feedback(self, args: dict[str, Any]) -> dict[str, Any]:
        desc = str(args.get("description") or "").strip()
        if not desc:
            return {"ok": False, "error": "description_required"}
        route = str(args.get("route") or "").strip() or self.current_route
        card = build_dev_feedback_draft_card(
            category=str(args.get("category") or "bug"),
            description=desc,
            route=route,
            repro_steps=str(args.get("repro_steps") or ""),
            expected_behavior=str(args.get("expected_behavior") or ""),
            actual_behavior=str(args.get("actual_behavior") or ""),
            target_mode=str(args.get("target_mode") or "issue"),
            antigravity_remote=args.get("antigravity_remote") if isinstance(args.get("antigravity_remote"), dict) else None,
            surface=self.surface,
            user=self.actor_user,
        )
        self.emitted_cards.append(card)
        return {
            "ok": True,
            "draft_created": True,
            "persisted": False,
            "draft_id": card["draft_id"],
            "instruction": "已起草产品反馈确认卡，尚未写入反馈队列。请提示用户核对内容（可按需修改或附图）并点击卡片里的「确认提交」，严禁声称已提交或已修复。",
        }

    # -------- 6. query_my_dev_feedback --------
    def _query_my_dev_feedback(self, args: dict[str, Any]) -> dict[str, Any]:
        status_filter = str(args.get("status") or "all").strip().lower()
        try:
            limit = max(1, min(int(args.get("limit") or 5), 10))
        except (TypeError, ValueError):
            limit = 5

        where = ["actor_user_id = ?"]
        qargs: list[Any] = [self.actor_uid]
        if status_filter in ("pending", "acked"):
            where.append("feedback_status = ?")
            qargs.append(status_filter)

        with db() as conn:
            rows = conn.execute(
                f"""SELECT * FROM dev_feedback_items
                    WHERE {' AND '.join(where)}
                    ORDER BY id DESC LIMIT ?""",
                qargs + [limit],
            ).fetchall()
        items = [serialize_feedback_for_user(row_to_dict(r)) for r in rows]
        if items:
            self.emitted_cards.append({
                "card_type": "dev_feedback_status_list",
                "items": items,
            })
        return {"ok": True, "count": len(items), "items": items}


def _build_tool_followups(
    tool_trace: list[dict[str, Any]],
    emitted_cards: list[dict[str, Any]],
    *,
    is_parent: bool,
) -> list[str]:
    """基于本轮已执行的结构化工具与卡片类型生成下一步建议胶囊（纯确定性 UI 推荐，零正则意图分类）."""
    suggestions: list[str] = []
    seen: set[str] = set()

    def _add(text: str) -> None:
        if text not in seen and len(suggestions) < 3:
            seen.add(text)
            suggestions.append(text)

    card_types = {str(c.get("card_type") or "") for c in emitted_cards if isinstance(c, dict)}
    if "dev_feedback_draft" in card_types:
        _add("查看我之前提交的产品反馈进度")

    for t in tool_trace:
        if not t.get("ok"):
            continue
        tool = t.get("tool")
        dim = t.get("dimension")
        if tool == "edu_query":
            if dim == "mistakes":
                if not is_parent:
                    _add("帮我挑 1 道最该优先重练的错题")
                    _add("帮我整理周末纯净重做卷")
                else:
                    _add("看看最近几次考试的成绩趋势")
            elif dim == "exams_trend":
                _add("哪一科目前最容易提分？")
                if not is_parent:
                    _add("帮我定一个本周提分目标")
            elif dim == "plan_tasks" and not is_parent:
                _add("今天先做哪项任务最高效？")
                _add("帮我把刚完成的任务打卡")
            elif dim == "desk_summary":
                if not is_parent:
                    _add("帮我看看哪些知识点需要复习")
                else:
                    _add("孩子最近未掌握的错题主要在哪些学科？")
            elif dim == "overview":
                _add("帮我看看最近未掌握的错题")
        elif tool == "edu_search_methods" and not is_parent:
            _add("用费曼讲题检验一下这个方法")

    return suggestions


# ---------------------------------------------------------------------------
# 主对话流式执行循环 (SSE Event Generator)
# ---------------------------------------------------------------------------

def run_agent_turn_stream(
    *,
    actor_user: dict[str, Any],
    owner_id: int | None,
    message: str,
    conversation_id: int | None = None,
    client_turn_id: str | None = None,
    surface: str = "mobile",
    current_route: str = "",
    image_data_url: str | None = None,
) -> Iterator[dict[str, Any]]:
    """执行单轮学习 Agent 对话并流式产出 SSE 事件字典."""
    actor_uid = int(actor_user["id"])
    is_parent = str(actor_user.get("role") or "") == "parent"
    clean_msg = (message or "").strip()[:2000]
    has_image = bool(image_data_url)
    persisted_user_text = (
        f"[附带图片] {clean_msg}".strip() if has_image and not clean_msg.startswith("[附带图片]") else clean_msg
    )
    run_id = f"run_{uuid.uuid4().hex[:12]}"
    clean_route = sanitize_feedback_route(current_route)

    # 1. 创建或校验会话 + client_turn_id 幂等检查
    with db() as conn:
        if conversation_id is not None:
            conv = conn.execute(
                "SELECT * FROM agent_conversations WHERE id = ?", (conversation_id,)
            ).fetchone()
            if not conv or int(conv["actor_user_id"]) != actor_uid:
                yield {"event": "error", "data": {"error": "conversation_not_found", "message": "对话不存在或无权访问"}}
                return
            cid = int(conv["id"])
        else:
            title_src = clean_msg or ("拍照提问" if has_image else "新对话")
            title = title_src.replace("\n", " ")[:24]
            cur = conn.execute(
                """INSERT INTO agent_conversations (actor_user_id, owner_user_id, title, last_message_at)
                   VALUES (?, ?, ?, ?)""",
                (actor_uid, owner_id or actor_uid, title, now_iso_utc()),
            )
            cid = int(cur.lastrowid)

        if client_turn_id:
            existing_asst = conn.execute(
                """SELECT * FROM agent_messages
                   WHERE conversation_id = ? AND client_turn_id = ? AND role = 'assistant'""",
                (cid, client_turn_id),
            ).fetchone()
            if existing_asst:
                ed = row_to_dict(existing_asst)
                cards = json.loads(ed.get("cards_json") or "[]")
                trace = json.loads(ed.get("tool_trace_json") or "[]")
                replay_followups = _build_tool_followups(trace, cards, is_parent=is_parent)
                yield {"event": "meta", "data": {"conversation_id": cid, "run_id": ed.get("run_id") or run_id, "replayed": True}}
                for c in cards:
                    yield {"event": "card", "data": {"card": c}}
                if ed.get("content"):
                    yield {"event": "delta", "data": {"text": ed["content"]}}
                yield {
                    "event": "done",
                    "data": {
                        "conversation_id": cid,
                        "message_id": ed["id"],
                        "content": ed.get("content") or "",
                        "cards": cards,
                        "tool_trace": trace,
                        "followups": replay_followups,
                        "replayed": True,
                    },
                }
                return

        existing_user = None
        if client_turn_id:
            existing_user = conn.execute(
                """SELECT id FROM agent_messages
                   WHERE conversation_id = ? AND client_turn_id = ? AND role = 'user'""",
                (cid, client_turn_id),
            ).fetchone()
        if existing_user:
            user_msg_id = int(existing_user["id"])
        else:
            u_cur = conn.execute(
                """INSERT INTO agent_messages (conversation_id, client_turn_id, role, content, run_id)
                   VALUES (?, ?, 'user', ?, ?)""",
                (cid, client_turn_id, persisted_user_text, run_id),
            )
            user_msg_id = int(u_cur.lastrowid)
        conn.execute(
            "UPDATE agent_conversations SET last_message_at = ? WHERE id = ?",
            (now_iso_utc(), cid),
        )

        hist_rows = conn.execute(
            """SELECT id, role, content FROM agent_messages
               WHERE conversation_id = ? AND id <= ?
               ORDER BY id DESC LIMIT ?""",
            (cid, user_msg_id, MAX_HISTORY_MESSAGES),
        ).fetchall()

    yield {
        "event": "meta",
        "data": {"conversation_id": cid, "run_id": run_id, "user_message_id": user_msg_id},
    }

    history = list(reversed(rows_to_dicts(hist_rows)))
    messages: list[dict[str, Any]] = [
        {
            "role": "system",
            "content": build_system_prompt(
                actor_user=actor_user,
                surface=surface,
                current_route=clean_route,
                has_image=has_image,
            ),
        }
    ]
    for h in history:
        if has_image and int(h["id"]) == user_msg_id:
            messages.append({
                "role": "user",
                "content": [
                    {"type": "text", "text": clean_msg or "请看看这张图，帮我分析一下。"},
                    {"type": "image_url", "image_url": {"url": image_data_url}},
                ],
            })
        else:
            messages.append({"role": h["role"], "content": str(h["content"] or "")[:2000]})

    llm = get_llm()
    if not llm.configured():
        yield {"event": "error", "data": {"error": "llm_not_configured", "message": "智能助手暂未配置大模型连接，请稍后再试。"}}
        return

    gateway = ToolGateway(
        actor_user=actor_user,
        owner_id=owner_id,
        conversation_id=cid,
        surface=surface,
        current_route=clean_route,
    )

    tool_trace: list[dict[str, Any]] = []
    streamed_segments: list[str] = []
    emitted_card_count = 0

    try:
        if has_image:
            yield {"event": "stage", "data": {"stage": "vision", "label": "正在看图分析…"}}

        for round_idx in range(MAX_TOOL_ROUNDS + 1):
            allow_tools = EDU_AGENT_TOOLS if round_idx < MAX_TOOL_ROUNDS else None
            round_content = ""
            round_tool_calls: list[dict[str, Any]] = []
            # 审计字符数避免把 base64 图片字节计入纯文本 prompt_chars 失真
            prompt_chars = sum(
                len(m["content"]) if isinstance(m.get("content"), str) else 400
                for m in messages
            )

            with llm_audit("agent_chat_turn", owner_id=owner_id, model=llm.model) as audit:
                audit.set_prompt_chars(prompt_chars)
                for ev in llm.chat_stream_with_tools(
                    messages,
                    tools=allow_tools,
                    tool_choice="auto" if allow_tools else None,
                    temperature=0.35,
                    max_tokens=1800,
                    timeout=90.0,
                ):
                    if ev["type"] == "delta":
                        text_chunk = ev.get("text") or ""
                        if text_chunk:
                            round_content += text_chunk
                            yield {"event": "delta", "data": {"text": text_chunk}}
                    elif ev["type"] == "done":
                        round_content = ev.get("content") or round_content
                        round_tool_calls = ev.get("tool_calls") or []
                audit.set_response_chars(len(round_content))

            if round_content.strip():
                streamed_segments.append(round_content.strip())

            if not round_tool_calls:
                break

            messages.append({
                "role": "assistant",
                "content": round_content or "",
                "tool_calls": round_tool_calls,
            })
            if round_content.strip():
                yield {"event": "delta", "data": {"text": "\n\n"}}

            for tc in round_tool_calls:
                fn_info = tc.get("function") or {}
                fn_name = str(fn_info.get("name") or "")
                raw_arg_str = str(fn_info.get("arguments") or "{}")
                try:
                    parsed_args = json.loads(raw_arg_str)
                    if not isinstance(parsed_args, dict):
                        parsed_args = {}
                except json.JSONDecodeError:
                    parsed_args = {}

                stage_label = TOOL_STAGE_LABELS.get(fn_name, "正在处理请求…")
                if fn_name == "edu_query" and parsed_args.get("dimension") in DIMENSION_STAGE_LABELS:
                    stage_label = DIMENSION_STAGE_LABELS[parsed_args["dimension"]]
                yield {"event": "stage", "data": {"stage": fn_name, "label": stage_label}}

                result = gateway.execute(fn_name, parsed_args)

                while emitted_card_count < len(gateway.emitted_cards):
                    yield {"event": "card", "data": {"card": gateway.emitted_cards[emitted_card_count]}}
                    emitted_card_count += 1

                tool_trace.append({
                    "tool": fn_name,
                    "dimension": parsed_args.get("dimension") if fn_name == "edu_query" else None,
                    "ok": bool(result.get("ok")),
                    "error": result.get("error"),
                })

                messages.append({
                    "role": "tool",
                    "tool_call_id": tc["id"],
                    "name": fn_name,
                    "content": json.dumps(result, ensure_ascii=False)[:6000],
                })

    except LLMError as exc:
        logger.warning("agent_chat llm error: %s", exc)
        yield {"event": "error", "data": {"error": "llm_failed", "message": "小趋势思考超时或网络波动，请重试一下。"}}
        return
    except Exception:
        logger.exception("agent_chat unexpected error")
        yield {"event": "error", "data": {"error": "internal_error", "message": "处理对话时遇到一点小问题，请重试。"}}
        return

    final_content = "\n\n".join(streamed_segments).strip()
    if not final_content and gateway.emitted_cards:
        final_content = "已为你整理好下方卡片，请直接查看或点击确认。"
        yield {"event": "delta", "data": {"text": final_content}}

    with db() as conn:
        a_cur = conn.execute(
            """INSERT INTO agent_messages
               (conversation_id, client_turn_id, role, content, cards_json, tool_trace_json, run_id)
               VALUES (?, ?, 'assistant', ?, ?, ?, ?)""",
            (
                cid,
                client_turn_id,
                final_content,
                json.dumps(gateway.emitted_cards, ensure_ascii=False),
                json.dumps(tool_trace, ensure_ascii=False),
                run_id,
            ),
        )
        asst_msg_id = int(a_cur.lastrowid)
        conn.execute(
            "UPDATE agent_conversations SET last_message_at = ? WHERE id = ?",
            (now_iso_utc(), cid),
        )

    followups = _build_tool_followups(
        tool_trace,
        gateway.emitted_cards,
        is_parent=is_parent,
    )

    yield {
        "event": "done",
        "data": {
            "conversation_id": cid,
            "message_id": asst_msg_id,
            "content": final_content,
            "cards": gateway.emitted_cards,
            "tool_trace": tool_trace,
            "followups": followups,
        },
    }
