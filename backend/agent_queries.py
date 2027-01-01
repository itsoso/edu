"""「小趋势」学习 Agent 只读查询、Bootstrap 概览与方法卡检索模块.

严格遵守隐私与角色红线:
1. 绝不读取 reflections.content、journal_media 正文/音视频分析、essays.content。
2. 绝不读取 desk_store 中的 blueprint / internal_solution / final_answer_tokens。
3. 所有学业查询强制绑定服务端注入的 owner_id; 家长查 desk_summary 仅返回 3 句话温和周报。
"""
from __future__ import annotations

import datetime as dt
import json
import re
from typing import Any

import constants
from db import db, row_to_dict, rows_to_dicts
from dev_feedback_service import (
    is_admin_user,
    is_review_demo_user,
    serialize_feedback_for_user,
)

_TOKEN_RE = re.compile(r"[a-z0-9_]+|[\u4e00-\u9fff]+")


def today_iso() -> str:
    return dt.date.today().isoformat()


def current_week_monday_iso() -> str:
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


def _extract_search_tokens(query: str, subject: str = "") -> tuple[list[str], list[str]]:
    """为方法卡/知识点静态文档检索切分精确词项与 CJK 二元组（纯文档检索打分）."""
    raw = f"{query} {subject}".lower()
    exact_terms: list[str] = []
    seen_exact: set[str] = set()
    for tok in _TOKEN_RE.findall(raw):
        if tok and tok not in seen_exact:
            seen_exact.add(tok)
            exact_terms.append(tok)

    cjk_bigrams: list[str] = []
    seen_bg: set[str] = set()
    for tok in exact_terms:
        if len(tok) >= 3 and all("\u4e00" <= ch <= "\u9fff" for ch in tok):
            for i in range(len(tok) - 1):
                bg = tok[i : i + 2]
                if bg not in seen_bg and bg not in seen_exact:
                    seen_bg.add(bg)
                    cjk_bigrams.append(bg)
    return exact_terms, cjk_bigrams


def _score_text_match(text_lower: str, exact_terms: list[str], cjk_bigrams: list[str]) -> int:
    exact_hits = sum(min(text_lower.count(t), 5) for t in exact_terms)
    score = exact_hits * 3
    if cjk_bigrams:
        distinct_bg = sum(1 for bg in cjk_bigrams if bg in text_lower)
        # 至少命中 2 个不同二元组，或在已有精确命中时追加细粒度加权，避免单字偶发噪音
        if distinct_bg >= 2 or (exact_hits > 0 and distinct_bg >= 1):
            score += distinct_bg
    return score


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
    t_iso = today_iso()
    today_dow = dt.date.today().isoweekday()
    week_start = current_week_monday_iso()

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
                [t_iso] + active_task_ids,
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

    fb_rows = conn.execute(
        """SELECT * FROM dev_feedback_items
           WHERE actor_user_id = ?
           ORDER BY id DESC LIMIT 15""",
        (actor_uid,),
    ).fetchall()
    serialized_fbs = [serialize_feedback_for_user(row_to_dict(r)) for r in fb_rows]
    open_fb_count = sum(1 for x in serialized_fbs if x["feedback_status"] == "pending")
    all_discussing = [x for x in serialized_fbs if x["stage"] == "discussing"]
    items_needing_reply = all_discussing[:3]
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
        "today": t_iso,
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
            "discussing_count": len(all_discussing),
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
# edu_query (11 维度学业只读查询)
# ---------------------------------------------------------------------------

