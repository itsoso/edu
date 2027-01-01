"""「小趋势」统一学习 Agent 对话路由蓝图.

端点:
- GET    /api/agent/bootstrap
- GET    /api/agent/conversations
- GET    /api/agent/conversations/<id>/messages  (实时水合 write_intent 与跨端 dev_feedback 提交态)
- PATCH  /api/agent/conversations/<id>           (重命名会话)
- DELETE /api/agent/conversations/<id>
- POST   /api/agent/chat/stream                  (支持多模态拍题 image_base64, 学生本人专属)
- POST   /api/agent/write-intents/<id>/confirm
- POST   /api/agent/write-intents/<id>/cancel
"""
from __future__ import annotations

from collections import deque
import json
import threading
import time
from typing import Any

from flask import Blueprint, Response, g, jsonify, request, stream_with_context

from agent_chat import (
    MAX_CHAT_IMAGE_BYTES,
    build_bootstrap_payload,
    cancel_write_intent,
    confirm_write_intent,
    run_agent_turn_stream,
)
from agent_write_intents import is_iso_past
from auth import login_required, student_only
from db import db, row_to_dict, rows_to_dicts
from dev_feedback_service import (
    decode_and_validate_image,
    redact_feedback_text,
    serialize_feedback_for_user,
)
from http_utils import json_body
from llm import LLMClient

bp = Blueprint("agent_chat", __name__)

_CHAT_RATE_WINDOW_SEC = 60.0
_CHAT_RATE_MAX_TURNS = 20
_CHAT_REPLAY_MAX_TURNS = 60
_chat_rate_lock = threading.Lock()
_chat_rate_buckets: dict[int, deque[float]] = {}
_chat_replay_buckets: dict[int, deque[float]] = {}


def reset_agent_chat_rate_limit() -> None:
    with _chat_rate_lock:
        _chat_rate_buckets.clear()
        _chat_replay_buckets.clear()


def _check_bucket(buckets: dict[int, deque[float]], actor_uid: int, max_count: int) -> bool:
    now = time.monotonic()
    cutoff = now - _CHAT_RATE_WINDOW_SEC
    with _chat_rate_lock:
        # 顺手淘汰过期空桶，防止字典长期增长
        if len(buckets) > 256:
            stale = [uid for uid, dq in buckets.items() if not dq or dq[-1] < cutoff]
            for uid in stale:
                buckets.pop(uid, None)
        q = buckets.get(actor_uid)
        if q is None:
            q = deque()
            buckets[actor_uid] = q
        while q and q[0] < cutoff:
            q.popleft()
        if len(q) >= max_count:
            return False
        q.append(now)
        return True


def _check_and_record_chat_rate_limit(actor_uid: int, *, is_replay: bool = False) -> bool:
    if is_replay:
        return _check_bucket(_chat_replay_buckets, actor_uid, _CHAT_REPLAY_MAX_TURNS)
    return _check_bucket(_chat_rate_buckets, actor_uid, _CHAT_RATE_MAX_TURNS)


@bp.get("/api/agent/bootstrap")
@login_required
def bootstrap():
    with db() as conn:
        data = build_bootstrap_payload(conn, g.current_user, g.owner_id)
    return jsonify(data)


@bp.get("/api/agent/conversations")
@login_required
def list_conversations():
    actor_uid = int(g.current_user["id"])
    try:
        limit = max(1, min(int(request.args.get("limit", 25)), 50))
    except ValueError:
        limit = 25
    with db() as conn:
        rows = conn.execute(
            """SELECT c.id, c.title, c.last_message_at, c.created_at,
                      (SELECT COUNT(*) FROM agent_messages m WHERE m.conversation_id = c.id) AS message_count
               FROM agent_conversations c
               WHERE c.actor_user_id = ?
               ORDER BY c.last_message_at DESC, c.id DESC
               LIMIT ?""",
            (actor_uid, limit),
        ).fetchall()
    return jsonify({"items": rows_to_dicts(rows)})


