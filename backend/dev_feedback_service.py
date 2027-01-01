"""产品开发反馈与共创服务 — 对齐小气候 PR #2225 与 reva-hub backend_sync 协议.

安全不变量:
1. draft_dev_feedback 仅构造脱敏确认卡, 绝不写库.
2. 所有入口文本/路由/诊断/面包屑强制脱敏与白名单裁剪.
3. 家长账号可提交纯文字产品反馈 (归属家长本人 actor_user_id), 严格禁止截图与自动诊断轨迹.
4. 截图存私有文件目录 (DEV_FEEDBACK_UPLOAD_DIR/<actor_uid>/), 经魔数与大小校验; 拉取给 reva-hub 时按需编码.
5. 独立静态高熵 EDU_HUB_ADMIN_TOKEN (SHA-256) 与 EDU_ADMIN_USER_IDS 双向支持管理员鉴权.
"""
from __future__ import annotations

import base64
import datetime as dt
import hashlib
import hmac
import json
import os
import re
import threading
import uuid
from pathlib import Path
from typing import Any

import constants

VALID_CATEGORIES = frozenset({"bug", "ui", "ux", "idea"})
VALID_SURFACES = frozenset({"mobile", "web"})
VALID_TARGET_MODES = frozenset({"issue", "idea", "antigravity"})
VALID_SOURCE_ENTRIES = frozenset({"agent_chat", "drawer", "settings", "error_boundary"})
VALID_USER_RESOLUTIONS = frozenset({"none", "plan_confirmed", "reopened"})
VALID_WORKSPACE_MODES = frozenset({"worktree", "main", "sandbox"})

# 静态允许的产品路由前缀 (Web + Mobile 归一化路由)
ALLOWED_ROUTE_PREFIXES = (
    "/agent",
    "/today",
    "/plan",
    "/trends",
    "/mistakes",
    "/practice",
    "/essays",
    "/journal",
    "/reports",
    "/methods",
    "/desk",
    "/schedule",
    "/assignments",
    "/profile",
    "/settings",
    "/privacy",
    "/support",
    "/login",
    "/more",
)

MOBILE_SCREEN_TO_ROUTE = {
    "asktrend": "/agent",
    "agent": "/agent",
    "agentchat": "/agent",
    "dashboard": "/today",
    "today": "/today",
    "home": "/today",
    "mistakes": "/mistakes",
    "practice": "/practice",
    "essays": "/essays",
    "trends": "/trends",
    "plan": "/plan",
    "journal": "/journal",
    "reports": "/reports",
    "methods": "/methods",
    "desk": "/desk",
    "schedule": "/schedule",
    "assignments": "/assignments",
    "profile": "/profile",
    "settings": "/settings",
    "more": "/more",
}

ALLOWED_DIAGNOSTIC_KEYS = frozenset({
    "appVersion",
    "buildNumber",
    "platform",
    "osVersion",
    "channel",
    "deviceType",
    "screenWidth",
    "screenHeight",
    "locale",
})

HUB_STATUS_TO_STAGE = {
    "queued": ("queued", "已排队"),
    "inbox": ("queued", "已排队"),
    "discussing": ("discussing", "方案讨论中"),
    "ready": ("processing", "处理中"),
    "in_progress_local": ("processing", "研发处理中"),
    "in_progress_studio": ("processing", "研发处理中"),
    "pr_ready": ("processing", "验证发布中"),
    "processing": ("processing", "处理中"),
    "done": ("shipped", "已上线"),
    "shipped": ("shipped", "已上线"),
    "skipped": ("archived", "已归档"),
    "archived": ("archived", "已归档"),
}

# 敏感信息脱敏正则 (仅用于出站/入站安全脱敏，绝不用于意图识别)
_BEARER_RE = re.compile(r"(?i)\b(?:bearer|token|authorization)\s*[:=]?\s*[A-Za-z0-9._~+/=-]{12,}")
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")
_SENSITIVE_QUERY_RE = re.compile(
    r"(?i)([?&](?:token|access_token|refresh_token|api_key|key|secret|password|passwd|code|cookie|auth)=)[^&#\s]+"
)
_PHONE_RE = re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_NUMERIC_SEGMENT_RE = re.compile(r"/\d+(?=/|$)")
_HEX_ID_SEGMENT_RE = re.compile(r"/[0-9a-fA-F]{16,}(?=/|$)")

# 进程内 SSE 唤醒通知 (配合 SQLite WAL 轻轮询实现跨 worker 唤醒)
_event_cond = threading.Condition()
_event_seq = 0
_shutdown_flag = False


