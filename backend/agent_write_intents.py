"""Tier 2 学习数据写入确认卡 (edu_write_intents) 生命周期管理.

支持操作:
- checkin_task
- mark_mistake_mastered
- create_assignment
- set_weekly_goal
- skip_or_replace_task
- add_mistake (拍照/对话中将错题收入错题本, 经学生确认后才写入 mistakes 表)
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import uuid
from typing import Any

from db import db, row_to_dict
from dev_feedback_service import now_iso_utc, redact_feedback_text

WRITE_INTENT_TTL_MINUTES = 10
VALID_MISTAKE_REASONS = ("计算错", "审题漏", "不会做", "步骤乱", "知识遗忘", "其他")


def _today_iso() -> str:
    return dt.date.today().isoformat()


def _current_week_monday_iso() -> str:
    today = dt.date.today()
    return (today - dt.timedelta(days=today.weekday())).isoformat()


def _is_iso_date(val: Any) -> bool:
    if not isinstance(val, str) or len(val) != 10:
        return False
    try:
        dt.date.fromisoformat(val)
        return True
    except ValueError:
        return False


def is_iso_past(ts: Any) -> bool:
    """将 ISO-8601 时间戳归一化为 UTC datetime 后判断是否已过期，兼容 Z 与时区偏移."""
    if not ts or not isinstance(ts, str):
        return False
    try:
        parsed = dt.datetime.fromisoformat(ts.strip().replace("Z", "+00:00"))
    except ValueError:
        return False
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed < dt.datetime.now(dt.timezone.utc)


def compute_plan_hash(action_type: str, payload: dict[str, Any]) -> str:
    canonical = json.dumps(
        {"action_type": action_type, "payload": payload},
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:32]


def draft_write_intent(
    *,
    actor_user: dict[str, Any],
    owner_id: int | None,
    conversation_id: int,
    args: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """校验参数并写入一条 pending 的 edu_write_intents 草稿，返回 (tool_result, card_or_none)."""
    if str(actor_user.get("role") or "") != "student":
        return (
            {
                "ok": False,
                "status_code": 403,
                "error": "student_only_write",
                "message": "家长账号在对话中对学习数据严格只读，无法代写打卡、错题或修改计划。",
            },
            None,
        )
    if not owner_id:
        return {"ok": False, "error": "no_bound_student"}, None

    actor_uid = int(actor_user["id"])
    action = str(args.get("action") or "").strip()
    summary = redact_feedback_text(args.get("summary"), max_len=160)
    if not summary:
        return {"ok": False, "error": "summary_required"}, None

    payload: dict[str, Any] = {}
    with db() as conn:
        if action == "checkin_task":
            try:
                tid = int(args.get("task_id"))
            except (TypeError, ValueError):
                return {"ok": False, "error": "task_id_required"}, None
            task = conn.execute(
                "SELECT id, title, subject FROM tasks WHERE id = ? AND owner_user_id = ?",
                (tid, owner_id),
            ).fetchone()
            if not task:
                return {"ok": False, "error": "task_not_found"}, None
            cdate = args.get("checkin_date") or _today_iso()
            if not _is_iso_date(cdate):
                return {"ok": False, "error": "invalid_checkin_date"}, None
            dur = args.get("duration_minutes")
            payload = {
                "task_id": tid,
                "task_title": task["title"],
                "subject": task["subject"],
                "checkin_date": cdate,
                "duration_minutes": int(dur) if isinstance(dur, (int, float)) and 1 <= dur <= 300 else None,
                "note": redact_feedback_text(args.get("note"), max_len=200) or None,
            }
        elif action == "mark_mistake_mastered":
            try:
                mid = int(args.get("mistake_id"))
            except (TypeError, ValueError):
                return {"ok": False, "error": "mistake_id_required"}, None
            m = conn.execute(
                "SELECT id, subject, knowledge_point FROM mistakes WHERE id = ? AND owner_user_id = ?",
                (mid, owner_id),
            ).fetchone()
            if not m:
                return {"ok": False, "error": "mistake_not_found"}, None
            payload = {
                "mistake_id": mid,
                "subject": m["subject"],
                "knowledge_point": m["knowledge_point"],
                "mastered": bool(args.get("mastered", True)),
            }
        elif action == "create_assignment":
            title = redact_feedback_text(args.get("title"), max_len=100)
            if not title:
                return {"ok": False, "error": "title_required"}, None
            kind = str(args.get("kind") or "custom").strip()
            if kind not in ("practice", "essay", "reading", "custom"):
                kind = "custom"
            due = args.get("due_date")
            if due and not _is_iso_date(due):
                return {"ok": False, "error": "invalid_due_date"}, None
            payload = {
                "title": title,
                "kind": kind,
                "description": redact_feedback_text(args.get("description"), max_len=300) or None,
                "due_date": due or None,
            }
        elif action == "set_weekly_goal":
            goal_text = redact_feedback_text(args.get("goal_text"), max_len=500)
            if not goal_text:
                return {"ok": False, "error": "goal_text_required"}, None
            week_start = args.get("week_start") or _current_week_monday_iso()
            if not _is_iso_date(week_start):
                return {"ok": False, "error": "invalid_week_start"}, None
            focus = str(args.get("focus_type") or "custom").strip()
            if focus not in ("redo_mistakes", "learn_new", "challenge", "custom"):
                focus = "custom"
            payload = {
                "week_start": week_start,
                "goal_text": goal_text,
                "focus_type": focus,
            }
        elif action == "skip_or_replace_task":
            try:
                tid = int(args.get("task_id"))
            except (TypeError, ValueError):
                return {"ok": False, "error": "task_id_required"}, None
            task = conn.execute(
                "SELECT id, title FROM tasks WHERE id = ? AND owner_user_id = ?",
                (tid, owner_id),
            ).fetchone()
            if not task:
                return {"ok": False, "error": "task_not_found"}, None
            ov_action = str(args.get("override_action") or "skip").strip()
            if ov_action not in ("skip", "replace"):
                return {"ok": False, "error": "invalid_override_action"}, None
            week_start = args.get("week_start") or _current_week_monday_iso()
            if not _is_iso_date(week_start):
                return {"ok": False, "error": "invalid_week_start"}, None
            custom_title = redact_feedback_text(args.get("custom_title") or args.get("title"), max_len=100)
            if ov_action == "replace" and not custom_title:
                return {"ok": False, "error": "custom_title_required"}, None
            cmin = args.get("custom_minutes")
            payload = {
                "task_id": tid,
                "original_title": task["title"],
                "week_start": week_start,
                "override_action": ov_action,
                "custom_title": custom_title if ov_action == "replace" else None,
                "custom_minutes": int(cmin) if isinstance(cmin, (int, float)) and 5 <= cmin <= 180 else None,
            }
        elif action == "add_mistake":
            subject = redact_feedback_text(args.get("subject"), max_len=20)
            q_text = redact_feedback_text(args.get("question_text"), max_len=1800)
            if not subject or not q_text:
                return {"ok": False, "error": "subject_and_question_required"}, None
            reason = redact_feedback_text(args.get("reason"), max_len=24) or "不会做"
            if reason not in VALID_MISTAKE_REASONS:
                reason = "其他"
            payload = {
                "subject": subject,
                "question_text": q_text,
                "reason": reason,
                "knowledge_point": redact_feedback_text(args.get("knowledge_point"), max_len=80) or None,
                "wrong_answer": redact_feedback_text(args.get("wrong_answer"), max_len=300) or None,
                "correct_answer": redact_feedback_text(args.get("correct_answer"), max_len=300) or None,
                "solution_steps": redact_feedback_text(args.get("solution_steps"), max_len=2000) or None,
                "exam_name": redact_feedback_text(args.get("exam_name"), max_len=80) or None,
            }
        else:
            return {"ok": False, "error": "invalid_write_action"}, None

        wi_id = f"wi_{uuid.uuid4().hex[:14]}"
        plan_hash = compute_plan_hash(action, payload)
        expires_at = (
            dt.datetime.now(dt.timezone.utc) + dt.timedelta(minutes=WRITE_INTENT_TTL_MINUTES)
        ).isoformat(timespec="seconds")

        conn.execute(
            """INSERT INTO edu_write_intents
               (id, actor_user_id, owner_user_id, conversation_id, action_type,
                payload_json, plan_hash, status, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)""",
            (
                wi_id,
                actor_uid,
                owner_id,
                conversation_id,
                action,
                json.dumps(payload, ensure_ascii=False),
                plan_hash,
                expires_at,
            ),
        )

    card = {
        "card_type": "write_intent",
        "intent_id": wi_id,
        "action_type": action,
        "summary": summary,
        "payload": payload,
        "status": "pending",
        "expires_at": expires_at,
    }
    return (
        {
            "ok": True,
            "intent_created": True,
            "persisted": False,
            "intent_id": wi_id,
            "instruction": "已生成学习操作确认卡，尚未写入业务表。请提示学生核对并点击卡片里的「确认执行」按钮，严禁声称已完成写入。",
        },
        card,
    )


def confirm_write_intent(
    intent_id: str,
    actor_user: dict[str, Any],
    owner_id: int | None,
) -> tuple[dict[str, Any], int]:
    if str(actor_user.get("role") or "") != "student":
        return {"error": "student_only"}, 403
    if not owner_id:
        return {"error": "no_bound_student"}, 400
    actor_uid = int(actor_user["id"])
    now_ts = now_iso_utc()

    with db() as conn:
        row = conn.execute(
            "SELECT * FROM edu_write_intents WHERE id = ?", (intent_id,)
        ).fetchone()
        if not row:
            return {"error": "not_found"}, 404
        rd = row_to_dict(row)
        if int(rd["actor_user_id"]) != actor_uid or int(rd["owner_user_id"]) != int(owner_id):
            return {"error": "forbidden"}, 403
        if rd["status"] == "confirmed":
            return {"error": "already_confirmed", "receipt": json.loads(rd.get("receipt_json") or "{}")}, 409
        if rd["status"] != "pending":
            return {"error": f"intent_{rd['status']}"}, 409
        if is_iso_past(rd["expires_at"]):
            conn.execute(
                "UPDATE edu_write_intents SET status = 'expired' WHERE id = ? AND status = 'pending'",
                (intent_id,),
            )
            return {"error": "intent_expired"}, 410

        try:
            payload = json.loads(rd["payload_json"])
        except ValueError:
            return {"error": "corrupted_payload"}, 500
        action = rd["action_type"]
        if compute_plan_hash(action, payload) != rd["plan_hash"]:
            return {"error": "plan_hash_mismatch"}, 409

        # 先核验目标记录仍存在，避免目标在草稿后被删除导致标记 confirmed 或抛出 500
        if action in ("checkin_task", "skip_or_replace_task"):
            tid_check = int(payload["task_id"])
            if not conn.execute(
                "SELECT id FROM tasks WHERE id = ? AND owner_user_id = ?", (tid_check, owner_id)
            ).fetchone():
                return {"error": "task_not_found"}, 404
        elif action == "mark_mistake_mastered":
            mid_check = int(payload["mistake_id"])
            if not conn.execute(
                "SELECT id FROM mistakes WHERE id = ? AND owner_user_id = ?", (mid_check, owner_id)
            ).fetchone():
                return {"error": "mistake_not_found"}, 404

        cur = conn.execute(
            "UPDATE edu_write_intents SET status = 'confirmed', confirmed_at = ? WHERE id = ? AND status = 'pending'",
            (now_ts, intent_id),
        )
        if cur.rowcount != 1:
            return {"error": "already_processed"}, 409

        receipt: dict[str, Any] = {"action_type": action, "confirmed_at": now_ts}
        if action == "checkin_task":
            tid = int(payload["task_id"])
            cdate = str(payload["checkin_date"])
            conn.execute(
                """INSERT INTO checkins (task_id, checkin_date, completed, duration_minutes, note)
                   VALUES (?, ?, 1, ?, ?)
                   ON CONFLICT(task_id, checkin_date) DO UPDATE SET
                     completed = 1, duration_minutes = excluded.duration_minutes, note = excluded.note""",
                (tid, cdate, payload.get("duration_minutes"), payload.get("note")),
            )
            receipt.update({"task_id": tid, "checkin_date": cdate, "message": "已完成打卡"})
        elif action == "mark_mistake_mastered":
            mid = int(payload["mistake_id"])
            mastered = 1 if payload.get("mastered", True) else 0
            m_cur = conn.execute(
                "UPDATE mistakes SET mastered = ?, mastered_at = ? WHERE id = ? AND owner_user_id = ?",
                (mastered, now_ts if mastered else None, mid, owner_id),
            )
            if m_cur.rowcount != 1:
                conn.rollback()
                return {"error": "mistake_not_found"}, 404
            receipt.update({"mistake_id": mid, "mastered": bool(mastered), "message": "已更新错题掌握状态"})
        elif action == "create_assignment":
            ins = conn.execute(
                """INSERT INTO assignments (student_id, assigner_user_id, kind, title, description, due_date)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (
                    owner_id,
                    actor_uid,
                    payload.get("kind") or "custom",
                    payload["title"],
                    payload.get("description"),
                    payload.get("due_date"),
                ),
            )
            receipt.update({"assignment_id": ins.lastrowid, "title": payload["title"], "message": "已加入我的待办"})
        elif action == "set_weekly_goal":
            conn.execute(
                """INSERT INTO weekly_goals (owner_user_id, week_start, goal_text, focus_type)
                   VALUES (?, ?, ?, ?)
                   ON CONFLICT(owner_user_id, week_start) DO UPDATE SET
                     goal_text = excluded.goal_text, focus_type = excluded.focus_type""",
                (owner_id, payload["week_start"], payload["goal_text"], payload.get("focus_type")),
            )
            receipt.update({"week_start": payload["week_start"], "message": "已保存本周学习目标"})
        elif action == "skip_or_replace_task":
            tid = int(payload["task_id"])
            ov = payload["override_action"]
            if ov == "skip":
                conn.execute(
                    """INSERT INTO task_overrides (owner_user_id, task_id, week_start, action)
                       VALUES (?, ?, ?, 'skip')
                       ON CONFLICT(owner_user_id, task_id, week_start) DO UPDATE SET
                         action = 'skip', custom_title = NULL, custom_description = NULL, custom_minutes = NULL""",
                    (owner_id, tid, payload["week_start"]),
                )
                receipt.update({"task_id": tid, "override_action": "skip", "message": "本周已跳过该任务"})
            else:
                conn.execute(
                    """INSERT INTO task_overrides
                       (owner_user_id, task_id, week_start, action, custom_title, custom_minutes)
                       VALUES (?, ?, ?, 'replace', ?, ?)
                       ON CONFLICT(owner_user_id, task_id, week_start) DO UPDATE SET
                         action = 'replace', custom_title = excluded.custom_title, custom_minutes = excluded.custom_minutes""",
                    (owner_id, tid, payload["week_start"], payload["custom_title"], payload.get("custom_minutes")),
                )
                receipt.update({"task_id": tid, "override_action": "replace", "message": "已替换本周任务内容"})
        elif action == "add_mistake":
            ins = conn.execute(
                """INSERT INTO mistakes
                   (owner_user_id, subject, exam_name, question_text, wrong_answer,
                    correct_answer, reason, knowledge_point, solution_steps, mastered)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)""",
                (
                    owner_id,
                    payload["subject"],
                    payload.get("exam_name"),
                    payload["question_text"],
                    payload.get("wrong_answer"),
                    payload.get("correct_answer"),
                    payload.get("reason") or "不会做",
                    payload.get("knowledge_point"),
                    payload.get("solution_steps"),
                ),
            )
            receipt.update({
                "mistake_id": ins.lastrowid,
                "subject": payload["subject"],
                "knowledge_point": payload.get("knowledge_point"),
                "message": f"已收入{payload['subject']}错题本",
            })
        else:
            return {"error": "unsupported_action"}, 400

        conn.execute(
            "UPDATE edu_write_intents SET receipt_json = ? WHERE id = ?",
            (json.dumps(receipt, ensure_ascii=False), intent_id),
        )

    return {"ok": True, "intent_id": intent_id, "status": "confirmed", "receipt": receipt}, 200


def cancel_write_intent(intent_id: str, actor_user: dict[str, Any]) -> tuple[dict[str, Any], int]:
    actor_uid = int(actor_user["id"])
    with db() as conn:
        row = conn.execute("SELECT id, actor_user_id, status FROM edu_write_intents WHERE id = ?", (intent_id,)).fetchone()
        if not row:
            return {"error": "not_found"}, 404
        if int(row["actor_user_id"]) != actor_uid:
            return {"error": "forbidden"}, 403
        if row["status"] != "pending":
            return {"error": f"intent_{row['status']}"}, 409
        conn.execute(
            "UPDATE edu_write_intents SET status = 'cancelled' WHERE id = ? AND status = 'pending'",
            (intent_id,),
        )
    return {"ok": True, "intent_id": intent_id, "status": "cancelled"}, 200