@bp.get("/api/agent/conversations/<int:cid>/messages")
@login_required
def list_messages(cid: int):
    actor_uid = int(g.current_user["id"])
    with db() as conn:
        conv = conn.execute(
            "SELECT id, actor_user_id, title, last_message_at, created_at FROM agent_conversations WHERE id = ?",
            (cid,),
        ).fetchone()
        if not conv:
            return jsonify({"error": "not_found"}), 404
        if int(conv["actor_user_id"]) != actor_uid:
            return jsonify({"error": "forbidden"}), 403
        rows = conn.execute(
            """SELECT id, conversation_id, client_turn_id, role, content, cards_json, tool_trace_json, run_id, created_at
               FROM agent_messages
               WHERE conversation_id = ?
               ORDER BY id ASC LIMIT 200""",
            (cid,),
        ).fetchall()

        wi_rows = conn.execute(
            "SELECT id, status, receipt_json, expires_at FROM edu_write_intents WHERE conversation_id = ? AND actor_user_id = ?",
            (cid, actor_uid),
        ).fetchall()
        wi_map = {r["id"]: row_to_dict(r) for r in wi_rows}

        # 跨端水合：查本人近期 dev_feedback_items，按 draft_id 映射到 dev_feedback_draft 卡片
        fb_rows = conn.execute(
            "SELECT * FROM dev_feedback_items WHERE actor_user_id = ? ORDER BY id DESC LIMIT 60",
            (actor_uid,),
        ).fetchall()
        fb_by_draft: dict[str, dict[str, Any]] = {}
        for fr in fb_rows:
            ser = serialize_feedback_for_user(row_to_dict(fr))
            did = ser.get("draft_id")
            if did and did not in fb_by_draft:
                fb_by_draft[str(did)] = ser

    messages = []
    for r in rows:
        d = row_to_dict(r)
        try:
            cards = json.loads(d.pop("cards_json") or "[]")
        except ValueError:
            cards = []
        try:
            trace = json.loads(d.pop("tool_trace_json") or "[]")
        except ValueError:
            trace = []
        if isinstance(cards, list):
            for c in cards:
                if not isinstance(c, dict):
                    continue
                if c.get("card_type") == "write_intent":
                    live = wi_map.get(c.get("intent_id"))
                    if live:
                        live_status = live["status"]
                        if live_status == "pending" and is_iso_past(live.get("expires_at")):
                            live_status = "expired"
                        c["status"] = live_status
                        if live.get("receipt_json"):
                            try:
                                c["receipt"] = json.loads(live["receipt_json"])
                            except ValueError:
                                pass
                elif c.get("card_type") == "dev_feedback_draft":
                    did = c.get("draft_id")
                    if did and str(did) in fb_by_draft:
                        c["submitted_item"] = fb_by_draft[str(did)]
        d["cards"] = cards if isinstance(cards, list) else []
        d["tool_trace"] = trace if isinstance(trace, list) else []
        messages.append(d)

    return jsonify({"conversation": row_to_dict(conv), "messages": messages})


@bp.patch("/api/agent/conversations/<int:cid>")
@login_required
def rename_conversation(cid: int):
    actor_uid = int(g.current_user["id"])
    payload = json_body()
    title = redact_feedback_text(payload.get("title"), max_len=40)
    if not title:
        return jsonify({"error": "title_required"}), 400
    with db() as conn:
        conv = conn.execute(
            "SELECT id, actor_user_id FROM agent_conversations WHERE id = ?", (cid,)
        ).fetchone()
        if not conv:
            return jsonify({"error": "not_found"}), 404
        if int(conv["actor_user_id"]) != actor_uid:
            return jsonify({"error": "forbidden"}), 403
        conn.execute("UPDATE agent_conversations SET title = ? WHERE id = ?", (title, cid))
    return jsonify({"ok": True, "id": cid, "title": title})


