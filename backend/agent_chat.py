"""「小趋势」统一学习 Agent 核心引擎 (Single Brain · 6 工具 · 严格隐私/角色/确认卡门控).

架构不变量:
1. 零正则/关键词意图路由: 一切工具选择与回复组织均由主模型结合对话上下文与 6 个工具 Schema 自主决策。
2. 隐私物理隔离: 绝不读取 reflections.content、journal_media 正文/音视频分析、essays.content。
3. 防泄题边界: 绝不读取 desk_store 中的 blueprint / internal_solution / final_answer_tokens。
4. 角色与租户隔离: 所有学业读写强制使用服务端注入的 owner_id; 家长角色对学习数据严格只读,
   desk_summary 仅返回 3 句话温和周报, 严禁写入学习业务表。
5. 写入与反馈门控:
   - edu_record_intent 仅冻结 edu_write_intents 草稿 (10 分钟 TTL), 须用户点卡调 confirm 才落业务表。
   - draft_dev_feedback 仅构造脱敏确认卡, 绝不落库, 须用户点卡调 POST /api/dev-feedback。
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import logging
import uuid
from typing import Any, Iterator

import constants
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
WRITE_INTENT_TTL_MINUTES = 10

# ---------------------------------------------------------------------------
# 6 个正交 OpenAI Function Calling 工具 Schema
# ---------------------------------------------------------------------------

EDU_AGENT_TOOLS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "edu_query",
            "description": (
                "只读查询当前学生(或家长所绑定学生)的学习数据。可在同一轮并行多次调用以获取不同维度。"
                "严禁用于查询日记/反思/作文原文(系统已物理屏蔽，journal_meta 仅返回无正文计数)。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "dimension": {
                        "type": "string",
                        "enum": [
                            "overview",
                            "exams_trend",
                            "mistakes",
                            "plan_tasks",
                            "assignments",
                            "schedule",
                            "practice_sets",
                            "desk_summary",
                            "profile",
                            "reports",
                            "journal_meta",
                        ],
                        "description": (
                            "查询维度: overview=今日总览; exams_trend=考试成绩与单科趋势; "
                            "mistakes=错题本列表; plan_tasks=本周/今日计划与打卡状态; "
                            "assignments=待办与布置任务; schedule=课程表; practice_sets=巩固训练记录; "
                            "desk_summary=下一笔伴学摘要(家长仅见3句温和周报); profile=学习画像摘要; "
                            "reports=月报与周复盘摘要; journal_meta=日记与作文计数元数据(无正文)。"
                        ),
                    },
                    "subject": {
                        "type": "string",
                        "description": "可选学科过滤，如 数学 / 科学 / 英语 / 语文 / 社会",
                    },
                    "days": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 365,
                        "description": "可选时间窗口天数",
                    },
                    "mastered": {
                        "type": "boolean",
                        "description": "仅 dimension=mistakes 时有效：false=未掌握错题，true=已掌握错题",
                    },
                    "keyword": {
                        "type": "string",
                        "description": "可选关键词过滤（知识点/题干/标题）",
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 30,
                        "description": "返回条数上限，默认 10",
                    },
                },
                "required": ["dimension"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "edu_search_methods",
            "description": (
                "检索「小趋势」内置学习方法速查卡、习惯清单、学科策略文档以及本人费曼讲题知识点标题。"
                "用于回答“这个方法怎么学/方法卡怎么说/某学科复习策略”。不替代个人成绩或错题数据查询。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "要检索的知识点、学习方法或学科关键词",
                    },
                    "subject": {
                        "type": "string",
                        "description": "可选学科限定，如 数学 / 英语 / 科学 / 语文 / 社会",
                    },
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "edu_study_coach",
            "description": (
                "输出一张可一键点击的学习行动卡片，引导用户跳转相应功能页或发起巩固训练/费曼讲题/导出周末重做卷。"
                "不直接执行耗时后台生成任务，而是给出清晰卡片让用户点击确认触发。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": [
                            "generate_practice",
                            "start_feynman",
                            "open_desk",
                            "export_weekend_sheet",
                            "navigate",
                        ],
                        "description": (
                            "generate_practice=去针对某道错题生成类题训练(需提供真实 mistake_id); "
                            "start_feynman=发起费曼讲题检验理解; open_desk=打开下一笔桌面伴学; "
                            "export_weekend_sheet=导出周末纯净错题重做卷 PDF; navigate=跳转到站内页面。"
                        ),
                    },
                    "title": {
                        "type": "string",
                        "description": "行动卡标题，简短清晰（≤28字）",
                    },
                    "summary": {
                        "type": "string",
                        "description": "为什么推荐这一步的一句话说明（≤80字）",
                    },
                    "subject": {"type": "string"},
                    "mistake_id": {"type": "integer"},
                    "knowledge_point": {"type": "string"},
                    "route": {
                        "type": "string",
                        "description": "目标路由（如 /mistakes, /trends, /practice, /desk, /methods, /plan, /essays）",
                    },
                },
                "required": ["action", "title", "summary"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "edu_record_intent",
            "description": (
                "为学生起草一张学习数据写入确认卡（仅学生本人可用，家长调用会被拒绝）。"
                "本工具不会立即修改业务表，而是生成确认卡等待学生点击「确认执行」。"
                "凡涉及 task_id 或 mistake_id 时，必须使用本轮 edu_query 返回的真实 ID，严禁编造。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": [
                            "checkin_task",
                            "mark_mistake_mastered",
                            "create_assignment",
                            "set_weekly_goal",
                            "skip_or_replace_task",
                        ],
                    },
                    "summary": {
                        "type": "string",
                        "description": "展示在确认卡上的操作说明（如：将今晚数学打卡标记为完成）",
                    },
                    "task_id": {"type": "integer"},
                    "checkin_date": {"type": "string", "description": "YYYY-MM-DD，默认今天"},
                    "duration_minutes": {"type": "integer", "minimum": 1, "maximum": 300},
                    "note": {"type": "string"},
                    "mistake_id": {"type": "integer"},
                    "mastered": {"type": "boolean"},
                    "title": {"type": "string", "description": "新建待办标题或替换任务标题"},
                    "description": {"type": "string"},
                    "kind": {
                        "type": "string",
                        "enum": ["practice", "essay", "reading", "custom"],
                    },
                    "due_date": {"type": "string", "description": "YYYY-MM-DD"},
                    "goal_text": {"type": "string", "description": "本周目标内容"},
                    "week_start": {"type": "string", "description": "YYYY-MM-DD (周一)，默认本周一"},
                    "focus_type": {
                        "type": "string",
                        "enum": ["redo_mistakes", "learn_new", "challenge", "custom"],
                    },
                    "override_action": {
                        "type": "string",
                        "enum": ["skip", "replace"],
                    },
                    "custom_title": {"type": "string"},
                    "custom_minutes": {"type": "integer", "minimum": 5, "maximum": 180},
                },
                "required": ["action", "summary"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "draft_dev_feedback",
            "description": (
                "当用户反馈「小趋势」App/网页的界面 Bug、排版错位、交互体验问题、新功能改进想法，"
                "或管理员希望向研发队列派发需求时调用。本工具严格仅起草脱敏确认卡，绝不直接写入反馈队列；"
                "必须由用户在卡片上核对/补充并点击「确认提交」按钮后才正式提交。"
                "用户仅咨询学科知识或学习方法时不要调用。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "category": {
                        "type": "string",
                        "enum": ["bug", "ui", "ux", "idea"],
                        "description": "bug=功能故障/报错; ui=界面错位/裁切/样式问题; ux=流程不便/体验优化; idea=新功能想法",
                    },
                    "description": {
                        "type": "string",
                        "description": "精炼清晰的问题描述或功能建议（严禁夹带账号密码、Token、手机号或日记原文）",
                    },
                    "route": {
                        "type": "string",
                        "description": "问题所在页面路径（如 /mistakes, /trends, /desk, /agent, /today）",
                    },
                    "repro_steps": {"type": "string", "description": "可选：复现步骤"},
                    "expected_behavior": {"type": "string", "description": "可选：期望表现"},
                    "actual_behavior": {"type": "string", "description": "可选：实际表现"},
                    "target_mode": {
                        "type": "string",
                        "enum": ["issue", "idea", "antigravity"],
                        "description": "提交目标类型（antigravity 远程研发指令仅管理员可用，普通用户自动降级为 issue）",
                    },
                    "antigravity_remote": {
                        "type": "object",
                        "description": "仅管理员在 target_mode=antigravity 时可选填",
                        "properties": {
                            "slash_command": {"type": "string"},
                            "model": {"type": "string"},
                            "workspace_mode": {
                                "type": "string",
                                "enum": ["worktree", "main", "sandbox"],
                            },
                            "auto_dispatch": {"type": "boolean"},
                        },
                    },
                },
                "required": ["category", "description"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "query_my_dev_feedback",
            "description": (
                "查询当前登录用户本人提交的产品 Bug 反馈与功能建议的处理进度（已排队/方案讨论中/研发处理中/已上线），"
                "并返回可直接在对话内查看进度和参与方案共创的卡片。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "status": {
                        "type": "string",
                        "enum": ["all", "pending", "acked"],
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 10,
                    },
                },
            },
        },
    },
]

TOOL_STAGE_LABELS = {
    "edu_query": "正在查阅学习记录…",
    "edu_search_methods": "正在检索学习方法卡…",
    "edu_study_coach": "正在整理下一步学习行动卡…",
    "edu_record_intent": "正在生成学习操作确认卡…",
    "draft_dev_feedback": "正在起草产品反馈确认卡…",
    "query_my_dev_feedback": "正在查询你的产品反馈进度…",
}

DIMENSION_STAGE_LABELS = {
    "overview": "正在查看今日学习总览…",
    "exams_trend": "正在分析近期考试成绩走势…",
    "mistakes": "正在查阅错题本…",
    "plan_tasks": "正在查看本周学习计划与打卡…",
    "assignments": "正在查看待办任务…",
    "schedule": "正在查阅课程表…",
    "practice_sets": "正在查看巩固训练记录…",
    "desk_summary": "正在查看「下一笔」伴学摘要…",
    "profile": "正在读取学习画像摘要…",
    "reports": "正在查阅复盘报告摘要…",
    "journal_meta": "正在读取记录统计…",
}


# ---------------------------------------------------------------------------
# 工具辅助
# ---------------------------------------------------------------------------

def _today_iso() -> str:
    return dt.date.today().isoformat()


def _current_week_monday_iso() -> str:
    today = dt.date.today()
    monday = today - dt.timedelta(days=today.weekday())
    return monday.isoformat()


def _is_iso_date(val: Any) -> bool:
    if not isinstance(val, str) or len(val) != 10:
        return False
    try:
        dt.date.fromisoformat(val)
        return True
    except ValueError:
        return False


def _compute_plan_hash(action_type: str, payload: dict[str, Any]) -> str:
    canonical = json.dumps(
        {"action_type": action_type, "payload": payload},
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:32]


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
# Bootstrap (零 LLM 秒开首页数据)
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

        # 今日计划任务（按周模板 day_of_week 统计）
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

    fb_row = conn.execute(
        """SELECT COUNT(*) AS cnt FROM dev_feedback_items
           WHERE actor_user_id = ? AND feedback_status = 'pending'""",
        (actor_uid,),
    ).fetchone()
    open_fb_count = int(fb_row["cnt"]) if fb_row else 0

    if is_parent:
        greeting = f"你好，{display_name}。我可以帮你温和地了解孩子的近期学业趋势，也可以直接记录你发现的界面或功能改进建议。"
        chips = [
            {"label": "最近成绩走势", "prompt": "帮我看看孩子最近几次考试的成绩趋势和进步点"},
            {"label": "本周伴学温和摘要", "prompt": "看看本周「下一笔」伴学的温和周报摘要"},
            {"label": "高频薄弱知识点", "prompt": "孩子目前未掌握的错题主要集中在哪些学科和知识点？"},
            {"label": "反馈界面/功能建议", "prompt": "我想反馈一个界面问题或功能改进想法"},
        ]
    else:
        greeting = f"你好，{display_name}！查成绩走势、挑错题重练、问学习方法，或者随手提界面 Bug 与功能想法，直接跟我说就行。"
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
        "starter_chips": chips[:4],
        "capabilities": {
            "is_parent": is_parent,
            "is_admin": is_admin,
            "is_review_demo": is_demo,
            "allow_write_intents": not is_parent,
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
            return self._edu_record_intent(args)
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
                # 附带按科与错因统计，方便总结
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
                # 严禁触碰 desk_store 内存蓝图/答案；家长严格只返 3 句温和周报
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
                # 只暴露结构化画像摘要，剔除任何潜在自由文本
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
                # 严格物理屏蔽正文：仅返回无正文计数元数据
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
                # 按二级标题或双换行分块检索静态学习方法文档
                sections = [s.strip() for s in text.split("\n## ") if s.strip()]
                for sec_idx, sec in enumerate(sections):
                    low = sec.lower()
                    score = sum(low.count(t) for t in terms)
                    if score > 0:
                        first_line = sec.splitlines()[0].lstrip("#").strip()[:60]
                        excerpt = sec[:480]
                        hits.append((
                            score,
                            {
                                "source": "method_doc",
                                "doc_name": md_path.stem,
                                "title": first_line or md_path.stem,
                                "excerpt": excerpt,
                                "route": "/methods",
                            },
                        ))
        # 同时检索学生自己的费曼讲题知识点标题（不含隐私正文）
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

    # -------- 4. edu_record_intent --------
    def _edu_record_intent(self, args: dict[str, Any]) -> dict[str, Any]:
        if self.is_parent:
            return {
                "ok": False,
                "status_code": 403,
                "error": "student_only_write",
                "message": "家长账号在对话中对学习数据严格只读，无法代写打卡或修改计划。",
            }
        if not self.owner_id:
            return {"ok": False, "error": "no_bound_student"}

        action = str(args.get("action") or "").strip()
        summary = redact_feedback_text(args.get("summary"), max_len=160)
        if not summary:
            return {"ok": False, "error": "summary_required"}

        payload: dict[str, Any] = {}
        with db() as conn:
            if action == "checkin_task":
                try:
                    tid = int(args.get("task_id"))
                except (TypeError, ValueError):
                    return {"ok": False, "error": "task_id_required"}
                task = conn.execute(
                    "SELECT id, title, subject FROM tasks WHERE id = ? AND owner_user_id = ?",
                    (tid, self.owner_id),
                ).fetchone()
                if not task:
                    return {"ok": False, "error": "task_not_found"}
                cdate = args.get("checkin_date") or _today_iso()
                if not _is_iso_date(cdate):
                    return {"ok": False, "error": "invalid_checkin_date"}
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
                    return {"ok": False, "error": "mistake_id_required"}
                m = conn.execute(
                    "SELECT id, subject, knowledge_point FROM mistakes WHERE id = ? AND owner_user_id = ?",
                    (mid, self.owner_id),
                ).fetchone()
                if not m:
                    return {"ok": False, "error": "mistake_not_found"}
                payload = {
                    "mistake_id": mid,
                    "subject": m["subject"],
                    "knowledge_point": m["knowledge_point"],
                    "mastered": bool(args.get("mastered", True)),
                }
            elif action == "create_assignment":
                title = redact_feedback_text(args.get("title"), max_len=100)
                if not title:
                    return {"ok": False, "error": "title_required"}
                kind = str(args.get("kind") or "custom").strip()
                if kind not in ("practice", "essay", "reading", "custom"):
                    kind = "custom"
                due = args.get("due_date")
                if due and not _is_iso_date(due):
                    return {"ok": False, "error": "invalid_due_date"}
                payload = {
                    "title": title,
                    "kind": kind,
                    "description": redact_feedback_text(args.get("description"), max_len=300) or None,
                    "due_date": due or None,
                }
            elif action == "set_weekly_goal":
                goal_text = redact_feedback_text(args.get("goal_text"), max_len=500)
                if not goal_text:
                    return {"ok": False, "error": "goal_text_required"}
                week_start = args.get("week_start") or _current_week_monday_iso()
                if not _is_iso_date(week_start):
                    return {"ok": False, "error": "invalid_week_start"}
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
                    return {"ok": False, "error": "task_id_required"}
                task = conn.execute(
                    "SELECT id, title FROM tasks WHERE id = ? AND owner_user_id = ?",
                    (tid, self.owner_id),
                ).fetchone()
                if not task:
                    return {"ok": False, "error": "task_not_found"}
                ov_action = str(args.get("override_action") or "skip").strip()
                if ov_action not in ("skip", "replace"):
                    return {"ok": False, "error": "invalid_override_action"}
                week_start = args.get("week_start") or _current_week_monday_iso()
                if not _is_iso_date(week_start):
                    return {"ok": False, "error": "invalid_week_start"}
                custom_title = redact_feedback_text(args.get("custom_title") or args.get("title"), max_len=100)
                if ov_action == "replace" and not custom_title:
                    return {"ok": False, "error": "custom_title_required"}
                cmin = args.get("custom_minutes")
                payload = {
                    "task_id": tid,
                    "original_title": task["title"],
                    "week_start": week_start,
                    "override_action": ov_action,
                    "custom_title": custom_title if ov_action == "replace" else None,
                    "custom_minutes": int(cmin) if isinstance(cmin, (int, float)) and 5 <= cmin <= 180 else None,
                }
            else:
                return {"ok": False, "error": "invalid_write_action"}

            wi_id = f"wi_{uuid.uuid4().hex[:14]}"
            plan_hash = _compute_plan_hash(action, payload)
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
                    self.actor_uid,
                    self.owner_id,
                    self.conversation_id,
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
        self.emitted_cards.append(card)
        return {
            "ok": True,
            "intent_created": True,
            "persisted": False,
            "intent_id": wi_id,
            "instruction": "已生成学习操作确认卡，尚未写入业务表。请提示学生核对并点击卡片里的「确认执行」按钮，严禁声称已完成写入。",
        }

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


# ---------------------------------------------------------------------------
# WriteIntent 确认 / 取消（原子执行）
# ---------------------------------------------------------------------------

def confirm_write_intent(intent_id: str, actor_user: dict[str, Any], owner_id: int | None) -> tuple[dict[str, Any], int]:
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
        if str(rd["expires_at"]) < now_ts:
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
        if _compute_plan_hash(action, payload) != rd["plan_hash"]:
            return {"error": "plan_hash_mismatch"}, 409

        # 原子抢占 pending 状态，防并发双击重复执行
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
            own = conn.execute("SELECT id FROM tasks WHERE id = ? AND owner_user_id = ?", (tid, owner_id)).fetchone()
            if not own:
                raise ValueError("task_not_found")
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
            own = conn.execute("SELECT id FROM mistakes WHERE id = ? AND owner_user_id = ?", (mid, owner_id)).fetchone()
            if not own:
                raise ValueError("mistake_not_found")
            conn.execute(
                "UPDATE mistakes SET mastered = ?, mastered_at = ? WHERE id = ? AND owner_user_id = ?",
                (mastered, now_ts if mastered else None, mid, owner_id),
            )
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
            own = conn.execute("SELECT id FROM tasks WHERE id = ? AND owner_user_id = ?", (tid, owner_id)).fetchone()
            if not own:
                raise ValueError("task_not_found")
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


# ---------------------------------------------------------------------------
# System Prompt 构造
# ---------------------------------------------------------------------------

def _build_system_prompt(
    *,
    actor_user: dict[str, Any],
    surface: str,
    current_route: str,
) -> str:
    today_iso = _today_iso()
    weekday_cn = ["一", "二", "三", "四", "五", "六", "日"][dt.date.today().weekday()]
    role = str(actor_user.get("role") or "student")
    name = str(actor_user.get("display_name") or actor_user.get("username") or "用户")
    admin_flag = is_admin_user(actor_user)

    role_line = (
        f"当前对话者是家长（{name}）。请用温和、尊重孩子自主性的语气汇总学习趋势；"
        "严格遵守只读边界，不要调用 edu_record_intent，也不要索要孩子实时伴学细节。"
        if role == "parent"
        else f"当前对话者是学生本人（{name}）。请用温暖务实、清晰精炼的语气帮助ta直接拿到想要的学习内容与行动建议。"
    )
    route_line = f"用户当前所在端：{surface}；来源页面：{current_route or '/agent'}。"
    admin_line = (
        "当前用户是管理员本人，若其明确希望直接派发研发任务，可在 draft_dev_feedback 中设置 target_mode='antigravity'。"
        if admin_flag
        else "普通用户起草反馈时仅使用 target_mode='issue' 或 'idea'。"
    )

    return (
        "你是「小趋势」智能学习助手，帮助初中生与家长在同一个对话里高效获取学习数据、学习方法与下一步行动，"
        "同时承接用户对「小趋势」App/网页本身的界面 Bug 反馈与功能点改进建议。\n\n"
        f"日期：{today_iso}（星期{weekday_cn}）\n"
        f"{role_line}\n"
        f"{route_line}\n"
        f"{admin_line}\n\n"
        "核心准则：\n"
        "1. 真实数据优先：涉及成绩、错题、计划、待办、课程表、训练或伴学摘要时，先调用 edu_query 获取真实数据，严禁凭空捏造数字或 ID。\n"
        "2. 行动化呈现：查完学习数据后，若用户需要刷题、讲题、导出重做卷或跳转某页，可顺手调用 edu_study_coach 附带一张行动卡。\n"
        "3. 确认卡门控：需要打卡、标记错题掌握、建待办、定周目标或调任务时，调用 edu_record_intent 生成确认卡；"
        "需要反馈界面 Bug / 排版问题 / 功能想法时，调用 draft_dev_feedback 起草确认卡。未收到用户点击确认回执前，严禁声称已提交或已保存。\n"
        "4. 隐私与防泄题：日记、反思、作文原文受隐私保护不读取；遇到学生正在做的作业题，优先采用「下一笔」分步轻启发（点拨第一步），不直接甩最终答案；复盘已有错题时可讲透知识点。\n"
        "5. 格式清晰：回答使用简体中文，善用简洁要点与 LaTeX 数学公式（$...$），直击重点，不说废话。"
    )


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
) -> Iterator[dict[str, Any]]:
    """执行单轮学习 Agent 对话并流式产出 SSE 事件字典."""
    actor_uid = int(actor_user["id"])
    clean_msg = (message or "").strip()[:2000]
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
            title = clean_msg.replace("\n", " ")[:24] or "新对话"
            cur = conn.execute(
                """INSERT INTO agent_conversations (actor_user_id, owner_user_id, title, last_message_at)
                   VALUES (?, ?, ?, ?)""",
                (actor_uid, owner_id or actor_uid, title, now_iso_utc()),
            )
            cid = int(cur.lastrowid)

        # 幂等重放: 如果同一个 client_turn_id 已经完成过 assistant 回复，直接回放不再调 LLM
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

        # 写入 user 消息 (幂等忽略重复 user turn)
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
                (cid, client_turn_id, clean_msg, run_id),
            )
            user_msg_id = int(u_cur.lastrowid)
        conn.execute(
            "UPDATE agent_conversations SET last_message_at = ? WHERE id = ?",
            (now_iso_utc(), cid),
        )

        # 读取近期历史上下文
        hist_rows = conn.execute(
            """SELECT role, content FROM agent_messages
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
        {"role": "system", "content": _build_system_prompt(actor_user=actor_user, surface=surface, current_route=clean_route)}
    ]
    for h in history:
        messages.append({"role": h["role"], "content": str(h["content"] or "")[:2000]})

    llm = get_llm()
    if not llm.configured():
        err_msg = "智能助手暂未配置大模型连接，请稍后再试。"
        yield {"event": "error", "data": {"error": "llm_not_configured", "message": err_msg}}
        return

    gateway = ToolGateway(
        actor_user=actor_user,
        owner_id=owner_id,
        conversation_id=cid,
        surface=surface,
        current_route=clean_route,
    )

    tool_trace: list[dict[str, Any]] = []
    final_content = ""
    emitted_card_count = 0

    try:
        for round_idx in range(MAX_TOOL_ROUNDS + 1):
            allow_tools = EDU_AGENT_TOOLS if round_idx < MAX_TOOL_ROUNDS else None
            round_content = ""
            round_tool_calls: list[dict[str, Any]] = []
            prompt_chars = sum(len(json.dumps(m, ensure_ascii=False)) for m in messages)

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

            if not round_tool_calls:
                final_content = round_content.strip()
                break

            # 模型发起了 tool_calls: 记录 assistant 消息并逐个通过 ToolGateway 执行
            messages.append({
                "role": "assistant",
                "content": round_content or "",
                "tool_calls": round_tool_calls,
            })
            if round_content.strip():
                # 极少数模型会在调用工具前输出过渡词，保留换行分隔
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

                # 发送安全无敏感内容的阶段提示
                stage_label = TOOL_STAGE_LABELS.get(fn_name, "正在处理请求…")
                if fn_name == "edu_query" and parsed_args.get("dimension") in DIMENSION_STAGE_LABELS:
                    stage_label = DIMENSION_STAGE_LABELS[parsed_args["dimension"]]
                yield {"event": "stage", "data": {"stage": fn_name, "label": stage_label}}

                result = gateway.execute(fn_name, parsed_args)

                # 发送本工具新产生的内联卡片
                while emitted_card_count < len(gateway.emitted_cards):
                    yield {"event": "card", "data": {"card": gateway.emitted_cards[emitted_card_count]}}
                    emitted_card_count += 1

                # 只记录脱敏元数据到 tool_trace (不记录长原文)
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

    if not final_content and gateway.emitted_cards:
        final_content = "已为你整理好下方卡片，请直接查看或点击确认。"
        yield {"event": "delta", "data": {"text": final_content}}

    # 持久化 assistant 回复、内联卡片与脱敏工具轨迹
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

    yield {
        "event": "done",
        "data": {
            "conversation_id": cid,
            "message_id": asst_msg_id,
            "content": final_content,
            "cards": gateway.emitted_cards,
            "tool_trace": tool_trace,
        },
    }
