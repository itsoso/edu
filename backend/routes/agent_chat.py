"""「小趋势」统一学习 Agent 对话路由蓝图.

端点:
- GET    /api/agent/bootstrap
- GET    /api/agent/conversations
- GET    /api/agent/conversations/<id>/messages
- DELETE /api/agent/conversations/<id>
- POST   /api/agent/chat/stream
- POST   /api/agent/write-intents/<id>/confirm
- POST   /api/agent/write-intents/<id>/cancel
"""
from __future__ import annotations

import json
from flask import Blueprint, Response, g, jsonify, request, stream_with_context

from agent_chat import (
    build_bootstrap_payload,
    cancel_write_intent,
    confirm_write_intent,
    run_agent_turn_stream,
)
from auth import login_required, student_only
from db import db, row_to_dict, rows_to_dicts
from http_utils import json_body

bp = Blueprint("agent_chat", __name__)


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

        # 实时同步 write_intent 卡片最新状态，避免历史重进显示过期的待确认按钮
        wi_rows = conn.execute(
            "SELECT id, status, receipt_json FROM edu_write_intents WHERE conversation_id = ? AND actor_user_id = ?",
            (cid, actor_uid),
        ).fetchall()
        wi_map = {r["id"]: row_to_dict(r) for r in wi_rows}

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
                if isinstance(c, dict) and c.get("card_type") == "write_intent":
                    live = wi_map.get(c.get("intent_id"))
                    if live:
                        c["status"] = live["status"]
                        if live.get("receipt_json"):
                            try:
                                c["receipt"] = json.loads(live["receipt_json"])
                            except ValueError:
                                pass
        d["cards"] = cards if isinstance(cards, list) else []
        d["tool_trace"] = trace if isinstance(trace, list) else []
        messages.append(d)

    return jsonify({"conversation": row_to_dict(conv), "messages": messages})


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
    if not message:
        return jsonify({"error": "message_required"}), 400
    if len(message) > 2000:
        return jsonify({"error": "message_too_long"}), 400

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

    # 快照请求上下文，供流式生成器安全使用
    actor_user = dict(g.current_user)
    owner_id = g.owner_id

    def _sse():
        for ev in run_agent_turn_stream(
            actor_user=actor_user,
            owner_id=owner_id,
            message=message,
            conversation_id=cid,
            client_turn_id=client_turn_id,
            surface=surface,
            current_route=current_route,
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
