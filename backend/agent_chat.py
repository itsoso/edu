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

import datetime as dt
import json
import logging
import uuid
from typing import Any, Iterator

import constants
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
    is_admin_user,
    is_review_demo_user,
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


def _today_iso() -> str:
    return dt.date.today().isoformat()


def _current_week_monday_iso() -> str:
    today = dt.date.today()
    return (today - dt.timedelta(days=today.weekday())).isoformat()


def _compute_streak_days(conn, owner_id: int) -> int:
    rows = conn.execute(
        """SELECT DISTINCT c.checkin_date
           FROM checkins c JOIN tasks t ON c.task_id = t.id
           WHERE t.owner_user_id = ? AND c.completed = 1
           ORDER BY c.checkin_date DESC LIMIT 60""",
        (owner_id,),
    ).fetchall()
    dates = {r["checkin_date"] for r in rows if r["checkin_date"]}
    if not dates:
        return 0
    cursor = dt.date.today()
    if cursor.isoformat() not in dates:
        cursor = cursor - dt.timedelta(days=1)
    streak = 0
    while cursor.isoformat() in dates:
        streak += 1
        cursor = cursor - dt.timedelta(days=1)
    return streak


# ---------------------------------------------------------------------------
# Bootstrap (零 LLM 秒开首页数据 + 共创待回复提醒)
# ---------------------------------------------------------------------------