def notify_feedback_event() -> None:
    """唤醒同进程 SSE 监听线程."""
    global _event_seq
    with _event_cond:
        _event_seq += 1
        _event_cond.notify_all()


def wait_feedback_event(last_seq: int, timeout: float = 1.5) -> int:
    with _event_cond:
        if _event_seq == last_seq and not _shutdown_flag:
            _event_cond.wait(timeout=timeout)
        return _event_seq


def mark_sse_shutdown() -> None:
    global _shutdown_flag
    with _event_cond:
        _shutdown_flag = True
        _event_cond.notify_all()


def is_sse_shutdown() -> bool:
    return _shutdown_flag


def now_iso_utc() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")


# ---------------------------------------------------------------------------
# 权限与身份判定
# ---------------------------------------------------------------------------

def is_review_demo_user(user: dict | None) -> bool:
    if not user:
        return False
    from auth import review_demo_config
    cfg = review_demo_config()
    return bool(cfg and int(user.get("id") or 0) == int(cfg["user_id"]))


def is_admin_user(user: dict | None) -> bool:
    """显式按 EDU_ADMIN_USER_IDS 判定管理员，审核演示账号永不提权."""
    if not user or is_review_demo_user(user):
        return False
    raw = (os.environ.get("EDU_ADMIN_USER_IDS") or "").strip()
    if not raw:
        return False
    uid = int(user.get("id") or 0)
    for part in raw.split(","):
        p = part.strip()
        if p.isdigit() and int(p) == uid:
            return True
    return False


def verify_hub_admin_token(token: str | None) -> bool:
    """校验 reva-hub 专用高熵静态 Token (SHA-256 常量时间比对, fail-closed)."""
    if not token or not isinstance(token, str):
        return False
    expected = (os.environ.get("EDU_HUB_ADMIN_TOKEN_SHA256") or "").strip().lower()
    if len(expected) != 64:
        return False
    digest = hashlib.sha256(token.strip().encode("utf-8")).hexdigest().lower()
    return hmac.compare_digest(digest, expected)


# ---------------------------------------------------------------------------
# 脱敏与白名单裁剪
# ---------------------------------------------------------------------------

def redact_feedback_text(raw: Any, max_len: int = 2000) -> str:
    if raw is None:
        return ""
    s = str(raw)
    s = _CTRL_RE.sub("", s)
    s = _JWT_RE.sub("[REDACTED_JWT]", s)
    s = _BEARER_RE.sub("[REDACTED_TOKEN]", s)
    s = _SENSITIVE_QUERY_RE.sub(r"\1[REDACTED]", s)
    s = _EMAIL_RE.sub("[REDACTED_EMAIL]", s)
    s = _PHONE_RE.sub("[REDACTED_PHONE]", s)
    return s.strip()[:max_len]


def sanitize_feedback_route(raw: Any) -> str:
    if not raw or not isinstance(raw, str):
        return ""
    s = raw.strip()
    if not s:
        return ""
    # 去掉 query 与 hash
    s = s.split("?", 1)[0].split("#", 1)[0].strip()
    if not s:
        return ""
    # 兼容 Mobile Screen 名称 (如 "Mistakes" -> "/mistakes")
    if not s.startswith("/"):
        mapped = MOBILE_SCREEN_TO_ROUTE.get(s.lower())
        if mapped:
            return mapped
        return ""
    # 归一化动态 ID 段
    norm = _NUMERIC_SEGMENT_RE.sub("/:id", s)
    norm = _HEX_ID_SEGMENT_RE.sub("/:id", norm)
    if norm == "/":
        return "/"
    for prefix in ALLOWED_ROUTE_PREFIXES:
        if norm == prefix or norm.startswith(prefix + "/"):
            return norm[:80]
    return ""


def sanitize_diagnostics(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, Any] = {}
    for key in ALLOWED_DIAGNOSTIC_KEYS:
        if key not in raw or raw[key] is None:
            continue
        val = raw[key]
        if isinstance(val, (int, float)):
            out[key] = val
        elif isinstance(val, str):
            cleaned = redact_feedback_text(val, max_len=64)
            if cleaned:
                out[key] = cleaned
    return out