@bp.delete("/api/agent/conversations/<int:cid>")
@login_required
def delete_conversation(cid: int):
    actor_uid = int(g.current_user["id"])
    with db() as conn:
        conv = conn.execute(
            "SELECT id, actor_user_id FROM agent_conversations WHERE id = ?", (cid,)
        ).fetchone()
        if not conv:
            return jsonify({"error": "not_found"}), 404
        if int(conv["actor_user_id"]) != actor_uid:
            return jsonify({"error": "forbidden"}), 403
        conn.execute("DELETE FROM agent_conversations WHERE id = ?", (cid,))
    return jsonify({"ok": True})


@bp.post("/api/agent/chat/stream")
@login_required
def chat_stream():
    payload = json_body()
    message = str(payload.get("message") or "").strip()
    raw_image = payload.get("image_base64")
    has_image = bool(isinstance(raw_image, str) and raw_image.strip())

    if not message and not has_image:
        return jsonify({"error": "message_required"}), 400
    if len(message) > 2000:
        return jsonify({"error": "message_too_long"}), 400

    # 家长角色禁止在对话中发送图片（保护孩子作业与页面隐私）
    if has_image and str(g.current_user.get("role") or "") == "parent":
        return jsonify({"error": "parent_image_not_allowed"}), 403

    image_data_url: str | None = None
    if has_image:
        try:
            raw_bytes, mime, _ext = decode_and_validate_image(
                str(raw_image), max_bytes=MAX_CHAT_IMAGE_BYTES
            )
            image_data_url = LLMClient.compress_image_bytes_to_data_url(
                raw_bytes, mime=mime, max_edge=1400, quality=78
            )
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400

    raw_cid = payload.get("conversation_id")
    cid: int | None = None
    if raw_cid is not None and raw_cid != "":
        try:
            cid = int(raw_cid)
        except (TypeError, ValueError):
            return jsonify({"error": "invalid_conversation_id"}), 400

    client_turn_id = str(payload.get("client_turn_id") or "").strip()[:64] or None
    surface = str(payload.get("surface") or "mobile").strip().lower()
    if surface not in ("mobile", "web"):
        surface = "mobile"
    current_route = str(payload.get("current_route") or "").strip()[:120]

    actor_user = dict(g.current_user)
    owner_id = g.owner_id
    actor_uid = int(actor_user["id"])

    # 幂等重放不消耗限流配额，防止弱网重试误触 429
    is_replay = False
    if cid is not None and client_turn_id:
        with db() as conn:
            is_replay = bool(
                conn.execute(
                    """SELECT 1 FROM agent_messages m
                       JOIN agent_conversations c ON c.id = m.conversation_id
                       WHERE m.conversation_id = ? AND c.actor_user_id = ?
                         AND m.client_turn_id = ? AND m.role = 'assistant'
                       LIMIT 1""",
                    (cid, actor_uid, client_turn_id),
                ).fetchone()
            )
    if not _check_and_record_chat_rate_limit(actor_uid, is_replay=is_replay):
        resp = jsonify({"error": "rate_limited", "message": "提问太频繁啦，休息 1 分钟再继续吧"})
        resp.headers["Retry-After"] = "60"
        return resp, 429

    def _sse():
        for ev in run_agent_turn_stream(
            actor_user=actor_user,
            owner_id=owner_id,
            message=message,
            conversation_id=cid,
            client_turn_id=client_turn_id,
            surface=surface,
            current_route=current_route,
            image_data_url=image_data_url,
        ):
            ev_name = ev["event"]
            ev_data = json.dumps(ev["data"], ensure_ascii=False)
            yield f"event: {ev_name}\ndata: {ev_data}\n\n"

    headers = {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "Connection": "keep-alive",
    }
    return Response(stream_with_context(_sse()), headers=headers)


@bp.post("/api/agent/write-intents/<intent_id>/confirm")
@student_only
def confirm_intent(intent_id: str):
    body, code = confirm_write_intent(intent_id, g.current_user, g.owner_id)
    return jsonify(body), code


@bp.post("/api/agent/write-intents/<intent_id>/cancel")
@student_only
def cancel_intent(intent_id: str):
    body, code = cancel_write_intent(intent_id, g.current_user)
    return jsonify(body), code