def build_bootstrap_payload(conn, user: dict[str, Any], owner_id: int | None) -> dict[str, Any]:
    actor_uid = int(user["id"])
    role = str(user.get("role") or "student")
    is_parent = role == "parent"
    is_admin = is_admin_user(user)
    is_demo = is_review_demo_user(user)
    display_name = str(user.get("display_name") or user.get("username") or "同学")
    today_iso = _today_iso()
    today_dow = dt.date.today().isoweekday()
    week_start = _current_week_monday_iso()

    unmastered_mistakes = 0
    top_mistake_subject = None
    today_done = 0
    today_total = 0
    pending_assignments = 0
    latest_exam_name = None
    latest_exam_total = None
    streak_days = 0
    weekly_goal = None

    if owner_id:
        m_row = conn.execute(
            "SELECT COUNT(*) AS cnt FROM mistakes WHERE owner_user_id = ? AND mastered = 0",
            (owner_id,),
        ).fetchone()
        unmastered_mistakes = int(m_row["cnt"]) if m_row else 0

        subj_row = conn.execute(
            """SELECT subject, COUNT(*) AS cnt FROM mistakes
               WHERE owner_user_id = ? AND mastered = 0
               GROUP BY subject ORDER BY cnt DESC LIMIT 1""",
            (owner_id,),
        ).fetchone()
        if subj_row:
            top_mistake_subject = subj_row["subject"]

        t_rows = conn.execute(
            """SELECT t.id, o.action AS override_action
               FROM tasks t
               LEFT JOIN task_overrides o
                 ON o.task_id = t.id AND o.owner_user_id = t.owner_user_id AND o.week_start = ?
               WHERE t.owner_user_id = ? AND t.week = 1 AND t.day_of_week = ?""",
            (week_start, owner_id, today_dow),
        ).fetchall()
        active_task_ids = [r["id"] for r in t_rows if r["override_action"] != "skip"]
        today_total = len(active_task_ids)
        if active_task_ids:
            placeholders = ",".join("?" for _ in active_task_ids)
            c_row = conn.execute(
                f"""SELECT COUNT(DISTINCT task_id) AS cnt FROM checkins
                    WHERE checkin_date = ? AND completed = 1 AND task_id IN ({placeholders})""",
                [today_iso] + active_task_ids,
            ).fetchone()
            today_done = int(c_row["cnt"]) if c_row else 0

        a_row = conn.execute(
            "SELECT COUNT(*) AS cnt FROM assignments WHERE student_id = ? AND status = 'pending'",
            (owner_id,),
        ).fetchone()
        pending_assignments = int(a_row["cnt"]) if a_row else 0

        e_row = conn.execute(
            """SELECT exam_name, total FROM exams
               WHERE owner_user_id = ?
               ORDER BY sort_order DESC, id DESC LIMIT 1""",
            (owner_id,),
        ).fetchone()
        if e_row:
            latest_exam_name = e_row["exam_name"]
            latest_exam_total = e_row["total"]

        g_row = conn.execute(
            "SELECT goal_text FROM weekly_goals WHERE owner_user_id = ? AND week_start = ?",
            (owner_id, week_start),
        ).fetchone()
        if g_row:
            weekly_goal = g_row["goal_text"]

        streak_days = _compute_streak_days(conn, owner_id)

    # 查询当前操作人自己的产品反馈进展 (用于红点与方案待确认横幅)
    fb_rows = conn.execute(
        """SELECT * FROM dev_feedback_items
           WHERE actor_user_id = ?
           ORDER BY id DESC LIMIT 15""",
        (actor_uid,),
    ).fetchall()
    serialized_fbs = [serialize_feedback_for_user(row_to_dict(r)) for r in fb_rows]
    open_fb_count = sum(1 for x in serialized_fbs if x["feedback_status"] == "pending")
    items_needing_reply = [x for x in serialized_fbs if x["stage"] == "discussing"][:3]
    recent_cutoff = (dt.date.today() - dt.timedelta(days=7)).isoformat()
    recent_shipped_count = sum(
        1 for x in serialized_fbs if x["stage"] == "shipped" and str(x.get("updated_at") or "") >= recent_cutoff
    )

    if is_parent:
        greeting = f"你好，{display_name}。我可以帮你温和地了解孩子的近期学业趋势，也可以直接记录你发现的界面或功能改进建议。"
        chips = [
            {"label": "最近成绩走势", "prompt": "帮我看看孩子最近几次考试的成绩趋势和进步点"},
            {"label": "本周伴学温和摘要", "prompt": "看看本周「下一笔」伴学的温和周报摘要"},
            {"label": "高频薄弱知识点", "prompt": "孩子目前未掌握的错题主要集中在哪些学科和知识点？"},
            {"label": "反馈界面/功能建议", "prompt": "我想反馈一个界面问题或功能改进想法"},
        ]
    else:
        greeting = f"你好，{display_name}！查成绩走势、拍一道题找思路、挑错题重练，或者随手提界面 Bug 与功能想法，直接跟我说就行。"
        chips = []
        if top_mistake_subject and unmastered_mistakes > 0:
            chips.append({
                "label": f"梳理{top_mistake_subject}错题",
                "prompt": f"帮我梳理一下我最近未掌握的{top_mistake_subject}错题主要丢分在哪，并给我推荐下一步练习",
            })
        else:
            chips.append({
                "label": "分析近期考试走势",
                "prompt": "帮我总结一下我最近几次考试的成绩走势和提分突破口",
            })
        chips.append({
            "label": "看看今天学习计划",
            "prompt": "今天我的学习计划和待办还有哪些没完成？帮我排个先后顺序",
        })
        chips.append({
            "label": "查学习方法卡",
            "prompt": "我在大题审题和考前复习上容易丢分，方法卡里有什么实用建议？",
        })
        chips.append({
            "label": "反馈界面问题/提想法",
            "prompt": "我想给小趋势反馈一个界面问题或功能改进想法",
        })

    return {
        "greeting": greeting,
        "today": today_iso,
        "focus_summary": {
            "unmastered_mistakes": unmastered_mistakes,
            "top_mistake_subject": top_mistake_subject,
            "today_tasks_done": today_done,
            "today_tasks_total": today_total,
            "pending_assignments": pending_assignments,
            "latest_exam_name": latest_exam_name,
            "latest_exam_total": latest_exam_total,
            "streak_days": streak_days,
            "weekly_goal": weekly_goal,
            "my_open_feedback_count": open_fb_count,
        },
        "feedback_attention": {
            "discussing_count": len(items_needing_reply),
            "recent_shipped_count": recent_shipped_count,
            "items_needing_reply": items_needing_reply,
        },
        "starter_chips": chips[:4],
        "capabilities": {
            "is_parent": is_parent,
            "is_admin": is_admin,
            "is_review_demo": is_demo,
            "allow_write_intents": not is_parent,
            "allow_image_upload": not is_parent,
            "allow_antigravity_remote": is_admin,
        },
    }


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
            return self._edu_query(args)
        if name == "edu_search_methods":
            return self._edu_search_methods(args)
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

    # -------- 1. edu_query --------
    def _edu_query(self, args: dict[str, Any]) -> dict[str, Any]:
        if not self.owner_id:
            return {"ok": False, "error": "no_bound_student"}
        dim = str(args.get("dimension") or "").strip()
        subject = (str(args.get("subject") or "").strip()[:20]) or None
        keyword = (str(args.get("keyword") or "").strip()[:60]) or None
        try:
            limit = max(1, min(int(args.get("limit") or 10), 30))
        except (TypeError, ValueError):
            limit = 10
        days_arg = args.get("days")
        days: int | None = None
        if days_arg is not None:
            try:
                days = max(1, min(int(days_arg), 365))
            except (TypeError, ValueError):
                days = None

        with db() as conn:
            if dim == "overview":
                boot = build_bootstrap_payload(conn, self.actor_user, self.owner_id)
                return {"ok": True, "dimension": "overview", "data": boot["focus_summary"]}

            if dim == "exams_trend":
                rows = conn.execute(
                    """SELECT id, exam_name, exam_date, stage, total, class_rank, grade_rank
                       FROM exams WHERE owner_user_id = ?
                       ORDER BY sort_order DESC, id DESC LIMIT ?""",
                    (self.owner_id, limit),
                ).fetchall()
                exams = rows_to_dicts(rows)
                for ex in exams:
                    sc_clauses = ["exam_id = ?"]
                    sc_args: list[Any] = [ex["id"]]
                    if subject:
                        sc_clauses.append("subject = ?")
                        sc_args.append(subject)
                    sc_rows = conn.execute(
                        f"SELECT subject, score, full_mark, subject_rank FROM scores WHERE {' AND '.join(sc_clauses)}",
                        sc_args,
                    ).fetchall()
                    ex["scores"] = rows_to_dicts(sc_rows)
                return {"ok": True, "dimension": "exams_trend", "count": len(exams), "exams": exams}

            if dim == "mistakes":
                clauses = ["owner_user_id = ?"]
                qargs: list[Any] = [self.owner_id]
                if subject:
                    clauses.append("subject = ?")
                    qargs.append(subject)
                if "mastered" in args and args["mastered"] is not None:
                    clauses.append("mastered = ?")
                    qargs.append(1 if bool(args["mastered"]) else 0)
                if days:
                    cutoff = (dt.date.today() - dt.timedelta(days=days)).isoformat()
                    clauses.append("created_at >= ?")
                    qargs.append(cutoff)
                if keyword:
                    like = f"%{keyword}%"
                    clauses.append("(question_text LIKE ? OR knowledge_point LIKE ? OR reason LIKE ?)")
                    qargs.extend([like, like, like])
                rows = conn.execute(
                    f"""SELECT id, subject, exam_name, question_text, wrong_answer, correct_answer,
                               reason, knowledge_point, mastered, created_at
                        FROM mistakes WHERE {' AND '.join(clauses)}
                        ORDER BY mastered ASC, id DESC LIMIT ?""",
                    qargs + [limit],
                ).fetchall()
                items = []
                for r in rows:
                    d = row_to_dict(r)
                    d["question_text"] = (d.get("question_text") or "")[:400]
                    d["mastered"] = bool(d.get("mastered"))
                    items.append(d)
                stats_rows = conn.execute(
                    """SELECT subject, COUNT(*) AS total,
                              SUM(CASE WHEN mastered = 0 THEN 1 ELSE 0 END) AS unmastered
                       FROM mistakes WHERE owner_user_id = ?
                       GROUP BY subject ORDER BY unmastered DESC""",
                    (self.owner_id,),
                ).fetchall()
                return {
                    "ok": True,
                    "dimension": "mistakes",
                    "items": items,
                    "subject_summary": rows_to_dicts(stats_rows),
                }

            if dim == "plan_tasks":
                today_iso = _today_iso()
                today_dow = dt.date.today().isoweekday()
                week_start = _current_week_monday_iso()
                rows = conn.execute(
                    """SELECT t.id, t.week, t.day_of_week, t.subject, t.title, t.description, t.minutes,
                              o.action AS override_action, o.custom_title, o.custom_minutes
                       FROM tasks t
                       LEFT JOIN task_overrides o
                         ON o.task_id = t.id AND o.owner_user_id = t.owner_user_id AND o.week_start = ?
                       WHERE t.owner_user_id = ? AND t.week = 1
                       ORDER BY t.day_of_week ASC, t.id ASC""",
                    (week_start, self.owner_id),
                ).fetchall()
                checked_rows = conn.execute(
                    """SELECT c.task_id, c.checkin_date FROM checkins c
                       JOIN tasks t ON c.task_id = t.id
                       WHERE t.owner_user_id = ? AND c.checkin_date >= ? AND c.completed = 1""",
                    (self.owner_id, week_start),
                ).fetchall()
                checked_today = {r["task_id"] for r in checked_rows if r["checkin_date"] == today_iso}
                checked_week = {r["task_id"] for r in checked_rows}
                tasks_out = []
                for r in rows:
                    d = row_to_dict(r)
                    eff_title = d["custom_title"] if d["override_action"] == "replace" and d["custom_title"] else d["title"]
                    eff_min = d["custom_minutes"] if d["override_action"] == "replace" and d["custom_minutes"] else d["minutes"]
                    tasks_out.append({
                        "task_id": d["id"],
                        "day_of_week": d["day_of_week"],
                        "is_today": d["day_of_week"] == today_dow,
                        "subject": d["subject"],
                        "title": eff_title,
                        "minutes": eff_min,
                        "override_action": d["override_action"],
                        "checked_in_today": d["id"] in checked_today,
                        "checked_in_this_week": d["id"] in checked_week,
                    })
                goal_row = conn.execute(
                    "SELECT goal_text, focus_type FROM weekly_goals WHERE owner_user_id = ? AND week_start = ?",
                    (self.owner_id, week_start),
                ).fetchone()
                return {
                    "ok": True,
                    "dimension": "plan_tasks",
                    "today": today_iso,
                    "today_weekday": today_dow,
                    "week_start": week_start,
                    "weekly_goal": row_to_dict(goal_row),
                    "tasks": tasks_out[:30],
                }

            if dim == "assignments":
                rows = conn.execute(
                    """SELECT id, kind, title, description, due_date, status, created_at
                       FROM assignments
                       WHERE student_id = ?
                       ORDER BY CASE WHEN status='pending' THEN 0 ELSE 1 END,
                                COALESCE(due_date, '9999'), id DESC
                       LIMIT ?""",
                    (self.owner_id, limit),
                ).fetchall()
                return {"ok": True, "dimension": "assignments", "items": rows_to_dicts(rows)}

            if dim == "schedule":
                rows = conn.execute(
                    """SELECT id, child_name, course_name, weekday, start_time, end_time,
                              location, pickup_note, specific_date
                       FROM courses WHERE owner_user_id = ?
                       ORDER BY weekday ASC, start_time ASC LIMIT ?""",
                    (self.owner_id, limit),
                ).fetchall()
                return {"ok": True, "dimension": "schedule", "courses": rows_to_dicts(rows)}

            if dim == "practice_sets":
                rows = conn.execute(
                    """SELECT ps.id, ps.title, ps.subject, ps.knowledge_point, ps.status, ps.created_at,
                              COUNT(pi.id) AS total_items,
                              SUM(CASE WHEN pi.is_correct = 1 THEN 1 ELSE 0 END) AS correct_items,
                              SUM(CASE WHEN pi.is_correct IS NOT NULL THEN 1 ELSE 0 END) AS graded_items
                       FROM practice_sets ps
                       LEFT JOIN practice_items pi ON pi.set_id = ps.id
                       WHERE ps.owner_user_id = ?
                       GROUP BY ps.id
                       ORDER BY ps.id DESC LIMIT ?""",
                    (self.owner_id, limit),
                ).fetchall()
                return {"ok": True, "dimension": "practice_sets", "sets": rows_to_dicts(rows)}

            if dim == "desk_summary":
                today = dt.date.today()
                this_cutoff = (today - dt.timedelta(days=6)).isoformat()
                prev_cutoff = (today - dt.timedelta(days=13)).isoformat()
                log_rows = conn.execute(
                    """SELECT study_date, subject, duration_sec, hints_count, parked,
                              stuck_reason, transfer_status, created_at,
                              problem_label, topic_tag, knowledge_node_id
                       FROM desk_problem_logs
                       WHERE owner_user_id = ? AND study_date >= ?
                       ORDER BY id DESC LIMIT 100""",
                    (self.owner_id, prev_cutoff),
                ).fetchall()
                all_logs = rows_to_dicts(log_rows)
                this_week = [r for r in all_logs if str(r.get("study_date") or "") >= this_cutoff]
                prev_week = [r for r in all_logs if str(r.get("study_date") or "") < this_cutoff]
                from routes.desk import _build_parent_weekly_summary
                gentle_summary = _build_parent_weekly_summary(this_week, prev_week)
                if self.is_parent:
                    return {
                        "ok": True,
                        "dimension": "desk_summary",
                        "audience": "parent",
                        "weekly_summary": gentle_summary,
                    }
                due_rows = conn.execute(
                    """SELECT node_id, rep_strength, next_review_date
                       FROM desk_fire_mastery
                       WHERE owner_user_id = ? AND next_review_date <= ?
                       ORDER BY next_review_date ASC LIMIT 6""",
                    (self.owner_id, today.isoformat()),
                ).fetchall()
                return {
                    "ok": True,
                    "dimension": "desk_summary",
                    "audience": "student",
                    "weekly_summary": gentle_summary,
                    "recent_logs": this_week[:8],
                    "due_review_nodes": rows_to_dicts(due_rows),
                }

            if dim == "profile":
                row = conn.execute(
                    """SELECT version, source_summary, computed_from, profile_json, created_at
                       FROM student_profile
                       WHERE owner_user_id = ?
                       ORDER BY version DESC LIMIT 1""",
                    (self.owner_id,),
                ).fetchone()
                if not row:
                    return {"ok": True, "dimension": "profile", "exists": False}
                try:
                    pdata = json.loads(row["profile_json"] or "{}")
                except ValueError:
                    pdata = {}
                safe_profile = {
                    "version": row["version"],
                    "source_summary": row["source_summary"],
                    "computed_from": row["computed_from"],
                    "error_patterns": pdata.get("error_patterns", [])[:6] if isinstance(pdata, dict) else [],
                    "strengths": pdata.get("strengths", [])[:6] if isinstance(pdata, dict) else [],
                    "created_at": row["created_at"],
                }
                return {"ok": True, "dimension": "profile", "exists": True, "profile": safe_profile}

            if dim == "reports":
                m_rows = conn.execute(
                    """SELECT month, status, substr(content_md, 1, 600) AS excerpt, created_at
                       FROM monthly_reports WHERE owner_user_id = ?
                       ORDER BY month DESC LIMIT 3""",
                    (self.owner_id,),
                ).fetchall()
                c_rows = conn.execute(
                    """SELECT week_start, status, substr(content_md, 1, 600) AS excerpt, created_at
                       FROM coach_reviews WHERE owner_user_id = ?
                       ORDER BY week_start DESC LIMIT 3""",
                    (self.owner_id,),
                ).fetchall()
                return {
                    "ok": True,
                    "dimension": "reports",
                    "monthly_reports": rows_to_dicts(m_rows),
                    "weekly_coach_reviews": rows_to_dicts(c_rows),
                }

            if dim == "journal_meta":
                cutoff_30 = (dt.date.today() - dt.timedelta(days=30)).isoformat()
                r_total = conn.execute(
                    "SELECT COUNT(*) FROM reflections WHERE owner_user_id = ?", (self.owner_id,)
                ).fetchone()[0]
                r_30 = conn.execute(
                    "SELECT COUNT(*) FROM reflections WHERE owner_user_id = ? AND created_at >= ?",
                    (self.owner_id, cutoff_30),
                ).fetchone()[0]
                e_total = conn.execute(
                    "SELECT COUNT(*) FROM essays WHERE owner_user_id = ?", (self.owner_id,)
                ).fetchone()[0]
                e_done = conn.execute(
                    "SELECT COUNT(*) FROM essays WHERE owner_user_id = ? AND status = 'analyzed'",
                    (self.owner_id,),
                ).fetchone()[0]
                jm_total = conn.execute(
                    "SELECT COUNT(*) FROM journal_media WHERE owner_user_id = ?", (self.owner_id,)
                ).fetchone()[0]
                return {
                    "ok": True,
                    "dimension": "journal_meta",
                    "privacy_notice": "仅提供数量统计，日记/反思/作文正文受隐私保护不读取。",
                    "reflections_total": int(r_total),
                    "reflections_30d": int(r_30),
                    "essays_total": int(e_total),
                    "essays_analyzed": int(e_done),
                    "journal_media_total": int(jm_total),
                }

        return {"ok": False, "error": f"unsupported_dimension:{dim}"}

    # -------- 2. edu_search_methods --------
    def _edu_search_methods(self, args: dict[str, Any]) -> dict[str, Any]:
        query = str(args.get("query") or "").strip()[:80]
        subject = str(args.get("subject") or "").strip()[:20]
        terms = [t.lower() for t in query.split() if t.strip()]
        if subject and subject.lower() not in terms:
            terms.append(subject.lower())
        if not terms:
            return {"ok": False, "error": "empty_query"}

        hits: list[tuple[int, dict[str, Any]]] = []
        if constants.CONTENT_DIR.exists():
            for md_path in sorted(constants.CONTENT_DIR.glob("*.md")):
                try:
                    text = md_path.read_text(encoding="utf-8")
                except OSError:
                    continue
                sections = [s.strip() for s in text.split("\n## ") if s.strip()]
                for sec in sections:
                    low = sec.lower()
                    score = sum(low.count(t) for t in terms)
                    if score > 0:
                        first_line = sec.splitlines()[0].lstrip("#").strip()[:60]
                        hits.append((
                            score,
                            {
                                "source": "method_doc",
                                "doc_name": md_path.stem,
                                "title": first_line or md_path.stem,
                                "excerpt": sec[:480],
                                "route": "/methods",
                            },
                        ))
        if self.owner_id:
            with db() as conn:
                f_rows = conn.execute(
                    """SELECT id, topic_inferred, topic_seed, manual_subject, manual_knowledge_point, status
                       FROM feynman_sessions WHERE owner_user_id = ?
                       ORDER BY id DESC LIMIT 30""",
                    (self.owner_id,),
                ).fetchall()
            for r in f_rows:
                blob = " ".join(
                    str(r[k] or "")
                    for k in ("topic_inferred", "topic_seed", "manual_subject", "manual_knowledge_point")
                )
                low = blob.lower()
                score = sum(1 for t in terms if t in low)
                if score > 0:
                    hits.append((
                        score,
                        {
                            "source": "feynman_topic",
                            "session_id": r["id"],
                            "title": r["topic_inferred"] or r["manual_knowledge_point"] or r["topic_seed"] or "费曼讲题",
                            "subject": r["manual_subject"],
                            "status": r["status"],
                            "route": "/practice",
                        },
                    ))

        hits.sort(key=lambda x: x[0], reverse=True)
        top = [h[1] for h in hits[:4]]
        return {"ok": True, "query": query, "matches": top, "count": len(top)}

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
        is_parent=str(actor_user.get("role") or "") == "parent",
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