def sanitize_network_breadcrumbs(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    for item in raw[-25:]:
        if not isinstance(item, dict):
            continue
        method = str(item.get("method") or "GET").upper()[:10]
        if method not in ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"):
            method = "GET"
        path_raw = str(item.get("path") or "").split("?", 1)[0].split("#", 1)[0].strip()
        if not path_raw.startswith("/"):
            continue
        path_clean = _HEX_ID_SEGMENT_RE.sub("/:id", _NUMERIC_SEGMENT_RE.sub("/:id", path_raw))[:120]
        entry: dict[str, Any] = {
            "method": method,
            "path": path_clean,
        }
        if item.get("status") is not None:
            try:
                entry["status"] = int(item["status"])
            except (TypeError, ValueError):
                pass
        if item.get("duration_ms") is not None:
            try:
                entry["duration_ms"] = max(0, min(600000, int(item["duration_ms"])))
            except (TypeError, ValueError):
                pass
        if item.get("ts"):
            entry["ts"] = str(item["ts"])[:32]
        if item.get("request_id"):
            entry["request_id"] = redact_feedback_text(item["request_id"], max_len=48)
        out.append(entry)
    return out


def sanitize_error_breadcrumbs(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    for item in raw[-10:]:
        if not isinstance(item, dict):
            continue
        msg = redact_feedback_text(item.get("message"), max_len=240)
        if not msg:
            continue
        entry: dict[str, Any] = {"message": msg}
        if item.get("name"):
            entry["name"] = redact_feedback_text(item["name"], max_len=64)
        if item.get("code"):
            entry["code"] = redact_feedback_text(item["code"], max_len=48)
        route = sanitize_feedback_route(item.get("route"))
        if route:
            entry["route"] = route
        if item.get("ts"):
            entry["ts"] = str(item["ts"])[:32]
        out.append(entry)
    return out


def sanitize_antigravity_remote(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    slash = redact_feedback_text(raw.get("slash_command"), max_len=64)
    if slash:
        out["slash_command"] = slash
    model = redact_feedback_text(raw.get("model"), max_len=64)
    if model:
        out["model"] = model
    ws = str(raw.get("workspace_mode") or "").strip().lower()
    if ws in VALID_WORKSPACE_MODES:
        out["workspace_mode"] = ws
    if "auto_dispatch" in raw:
        out["auto_dispatch"] = bool(raw.get("auto_dispatch"))
    return out or None


def sanitize_extra_context(raw: Any, *, is_admin: bool, is_parent: bool) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, Any] = {}
    src = str(raw.get("source_entry") or "").strip().lower()
    if src in VALID_SOURCE_ENTRIES:
        out["source_entry"] = src
    draft_id = redact_feedback_text(raw.get("draft_id"), max_len=48)
    if draft_id:
        out["draft_id"] = draft_id

    target_mode = str(raw.get("target_mode") or "issue").strip().lower()
    if target_mode not in VALID_TARGET_MODES:
        target_mode = "issue"
    if target_mode == "antigravity" and not is_admin:
        target_mode = "issue"
    out["target_mode"] = target_mode

    for field in ("repro_steps", "expected_behavior", "actual_behavior"):
        val = redact_feedback_text(raw.get(field), max_len=800)
        if val:
            out[field] = val

    if is_admin and target_mode == "antigravity":
        ag = sanitize_antigravity_remote(raw.get("antigravity_remote"))
        if ag:
            out["antigravity_remote"] = ag

    # 家长视角不保留自动 trace_anchors (保护学生页面隐私)
    if not is_parent and isinstance(raw.get("trace_anchors"), dict):
        ta = raw["trace_anchors"]
        clean_ta: dict[str, Any] = {}
        for k in ("conversation_id", "run_id", "turn_id"):
            if ta.get(k) is not None:
                clean_ta[k] = redact_feedback_text(ta[k], max_len=64)
        if clean_ta:
            out["trace_anchors"] = clean_ta

    return out


# ---------------------------------------------------------------------------
# 图片魔数校验与私有磁盘存取
# ---------------------------------------------------------------------------

def _detect_image_type(raw_bytes: bytes) -> tuple[str, str] | None:
    if len(raw_bytes) < 12:
        return None
    if raw_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        return ("image/png", "png")
    if raw_bytes.startswith(b"\xff\xd8\xff"):
        return ("image/jpeg", "jpg")
    if raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
        return ("image/webp", "webp")
    return None


def decode_and_validate_image(b64_data: str, *, max_bytes: int | None = None) -> tuple[bytes, str, str]:
    """解码 base64 (兼容 data URL) 并校验大小与魔数. 失败抛 ValueError."""
    if not isinstance(b64_data, str) or not b64_data.strip():
        raise ValueError("empty_image")
    limit = int(max_bytes) if max_bytes is not None else constants.MAX_DEV_FEEDBACK_IMAGE_BYTES
    s = b64_data.strip()
    if s.startswith("data:") and "," in s:
        s = s.split(",", 1)[1]
    # 粗检 base64 长度，避免解码超大 payload
    max_b64 = int(limit * 1.45) + 128
    if len(s) > max_b64:
        raise ValueError("image_too_large")
    try:
        raw = base64.b64decode(s, validate=True)
    except Exception as exc:
        raise ValueError("invalid_image_base64") from exc
    if not raw or len(raw) > limit:
        raise ValueError("image_too_large")
    detected = _detect_image_type(raw)
    if not detected:
        raise ValueError("unsupported_image_format")
    mime, ext = detected
    return raw, mime, ext


def save_feedback_image(actor_user_id: int, raw_bytes: bytes, ext: str) -> str:
    """将反馈图片保存到 DEV_FEEDBACK_UPLOAD_DIR/<actor_uid>/<uuid>.<ext>，返回相对路径."""
    base_dir = constants.DEV_FEEDBACK_UPLOAD_DIR.resolve()
    user_dir = (base_dir / str(int(actor_user_id))).resolve()
    if base_dir not in user_dir.parents and user_dir != base_dir:
        raise ValueError("invalid_upload_path")
    user_dir.mkdir(parents=True, exist_ok=True)
    filename = f"{uuid.uuid4().hex}.{ext}"
    full_path = (user_dir / filename).resolve()
    if user_dir not in full_path.parents:
        raise ValueError("invalid_upload_path")
    full_path.write_bytes(raw_bytes)
    return f"{int(actor_user_id)}/{filename}"


def read_feedback_image_b64(rel_path: str | None) -> str | None:
    if not rel_path:
        return None
    base_dir = constants.DEV_FEEDBACK_UPLOAD_DIR.resolve()
    try:
        full_path = (base_dir / rel_path).resolve()
    except OSError:
        return None
    if base_dir not in full_path.parents or not full_path.is_file():
        return None
    try:
        return base64.b64encode(full_path.read_bytes()).decode("ascii")
    except OSError:
        return None


# ---------------------------------------------------------------------------
# Draft 确认卡构造 (严格只起草、绝不写库)
# ---------------------------------------------------------------------------

def build_dev_feedback_draft_card(
    *,
    category: str = "bug",
    description: str = "",
    route: str = "",
    repro_steps: str = "",
    expected_behavior: str = "",
    actual_behavior: str = "",
    target_mode: str = "issue",
    antigravity_remote: dict[str, Any] | None = None,
    surface: str = "mobile",
    user: dict[str, Any],
) -> dict[str, Any]:
    """构造内联 DevFeedbackDraftCard 载荷. 严格无 DB 写入与网络副作用."""
    cat = str(category or "bug").strip().lower()
    if cat not in VALID_CATEGORIES:
        cat = "bug"
    surf = str(surface or "mobile").strip().lower()
    if surf not in VALID_SURFACES:
        surf = "mobile"

    admin = is_admin_user(user)
    parent = str(user.get("role") or "") == "parent"
    tmode = str(target_mode or ("idea" if cat == "idea" else "issue")).strip().lower()
    if tmode not in VALID_TARGET_MODES:
        tmode = "issue"
    if tmode == "antigravity" and not admin:
        tmode = "issue"

    clean_desc = redact_feedback_text(description, max_len=2000)
    clean_route = sanitize_feedback_route(route)
    clean_repro = redact_feedback_text(repro_steps, max_len=800)
    clean_expected = redact_feedback_text(expected_behavior, max_len=800)
    clean_actual = redact_feedback_text(actual_behavior, max_len=800)

    return {
        "card_type": "dev_feedback_draft",
        "draft_id": f"dfb_{uuid.uuid4().hex[:12]}",
        "category": cat,
        "surface": surf,
        "route": clean_route,
        "description": clean_desc,
        "repro_steps": clean_repro,
        "expected_behavior": clean_expected,
        "actual_behavior": clean_actual,
        "target_mode": tmode,
        "allow_antigravity_remote": admin,
        "antigravity_remote": sanitize_antigravity_remote(antigravity_remote) if (admin and tmode == "antigravity") else None,
        "allow_screenshot": not parent,
        "allow_diagnostics": not parent,
        "is_review_demo": is_review_demo_user(user),
        "status": "draft",
    }


# ---------------------------------------------------------------------------
# 序列化与共创状态解析
# ---------------------------------------------------------------------------

def _loads_json(raw: str | None, default: Any) -> Any:
    if not raw:
        return default
    try:
        val = json.loads(raw)
        return val if type(val) is type(default) else default
    except (ValueError, TypeError):
        return default


def resolve_execution_state(row: dict[str, Any], extra_ctx: dict[str, Any]) -> dict[str, Any]:
    sys_exec = extra_ctx.get("system_execution")
    if not isinstance(sys_exec, dict):
        sys_exec = {}
    hub_status = str(sys_exec.get("hub_status") or "").strip().lower()
    if not hub_status:
        hub_status = "queued" if row.get("feedback_status") == "pending" else "ready"
    stage, stage_label = HUB_STATUS_TO_STAGE.get(hub_status, ("queued", "已排队"))
    if extra_ctx.get("sandbox_demo"):
        stage, stage_label = ("queued", "演示沙盒已记录")

    thread = extra_ctx.get("cocreation_thread")
    if not isinstance(thread, list):
        thread = []
    user_res = str(extra_ctx.get("user_resolution") or "none")
    if user_res not in VALID_USER_RESOLUTIONS:
        user_res = "none"

    pending_interaction = sys_exec.get("pending_interaction")
    if not isinstance(pending_interaction, dict):
        pending_interaction = None

    return {
        "stage": stage,
        "stage_label": stage_label,
        "hub_status": hub_status,
        "hub_request_id": row.get("hub_request_id") or sys_exec.get("hub_request_id"),
        "release_ref": sys_exec.get("release_ref"),
        "system_reply": sys_exec.get("system_reply"),
        "pending_interaction": pending_interaction,
        "cocreation_thread": thread,
        "user_resolution": user_res,
    }


def serialize_feedback_for_user(row: dict[str, Any]) -> dict[str, Any]:
    extra_ctx = _loads_json(row.get("extra_context"), {})
    state = resolve_execution_state(row, extra_ctx)
    extra_imgs = _loads_json(row.get("extra_images_json"), [])
    img_count = (1 if row.get("screenshot_path") else 0) + len(extra_imgs)
    return {
        "id": row["id"],
        "category": row["category"],
        "surface": row["surface"],
        "route": row.get("route") or "",
        "description": row["description"],
        "repro_steps": extra_ctx.get("repro_steps") or "",
        "expected_behavior": extra_ctx.get("expected_behavior") or "",
        "actual_behavior": extra_ctx.get("actual_behavior") or "",
        "target_mode": extra_ctx.get("target_mode") or "issue",
        "draft_id": extra_ctx.get("draft_id"),
        "image_count": img_count,
        "feedback_status": row["feedback_status"],
        "stage": state["stage"],
        "stage_label": state["stage_label"],
        "hub_status": state["hub_status"],
        "hub_request_id": state["hub_request_id"],
        "release_ref": state["release_ref"],
        "system_reply": state["system_reply"],
        "pending_interaction": state["pending_interaction"],
        "cocreation_thread": state["cocreation_thread"],
        "user_resolution": state["user_resolution"],
        "sandbox_demo": bool(extra_ctx.get("sandbox_demo")),
        "created_at": row["created_at"],
        "updated_at": row.get("updated_at") or row["created_at"],
    }


def serialize_feedback_for_admin_hub(row: dict[str, Any], *, include_screenshot: bool = True) -> dict[str, Any]:
    """返回与 ~/.local/share/reva-hub/backend_sync.py 100% 兼容的结构."""
    extra_ctx = _loads_json(row.get("extra_context"), {})
    state = resolve_execution_state(row, extra_ctx)
    shot_b64 = read_feedback_image_b64(row.get("screenshot_path")) if include_screenshot else None
    return {
        "id": row["id"],
        "user_id": row["actor_user_id"],
        "actor_role": row["actor_role"],
        "category": row["category"],
        "surface": row["surface"],
        "route": row.get("route") or "",
        "description": row["description"],
        "screenshot_mime": row.get("screenshot_mime"),
        "screenshot_base64": shot_b64,
        "app_diagnostics": _loads_json(row.get("app_diagnostics"), {}),
        "network_breadcrumbs": _loads_json(row.get("network_breadcrumbs"), []),
        "error_breadcrumbs": _loads_json(row.get("error_breadcrumbs"), []),
        "extra_context": extra_ctx,
        "cocreation_thread": state["cocreation_thread"],
        "user_resolution": state["user_resolution"],
        "feedback_status": row["feedback_status"],
        "hub_request_id": row.get("hub_request_id"),
        "acked_at": row.get("acked_at"),
        "created_at": row["created_at"],
        "updated_at": row.get("updated_at") or row["created_at"],
    }


def build_sse_event_payload(row: dict[str, Any]) -> dict[str, Any]:
    """严格 6 字段脱敏 SSE 事件，绝不包含描述、截图或个人信息."""
    return {
        "event": "dev_feedback.created",
        "feedback_id": int(row["id"]),
        "category": str(row.get("category") or "bug"),
        "surface": str(row.get("surface") or "mobile"),
        "route": str(row.get("route") or ""),
        "created_at": str(row.get("created_at") or ""),
    }
