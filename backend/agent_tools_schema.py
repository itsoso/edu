"""「小趋势」学习 Agent 工具 Schema、阶段文案与系统提示词定义."""
from __future__ import annotations

import datetime as dt
from typing import Any

from dev_feedback_service import is_admin_user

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
                "当学生拍了一道错题并希望收入错题本时，使用 action='add_mistake'。"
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
                            "add_mistake",
                        ],
                    },
                    "summary": {
                        "type": "string",
                        "description": "展示在确认卡上的操作说明（如：将今晚数学打卡标记为完成 / 将这道二次函数题收入错题本）",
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
                    "subject": {"type": "string", "description": "add_mistake 时必填，如 数学/科学/英语/语文/社会"},
                    "question_text": {"type": "string", "description": "add_mistake 时的完整题干（公式用 $...$）"},
                    "reason": {"type": "string", "description": "add_mistake 时的错因（计算错/审题漏/不会做/步骤乱/知识遗忘/其他）"},
                    "knowledge_point": {"type": "string", "description": "add_mistake 时的核心知识点"},
                    "wrong_answer": {"type": "string"},
                    "correct_answer": {"type": "string"},
                    "solution_steps": {"type": "string"},
                    "exam_name": {"type": "string"},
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


def build_system_prompt(
    *,
    actor_user: dict[str, Any],
    surface: str,
    current_route: str,
    has_image: bool = False,
) -> str:
    today = dt.date.today()
    today_iso = today.isoformat()
    weekday_cn = ["一", "二", "三", "四", "五", "六", "日"][today.weekday()]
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
    vision_line = (
        "\n多模态图片准则（本轮用户附带了一张图片）：\n"
        "- 若图片是学生正在做的作业/练习题：严格采用「下一笔」分步轻启发风格（先帮ta抓关键条件并点拨第一步思路，不直接剧透最终答案），"
        "若图片明显是已批改的错题且学生希望整理进错题本，可顺手调用 edu_record_intent(action='add_mistake', ...) 生成收入错题本确认卡。\n"
        "- 若图片是「小趋势」App/网页的界面截图且用户在报 Bug/样式问题：直接调用 draft_dev_feedback 起草反馈确认卡。"
        if has_image
        else ""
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
        "3. 确认卡门控：需要打卡、标记错题掌握、收入错题、建待办、定周目标或调任务时，调用 edu_record_intent 生成确认卡；"
        "需要反馈界面 Bug / 排版问题 / 功能想法时，调用 draft_dev_feedback 起草确认卡。未收到用户点击确认回执前，严禁声称已提交或已保存。\n"
        "4. 隐私与防泄题：日记、反思、作文原文受隐私保护不读取；遇到学生正在做的作业题，优先采用「下一笔」分步轻启发（点拨第一步），不直接甩最终答案；复盘已有错题时可讲透知识点。\n"
        "5. 格式清晰：回答使用简体中文，善用简洁要点与 LaTeX 数学公式（$...$），直击重点，不说废话。"
        f"{vision_line}"
    )
