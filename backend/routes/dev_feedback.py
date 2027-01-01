"""产品开发反馈与 reva-hub 队列路由蓝图.

用户侧 (@login_required, 允许学生与家长本人提交/查看自己的反馈):
- POST /api/dev-feedback            提交脱敏反馈 (每分钟每账号限流 5 次)
- GET  /api/dev-feedback/mine       查询本人提交记录与共创进度
- POST /api/dev-feedback/<id>/reply 回复共创追问 / confirm_plan / reopen

管理 / reva-hub 侧 (支持 EDU_HUB_ADMIN_TOKEN 或 EDU_ADMIN_USER_IDS):
- GET  /api/admin/dev-feedback
- POST /api/admin/dev-feedback/<id>/ack
- POST /api/admin/dev-feedback/<id>/status
- GET  /api/admin/dev-feedback/events (只读脱敏 SSE 唤醒流)
"""
from __future__ import annotations

from collections import defaultdict, deque
from functools import wraps
import json
import threading
import time
from typing import Any

from flask import Blueprint, Response, g, jsonify, request, stream_with_context

import constants
from auth import (
    _extract_bearer_token,
    get_current_user_id,
    load_current_user,
    login_required,
)
from db import db, row_to_dict, rows_to_dicts
from dev_feedback_service import (
    VALID_CATEGORIES,
    VALID_SURFACES,
    build_sse_event_payload,
    decode_and_validate_image,
    is_admin_user,
    is_review_demo_user,
    is_sse_shutdown,
    notify_feedback_event,
    now_iso_utc,
    redact_feedback_text,
    sanitize_diagnostics,
    sanitize_error_breadcrumbs,
    sanitize_extra_context,
    sanitize_feedback_route,
    sanitize_network_breadcrumbs,
    save_feedback_image,
    serialize_feedback_for_admin_hub,
    serialize_feedback_for_user,
    verify_hub_admin_token,
    wait_feedback_event,
)
from http_utils import json_body

bp = Blueprint("dev_feedback", __name__)

# 每账号每分钟最多 5 次提交 / 15 次共创回复
_RATE_WINDOW_SEC = 60.0
_RATE_MAX_SUBMISSIONS = 5
_REPLY_RATE_MAX = 15
_rate_lock = threading.Lock()
_rate_buckets: dict[int, deque[float]] = defaultdict(deque)
_reply_rate_buckets: dict[int, deque[float]] = defaultdict(deque)


def reset_dev_feedback_rate_limit() -> None:
    with _rate_lock:
        _rate_buckets.clear()
        _reply_rate_buckets.clear()


def _check_and_record_rate_limit(actor_uid: int) -> bool:
    now = time.monotonic()
    with _rate_lock:
        q = _rate_buckets[actor_uid]
        cutoff = now - _RATE_WINDOW_SEC
        while q and q[0] < cutoff:
            q.popleft()
        if len(q) >= _RATE_MAX_SUBMISSIONS:
            return False
        q.append(now)
        return True


def _check_and_record_reply_rate_limit(actor_uid: int) -> bool:
    now = time.monotonic()
    with _rate_lock:
        q = _reply_rate_buckets[actor_uid]
        cutoff = now - _RATE_WINDOW_SEC
        while q and q[0] < cutoff:
            q.popleft()
        if len(q) >= _REPLY_RATE_MAX:
            return False
        q.append(now)
        return True


def admin_or_hub_required(fn):
    """允许 reva-hub 静态高熵 Token 或已配置的管理员会话访问."""
    @wraps(fn)
    def wrapper(*args, **kwargs):
        token = _extract_bearer_token()
        if token and verify_hub_admin_token(token):
            g.hub_admin = True
            g.current_user = None
            return fn(*args, **kwargs)
        uid = get_current_user_id()
        if not uid:
            return jsonify({"error": "unauthorized"}), 401
        with db() as conn:
            user = load_current_user(conn)
        if not user:
            return jsonify({"error": "unauthorized"}), 401
        if not is_admin_user(user):
            return jsonify({"error": "admin_required"}), 403
        g.hub_admin = False
        g.current_user = user
        return fn(*args, **kwargs)
    return wrapper