def execute_edu_query(
    *,
    actor_user: dict[str, Any],
    owner_id: int | None,
    is_parent: bool,
    args: dict[str, Any],
) -> dict[str, Any]:
    if not owner_id:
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
            boot = build_bootstrap_payload(conn, actor_user, owner_id)
            return {"ok": True, "dimension": "overview", "data": boot["focus_summary"]}

        if dim == "exams_trend":
            rows = conn.execute(
                """SELECT id, exam_name, exam_date, stage, total, class_rank, grade_rank
                   FROM exams WHERE owner_user_id = ?
                   ORDER BY sort_order DESC, id DESC LIMIT ?""",
                (owner_id, limit),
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
            qargs: list[Any] = [owner_id]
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
                (owner_id,),
            ).fetchall()
            return {
                "ok": True,
                "dimension": "mistakes",
                "items": items,
                "subject_summary": rows_to_dicts(stats_rows),
            }

        if dim == "plan_tasks":
            t_iso = today_iso()
            today_dow = dt.date.today().isoweekday()
            week_start = current_week_monday_iso()
            rows = conn.execute(
                """SELECT t.id, t.week, t.day_of_week, t.subject, t.title, t.description, t.minutes,
                          o.action AS override_action, o.custom_title, o.custom_minutes
                   FROM tasks t
                   LEFT JOIN task_overrides o
                     ON o.task_id = t.id AND o.owner_user_id = t.owner_user_id AND o.week_start = ?
                   WHERE t.owner_user_id = ? AND t.week = 1
                   ORDER BY t.day_of_week ASC, t.id ASC""",
                (week_start, owner_id),
            ).fetchall()
            checked_rows = conn.execute(
                """SELECT c.task_id, c.checkin_date FROM checkins c
                   JOIN tasks t ON c.task_id = t.id
                   WHERE t.owner_user_id = ? AND c.checkin_date >= ? AND c.completed = 1""",
                (owner_id, week_start),
            ).fetchall()
            checked_today = {r["task_id"] for r in checked_rows if r["checkin_date"] == t_iso}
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
                (owner_id, week_start),
            ).fetchone()
            return {
                "ok": True,
                "dimension": "plan_tasks",
                "today": t_iso,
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
                (owner_id, limit),
            ).fetchall()
            return {"ok": True, "dimension": "assignments", "items": rows_to_dicts(rows)}

        if dim == "schedule":
            rows = conn.execute(
                """SELECT id, child_name, course_name, weekday, start_time, end_time,
                          location, pickup_note, specific_date
                   FROM courses WHERE owner_user_id = ?
                   ORDER BY weekday ASC, start_time ASC LIMIT ?""",
                (owner_id, limit),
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
                (owner_id, limit),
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
                (owner_id, prev_cutoff),
            ).fetchall()
            all_logs = rows_to_dicts(log_rows)
            this_week = [r for r in all_logs if str(r.get("study_date") or "") >= this_cutoff]
            prev_week = [r for r in all_logs if str(r.get("study_date") or "") < this_cutoff]
            from routes.desk import _build_parent_weekly_summary
            gentle_summary = _build_parent_weekly_summary(this_week, prev_week)
            if is_parent:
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
                (owner_id, today.isoformat()),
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
                (owner_id,),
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
                (owner_id,),
            ).fetchall()
            c_rows = conn.execute(
                """SELECT week_start, status, substr(content_md, 1, 600) AS excerpt, created_at
                   FROM coach_reviews WHERE owner_user_id = ?
                   ORDER BY week_start DESC LIMIT 3""",
                (owner_id,),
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
                "SELECT COUNT(*) FROM reflections WHERE owner_user_id = ?", (owner_id,)
            ).fetchone()[0]
            r_30 = conn.execute(
                "SELECT COUNT(*) FROM reflections WHERE owner_user_id = ? AND created_at >= ?",
                (owner_id, cutoff_30),
            ).fetchone()[0]
            e_total = conn.execute(
                "SELECT COUNT(*) FROM essays WHERE owner_user_id = ?", (owner_id,)
            ).fetchone()[0]
            e_done = conn.execute(
                "SELECT COUNT(*) FROM essays WHERE owner_user_id = ? AND status = 'analyzed'",
                (owner_id,),
            ).fetchone()[0]
            jm_total = conn.execute(
                "SELECT COUNT(*) FROM journal_media WHERE owner_user_id = ?", (owner_id,)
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


# ---------------------------------------------------------------------------
# edu_search_methods (方法卡 + 费曼知识点标题检索, 含 CJK 二元组召回)
# ---------------------------------------------------------------------------

def search_methods(*, owner_id: int | None, args: dict[str, Any]) -> dict[str, Any]:
    query = str(args.get("query") or "").strip()[:80]
    subject = str(args.get("subject") or "").strip()[:20]
    exact_terms, cjk_bigrams = _extract_search_tokens(query, subject)
    if not exact_terms:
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
                score = _score_text_match(sec.lower(), exact_terms, cjk_bigrams)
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

    if owner_id:
        with db() as conn:
            f_rows = conn.execute(
                """SELECT id, topic_inferred, topic_seed, manual_subject, manual_knowledge_point, status
                   FROM feynman_sessions WHERE owner_user_id = ?
                   ORDER BY id DESC LIMIT 30""",
                (owner_id,),
            ).fetchall()
        for r in f_rows:
            blob = " ".join(
                str(r[k] or "")
                for k in ("topic_inferred", "topic_seed", "manual_subject", "manual_knowledge_point")
            )
            score = _score_text_match(blob.lower(), exact_terms, cjk_bigrams)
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