# Endpoints accessible to Health SSO read-only viewers (self-actor feedback only)
VIEWER_FEEDBACK_ENDPOINTS = frozenset({
    "dev_feedback.create_dev_feedback",
    "dev_feedback.list_my_dev_feedback",
    "dev_feedback.get_my_dev_feedback",
    "dev_feedback.reply_dev_feedback",
})

HUB_ADMIN_WRITE_ENDPOINTS = frozenset({
    "dev_feedback.admin_ack_feedback",
    "dev_feedback.admin_update_feedback_status",
})


# ---------------------------------------------------------------------------
# 用户侧端点
# ---------------------------------------------------------------------------

@bp.post("/api/dev-feedback")
@login_required
def create_dev_feedback():
    user = g.current_user
    actor_uid = int(user["id"])
    actor_role = str(user.get("role") or "student")
    is_parent = actor_role == "parent"
    is_admin = is_admin_user(user)
    is_demo = is_review_demo_user(user)

    payload = json_body()
    # 幂等去重优先于限流，避免网络抖动重传同一 draft_id 误触 429（优先级与 sanitize_extra_context 保持一致）
    raw_extra_obj = payload.get("extra_context") if isinstance(payload.get("extra_context"), dict) else {}
    early_draft_id = redact_feedback_text(raw_extra_obj.get("draft_id") or payload.get("draft_id"), max_len=48)
    if early_draft_id:
        with db() as conn:
            recent_rows = conn.execute(
                """SELECT * FROM dev_feedback_items
                   WHERE actor_user_id = ?
                   ORDER BY id DESC LIMIT 20""",
                (actor_uid,),
            ).fetchall()
        for r in recent_rows:
            rd = row_to_dict(r)
            try:
                rc = json.loads(rd.get("extra_context") or "{}")
            except ValueError:
                rc = {}
            if rc.get("draft_id") == early_draft_id:
                return jsonify(serialize_feedback_for_user(rd)), 200

    if not _check_and_record_rate_limit(actor_uid):
        resp = jsonify({"error": "rate_limited", "message": "提交太频繁，请 1 分钟后再试"})
        resp.headers["Retry-After"] = "60"
        return resp, 429

    category = str(payload.get("category") or "bug").strip().lower()
    if category not in VALID_CATEGORIES:
        return jsonify({"error": "invalid_category"}), 400
    surface = str(payload.get("surface") or "mobile").strip().lower()
    if surface not in VALID_SURFACES:
        return jsonify({"error": "invalid_surface"}), 400

    description = redact_feedback_text(payload.get("description"), max_len=2000)
    if len(description) < 3:
        return jsonify({"error": "description_too_short"}), 400

    route = sanitize_feedback_route(payload.get("route"))

    # 图片校验: 家长角色严格禁止上传截图
    raw_shot = payload.get("screenshot_base64")
    raw_extra_imgs = payload.get("extra_images") or []
    if not isinstance(raw_extra_imgs, list):
        return jsonify({"error": "invalid_extra_images"}), 400

    has_any_image = bool(raw_shot) or len(raw_extra_imgs) > 0
    if is_parent and has_any_image:
        return jsonify({"error": "parent_screenshot_not_allowed"}), 403

    images_to_decode: list[str] = []
    if raw_shot:
        images_to_decode.append(str(raw_shot))
    for item in raw_extra_imgs:
        if isinstance(item, str) and item.strip():
            images_to_decode.append(item)
        elif isinstance(item, dict) and item.get("base64"):
            images_to_decode.append(str(item["base64"]))

    if len(images_to_decode) > constants.MAX_DEV_FEEDBACK_IMAGES:
        return jsonify({"error": "too_many_images", "max": constants.MAX_DEV_FEEDBACK_IMAGES}), 400

    decoded_images: list[tuple[bytes, str, str]] = []
    for img_b64 in images_to_decode:
        try:
            decoded_images.append(decode_and_validate_image(img_b64))
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400

    # 家长视角仅保留静态 appVersion/platform，不收集自动面包屑与 trace_anchors
    diagnostics = sanitize_diagnostics(payload.get("app_diagnostics"))
    if is_parent:
        diagnostics = {k: v for k, v in diagnostics.items() if k in ("appVersion", "buildNumber", "platform")}
        net_crumbs: list[dict[str, Any]] = []
        err_crumbs: list[dict[str, Any]] = []
    else:
        net_crumbs = sanitize_network_breadcrumbs(payload.get("network_breadcrumbs"))
        err_crumbs = sanitize_error_breadcrumbs(payload.get("error_breadcrumbs"))

    # 合并顶层辅助字段与 extra_context
    merged_extra: dict[str, Any] = {}
    if isinstance(payload.get("extra_context"), dict):
        merged_extra.update(payload["extra_context"])
    for k in ("repro_steps", "expected_behavior", "actual_behavior", "target_mode", "antigravity_remote", "draft_id", "source_entry"):
        if payload.get(k) is not None and k not in merged_extra:
            merged_extra[k] = payload.get(k)
    extra_ctx = sanitize_extra_context(merged_extra, is_admin=is_admin, is_parent=is_parent)

    # 保存图片至私有目录（若后续 DB 写入失败则清理孤儿文件）
    screenshot_mime: str | None = None
    screenshot_path: str | None = None
    extra_image_paths: list[dict[str, str]] = []
    saved_rel_paths: list[str] = []
    for idx, (raw_bytes, mime, ext) in enumerate(decoded_images):
        rel = save_feedback_image(actor_uid, raw_bytes, ext)
        saved_rel_paths.append(rel)
        if idx == 0:
            screenshot_mime = mime
            screenshot_path = rel
        else:
            extra_image_paths.append({"path": rel, "mime": mime})

    now_ts = now_iso_utc()
    extra_ctx.setdefault("cocreation_thread", [])
    extra_ctx.setdefault("user_resolution", "none")

    # 审核演示账号沙盒隔离：不推送真实生产 reva-hub 队列
    fb_status = "pending"
    hub_req_id = None
    acked_at = None
    if is_demo:
        extra_ctx["sandbox_demo"] = True
        fb_status = "acked"
        hub_req_id = "DEMO-SANDBOX"
        acked_at = now_ts

    try:
        with db() as conn:
            cur = conn.execute(
                """INSERT INTO dev_feedback_items
                   (actor_user_id, actor_role, category, surface, route, description,
                    screenshot_mime, screenshot_path, extra_images_json,
                    app_diagnostics, network_breadcrumbs, error_breadcrumbs,
                    extra_context, feedback_status, hub_request_id, acked_at,
                    created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    actor_uid,
                    actor_role,
                    category,
                    surface,
                    route,
                    description,
                    screenshot_mime,
                    screenshot_path,
                    json.dumps(extra_image_paths, ensure_ascii=False) if extra_image_paths else None,
                    json.dumps(diagnostics, ensure_ascii=False),
                    json.dumps(net_crumbs, ensure_ascii=False),
                    json.dumps(err_crumbs, ensure_ascii=False),
                    json.dumps(extra_ctx, ensure_ascii=False),
                    fb_status,
                    hub_req_id,
                    acked_at,
                    now_ts,
                    now_ts,
                ),
            )
            new_row = conn.execute(
                "SELECT * FROM dev_feedback_items WHERE id = ?", (cur.lastrowid,)
            ).fetchone()
    except Exception:
        base_dir = constants.DEV_FEEDBACK_UPLOAD_DIR.resolve()
        for rel in saved_rel_paths:
            try:
                p = (constants.DEV_FEEDBACK_UPLOAD_DIR / rel).resolve()
                if base_dir in p.parents and p.is_file():
                    p.unlink(missing_ok=True)
            except OSError:
                pass
        raise

    if not is_demo:
        notify_feedback_event()

    return jsonify(serialize_feedback_for_user(row_to_dict(new_row))), 201


@bp.get("/api/dev-feedback/mine")
@login_required
def list_my_dev_feedback():
    actor_uid = int(g.current_user["id"])
    try:
        limit = max(1, min(int(request.args.get("limit", 20)), 50))
    except ValueError:
        limit = 20
    with db() as conn:
        rows = conn.execute(
            """SELECT * FROM dev_feedback_items
               WHERE actor_user_id = ?
               ORDER BY id DESC LIMIT ?""",
            (actor_uid, limit),
        ).fetchall()
    items = [serialize_feedback_for_user(row_to_dict(r)) for r in rows]
    return jsonify({"items": items})


@bp.get("/api/dev-feedback/<int:fid>")
@login_required
def get_my_dev_feedback(fid: int):
    """查询本人单条反馈的最新实时进度与共创线程（供对话内卡片一键刷新，按 actor_user_id 隔离防 ID 枚举）."""
    actor_uid = int(g.current_user["id"])
    with db() as conn:
        row = conn.execute(
            "SELECT * FROM dev_feedback_items WHERE id = ? AND actor_user_id = ?",
            (fid, actor_uid),
        ).fetchone()
    if not row:
        return jsonify({"error": "not_found"}), 404
    return jsonify(serialize_feedback_for_user(row_to_dict(row)))


@bp.post("/api/dev-feedback/<int:fid>/reply")
@login_required
def reply_dev_feedback(fid: int):
    actor_uid = int(g.current_user["id"])
    payload = json_body()
    action = str(payload.get("action") or "reply").strip().lower()
    if action not in ("reply", "confirm_plan", "reopen"):
        return jsonify({"error": "invalid_action"}), 400
    text = redact_feedback_text(payload.get("text"), max_len=1500)
    if action == "reply" and not text:
        return jsonify({"error": "text_required"}), 400

    with db() as conn:
        row = conn.execute(
            "SELECT * FROM dev_feedback_items WHERE id = ?", (fid,)
        ).fetchone()
        if not row:
            return jsonify({"error": "not_found"}), 404
        if int(row["actor_user_id"]) != actor_uid:
            return jsonify({"error": "forbidden"}), 403

        if not _check_and_record_reply_rate_limit(actor_uid):
            resp = jsonify({"error": "rate_limited", "message": "回复太频繁，请稍后再试"})
            resp.headers["Retry-After"] = "60"
            return resp, 429

        rd = row_to_dict(row)
        try:
            extra_ctx = json.loads(rd.get("extra_context") or "{}")
            if not isinstance(extra_ctx, dict):
                extra_ctx = {}
        except ValueError:
            extra_ctx = {}

        thread = extra_ctx.get("cocreation_thread")
        if not isinstance(thread, list):
            thread = []

        now_ts = now_iso_utc()
        if action == "confirm_plan":
            msg_text = text or "确认此方案，按这个方向推进。"
            extra_ctx["user_resolution"] = "plan_confirmed"
        elif action == "reopen":
            msg_text = text or "问题仍未解决，请重新打开处理。"
            extra_ctx["user_resolution"] = "reopened"
        else:
            msg_text = text

        thread.append({
            "role": "user",
            "action": action,
            "text": msg_text,
            "created_at": now_ts,
        })
        extra_ctx["cocreation_thread"] = thread[-50:]

        sys_exec = extra_ctx.get("system_execution")
        if isinstance(sys_exec, dict):
            sys_exec["pending_interaction"] = None
            if action == "confirm_plan":
                sys_exec["hub_status"] = "ready"
            elif action == "reopen":
                sys_exec["hub_status"] = "queued"
            extra_ctx["system_execution"] = sys_exec

        next_status = "acked" if extra_ctx.get("sandbox_demo") else "pending"
        conn.execute(
            """UPDATE dev_feedback_items
               SET extra_context = ?, feedback_status = ?, updated_at = ?
               WHERE id = ?""",
            (json.dumps(extra_ctx, ensure_ascii=False), next_status, now_ts, fid),
        )
        updated = conn.execute(
            "SELECT * FROM dev_feedback_items WHERE id = ?", (fid,)
        ).fetchone()

    if not extra_ctx.get("sandbox_demo"):
        notify_feedback_event()

    return jsonify(serialize_feedback_for_user(row_to_dict(updated)))


# ---------------------------------------------------------------------------
# 管理 / reva-hub 侧端点
# ---------------------------------------------------------------------------

@bp.get("/api/admin/dev-feedback")
@admin_or_hub_required
def admin_list_feedback():
    status = (request.args.get("status") or "pending").strip().lower()
    if status not in ("pending", "acked", "all"):
        return jsonify({"error": "invalid_status"}), 400
    try:
        limit = max(1, min(int(request.args.get("limit", 50)), 100))
        after_id = max(0, int(request.args.get("after_id", 0)))
    except ValueError:
        return jsonify({"error": "invalid_pagination"}), 400

    where = ["id > ?"]
    args: list[Any] = [after_id]
    if status != "all":
        where.append("feedback_status = ?")
        args.append(status)
    where_sql = " AND ".join(where)

    with db() as conn:
        rows = conn.execute(
            f"""SELECT * FROM dev_feedback_items
                WHERE {where_sql}
                ORDER BY id ASC LIMIT ?""",
            args + [limit + 1],
        ).fetchall()

    raw_dicts = rows_to_dicts(rows)
    has_more = len(raw_dicts) > limit
    page = raw_dicts[:limit]
    items = [serialize_feedback_for_admin_hub(r, include_screenshot=True) for r in page]
    return jsonify({"items": items, "has_more": has_more})


@bp.post("/api/admin/dev-feedback/<int:fid>/ack")
@admin_or_hub_required
def admin_ack_feedback(fid: int):
    payload = json_body()
    hub_req_id = redact_feedback_text(payload.get("hub_request_id"), max_len=64) or None
    now_ts = now_iso_utc()
    with db() as conn:
        row = conn.execute(
            "SELECT * FROM dev_feedback_items WHERE id = ?", (fid,)
        ).fetchone()
        if not row:
            return jsonify({"error": "not_found"}), 404
        conn.execute(
            """UPDATE dev_feedback_items
               SET feedback_status = 'acked',
                   hub_request_id = COALESCE(?, hub_request_id),
                   acked_at = ?,
                   updated_at = ?
               WHERE id = ?""",
            (hub_req_id, now_ts, now_ts, fid),
        )
        updated = conn.execute(
            "SELECT * FROM dev_feedback_items WHERE id = ?", (fid,)
        ).fetchone()
    return jsonify(serialize_feedback_for_admin_hub(row_to_dict(updated), include_screenshot=False))


@bp.post("/api/admin/dev-feedback/<int:fid>/status")
@admin_or_hub_required
def admin_update_feedback_status(fid: int):
    payload = json_body()
    hub_status = str(payload.get("hub_status") or "").strip().lower()[:32]
    hub_req_id = redact_feedback_text(payload.get("hub_request_id"), max_len=64) or None
    system_reply = redact_feedback_text(payload.get("system_reply"), max_len=800)
    release_ref = redact_feedback_text(payload.get("release_ref"), max_len=80) or None

    raw_opts = payload.get("quick_options")
    quick_options: list[str] = []
    if isinstance(raw_opts, list):
        for o in raw_opts[:4]:
            s = redact_feedback_text(o, max_len=40)
            if s:
                quick_options.append(s)

    pending_interaction = payload.get("pending_interaction")
    if pending_interaction is not None and not isinstance(pending_interaction, dict):
        pending_interaction = None

    now_ts = now_iso_utc()
    with db() as conn:
        row = conn.execute(
            "SELECT * FROM dev_feedback_items WHERE id = ?", (fid,)
        ).fetchone()
        if not row:
            return jsonify({"error": "not_found"}), 404
        rd = row_to_dict(row)
        try:
            extra_ctx = json.loads(rd.get("extra_context") or "{}")
            if not isinstance(extra_ctx, dict):
                extra_ctx = {}
        except ValueError:
            extra_ctx = {}

        sys_exec = extra_ctx.get("system_execution")
        if not isinstance(sys_exec, dict):
            sys_exec = {}
        if hub_status:
            sys_exec["hub_status"] = hub_status
        if hub_req_id:
            sys_exec["hub_request_id"] = hub_req_id
        if release_ref:
            sys_exec["release_ref"] = release_ref
        if system_reply:
            sys_exec["system_reply"] = system_reply
            thread = extra_ctx.get("cocreation_thread")
            if not isinstance(thread, list):
                thread = []
            thread.append({
                "role": "system",
                "text": system_reply,
                "quick_options": quick_options,
                "created_at": now_ts,
            })
            extra_ctx["cocreation_thread"] = thread[-50:]
            if hub_status == "discussing" and pending_interaction is None:
                pending_interaction = {
                    "kind": "cocreation_reply",
                    "prompt": system_reply,
                    "quick_options": quick_options,
                }
        if pending_interaction is not None:
            sys_exec["pending_interaction"] = pending_interaction
        elif hub_status in ("done", "shipped", "skipped", "archived", "in_progress_local", "in_progress_studio", "pr_ready"):
            sys_exec["pending_interaction"] = None
        sys_exec["updated_at"] = now_ts
        extra_ctx["system_execution"] = sys_exec

        conn.execute(
            """UPDATE dev_feedback_items
               SET extra_context = ?,
                   hub_request_id = COALESCE(?, hub_request_id),
                   updated_at = ?
               WHERE id = ?""",
            (json.dumps(extra_ctx, ensure_ascii=False), hub_req_id, now_ts, fid),
        )
        updated = conn.execute(
            "SELECT * FROM dev_feedback_items WHERE id = ?", (fid,)
        ).fetchone()

    return jsonify(serialize_feedback_for_admin_hub(row_to_dict(updated), include_screenshot=False))


@bp.get("/api/admin/dev-feedback/events")
@admin_or_hub_required
def admin_feedback_events():
    """只读脱敏 SSE 唤醒流：仅发送 6 个元数据字段，无正文无截图，支持跨 worker SQLite WAL 轮询."""
    try:
        max_seconds = max(1, min(int(request.args.get("max_seconds", 300)), 300))
    except ValueError:
        max_seconds = 300
    keepalive_sec = 15.0
    poll_sec = 1.5

    def _generate():
        started = time.monotonic()
        last_keepalive = started
        seen_versions: dict[int, str] = {}

        # 初始化基线：记录当前已在库里的 pending 记录，避免历史积压风暴；
        # reva-hub 在连上 SSE 前已调用一次 GET /api/admin/dev-feedback?status=pending。
        with db() as conn:
            init_rows = conn.execute(
                "SELECT id, updated_at FROM dev_feedback_items WHERE feedback_status = 'pending'"
            ).fetchall()
            for r in init_rows:
                seen_versions[int(r["id"])] = str(r["updated_at"] or "")

        yield ": connected\n\n"
        seq = 0

        while True:
            if is_sse_shutdown():
                yield "event: dev_feedback.shutdown\ndata: {\"event\":\"dev_feedback.shutdown\"}\n\n"
                return
            now_mono = time.monotonic()
            if now_mono - started >= max_seconds:
                yield ": rotate\n\n"
                return

            with db() as conn:
                rows = conn.execute(
                    """SELECT id, category, surface, route, created_at, updated_at
                       FROM dev_feedback_items
                       WHERE feedback_status = 'pending'
                       ORDER BY id ASC LIMIT 50"""
                ).fetchall()

            for r in rows:
                fid = int(r["id"])
                ver = str(r["updated_at"] or "")
                if seen_versions.get(fid) != ver:
                    seen_versions[fid] = ver
                    ev_payload = build_sse_event_payload(row_to_dict(r))
                    yield f"event: dev_feedback.created\ndata: {json.dumps(ev_payload, ensure_ascii=False)}\n\n"

            if now_mono - last_keepalive >= keepalive_sec:
                last_keepalive = now_mono
                yield ": keepalive\n\n"

            remaining = max_seconds - (time.monotonic() - started)
            if remaining <= 0:
                yield ": rotate\n\n"
                return
            seq = wait_feedback_event(seq, timeout=min(poll_sec, remaining))

    headers = {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "Connection": "keep-alive",
    }
    return Response(stream_with_context(_generate()), headers=headers)
