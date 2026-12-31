"""「小趋势」统一学习 Agent 对话、6 工具、隐私隔离、家长边界与 WriteIntent 测试."""
from __future__ import annotations

import datetime as dt
import json

from db import db


def _parse_sse(raw_text: str) -> list[dict]:
    events: list[dict] = []
    cur_ev = "message"
    data_lines: list[str] = []
    for line in raw_text.splitlines():
        if not line.strip():
            if data_lines:
                events.append({"event": cur_ev, "data": json.loads("\n".join(data_lines))})
                cur_ev = "message"
                data_lines = []
            continue
        if line.startswith("event:"):
            cur_ev = line[6:].strip()
        elif line.startswith("data:"):
            data_lines.append(line[5:].strip())
    if data_lines:
        events.append({"event": cur_ev, "data": json.loads("\n".join(data_lines))})
    return events


def test_bootstrap_and_multi_tenant_isolation(client, helpers):
    stu_a = helpers.register_student(client, username="agent_a", name="学生A")
    with db() as conn:
        conn.execute(
            "INSERT INTO mistakes (owner_user_id, subject, question_text, reason, knowledge_point, mastered) "
            "VALUES (?, '数学', '学生A私密错题', '计算错', '二次函数', 0)",
            (stu_a["id"],),
        )
    boot_a = client.get("/api/agent/bootstrap")
    assert boot_a.status_code == 200
    ba = boot_a.get_json()
    assert ba["focus_summary"]["unmastered_mistakes"] == 1
    assert ba["focus_summary"]["top_mistake_subject"] == "数学"
    assert len(ba["starter_chips"]) == 4
    assert ba["capabilities"]["allow_write_intents"] is True

    # 创建 A 的会话
    with db() as conn:
        cur = conn.execute(
            "INSERT INTO agent_conversations (actor_user_id, owner_user_id, title) VALUES (?, ?, 'A的对话')",
            (stu_a["id"], stu_a["id"]),
        )
        conv_a_id = cur.lastrowid

    # 切到学生 B，验证完全看不到 A 的数据与会话
    helpers.logout(client)
    helpers.register_student(client, username="agent_b", name="学生B")
    boot_b = client.get("/api/agent/bootstrap").get_json()
    assert boot_b["focus_summary"]["unmastered_mistakes"] == 0
    assert client.get(f"/api/agent/conversations/{conv_a_id}/messages").status_code == 403
    assert client.delete(f"/api/agent/conversations/{conv_a_id}").status_code == 403


def test_privacy_redline_never_reads_reflections_essays_or_journal_content(client, helpers):
    stu = helpers.register_student(client, username="priv_stu", name="隐私测试")
    secret_refl = "SECRET_DIARY_TOKEN_99999_今天很不开心"
    secret_essay = "SECRET_ESSAY_BODY_88888_我的作文原文"
    secret_journal = "SECRET_JOURNAL_PROMPT_77777_语音分析"

    with db() as conn:
        conn.execute(
            "INSERT INTO reflections (owner_user_id, kind, content) VALUES (?, 'free_write', ?)",
            (stu["id"], secret_refl),
        )
        conn.execute(
            "INSERT INTO essays (owner_user_id, title, content, source_type, status) VALUES (?, '标题', ?, 'text', 'analyzed')",
            (stu["id"], secret_essay),
        )
        conn.execute(
            "INSERT INTO journal_media (owner_user_id, media_type, file_path, analysis_prompt, analysis_json) "
            "VALUES (?, 'audio', '1/a.m4a', ?, ?)",
            (stu["id"], secret_journal, json.dumps({"summary": secret_journal})),
        )

    from agent_chat import ToolGateway
    gw = ToolGateway(
        actor_user=stu,
        owner_id=stu["id"],
        conversation_id=1,
        surface="mobile",
        current_route="/agent",
    )
    for dim in ("overview", "journal_meta", "profile", "reports", "mistakes", "desk_summary"):
        out = gw.execute("edu_query", {"dimension": dim})
        serialized = json.dumps(out, ensure_ascii=False)
        assert secret_refl not in serialized
        assert secret_essay not in serialized
        assert secret_journal not in serialized
    jm = gw.execute("edu_query", {"dimension": "journal_meta"})
    assert jm["reflections_total"] == 1
    assert jm["essays_total"] == 1
    assert jm["journal_media_total"] == 1


def test_parent_role_boundaries_in_tools_and_health_sso_viewer(client, helpers, monkeypatch):
    stu = helpers.register_student(client, username="pbound_stu", name="孩子")
    with db() as conn:
        conn.execute(
            """INSERT INTO desk_problem_logs
               (owner_user_id, study_date, problem_label, topic_tag, duration_sec, hints_count, parked, stuck_reason)
               VALUES (?, ?, '第18题几何压轴', '全等三角形', 600, 2, 1, 'aux_line')""",
            (stu["id"], dt.date.today().isoformat()),
        )
    helpers.logout(client)
    parent = helpers.register_parent(client, stu["join_code"], username="pbound_mom", name="妈妈").get_json()["user"]

    from agent_chat import ToolGateway
    gw = ToolGateway(
        actor_user=parent,
        owner_id=stu["id"],
        conversation_id=1,
        surface="mobile",
        current_route="/trends",
    )

    # 1. 家长查 desk_summary 只能拿温和周报，绝不暴露单题 problem_label / recent_logs
    desk_res = gw.execute("edu_query", {"dimension": "desk_summary"})
    assert desk_res["ok"] is True
    assert desk_res["audience"] == "parent"
    assert "recent_logs" not in desk_res
    assert "第18题几何压轴" not in json.dumps(desk_res, ensure_ascii=False)

    # 2. 家长调用 edu_record_intent 硬拒绝 403
    write_res = gw.execute("edu_record_intent", {"action": "create_assignment", "summary": "加待办", "title": "做卷子"})
    assert write_res["ok"] is False
    assert write_res["error"] == "student_only_write"

    # 3. 家长调用 edu_study_coach 仅允许 navigate
    assert gw.execute("edu_study_coach", {"action": "open_desk", "title": "开伴学", "summary": "x"})["ok"] is False
    assert gw.execute("edu_study_coach", {"action": "navigate", "title": "看走势", "summary": "x", "route": "/trends"})["ok"] is True

    # 4. 在 Health SSO viewer 只读模式下：允许 Agent 对话和文字反馈，依然禁止学生学习写端点
    from tests.test_health_sso import SECRET, EDU, HEALTH, begin, complete, ticket
    helpers.logout(client)
    for k, v in dict(
        EDU_HEALTH_SSO_ENABLED="1",
        EDU_HEALTH_SSO_SECRET=SECRET,
        EDU_HEALTH_SSO_ISSUER=HEALTH,
        EDU_HEALTH_SSO_ORIGIN=EDU,
        EDU_HEALTH_SSO_SUBJECT="7",
        EDU_HEALTH_SSO_USER_ID=str(stu["id"]),
        EDU_HEALTH_SSO_VIEWERS=json.dumps({"9": parent["id"]}),
    ).items():
        monkeypatch.setenv(k, v)

    st = begin(client)
    assert complete(client, ticket(st, sub="9")).status_code == 303
    # 家长 viewer 可以 bootstrap 与提文字反馈
    assert client.get("/api/agent/bootstrap", base_url=EDU).status_code == 200
    assert client.post(
        "/api/dev-feedback",
        json={"category": "ux", "surface": "web", "description": "家长文字建议"},
        base_url=EDU,
        headers={"Origin": EDU},
    ).status_code == 201
    # 家长 viewer 仍然严禁写学生考试或确认写入卡
    assert client.post(
        "/api/exams",
        json={"exam_name": "非法写入", "stage": "初二"},
        base_url=EDU,
        headers={"Origin": EDU},
    ).status_code == 403
    assert client.post(
        "/api/agent/write-intents/wi_fake/confirm",
        base_url=EDU,
        headers={"Origin": EDU},
    ).status_code == 403


def test_agent_stream_tool_loop_draft_dev_feedback_zero_db_write_and_idempotency(client, helpers, monkeypatch):
    stu = helpers.register_student(client, username="loop_stu", name="小李")
    with db() as conn:
        conn.execute(
            "INSERT INTO mistakes (owner_user_id, subject, question_text, reason, knowledge_point, mastered) "
            "VALUES (?, '数学', '已知抛物线 y=x^2-2ax+1...', '审题漏', '二次函数含参最值', 0)",
            (stu["id"],),
        )

    import agent_chat as ac_mod

    call_count = {"n": 0}

    class FakeLLM:
        model = "fake-single-brain"

        def configured(self):
            return True

        def chat_stream_with_tools(self, messages, tools=None, **kwargs):
            call_count["n"] += 1
            if call_count["n"] == 1:
                # 第 1 轮：同时调用 edu_query(mistakes) 与 draft_dev_feedback
                yield {
                    "type": "done",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "call_1",
                            "type": "function",
                            "function": {
                                "name": "edu_query",
                                "arguments": json.dumps({"dimension": "mistakes", "subject": "数学", "mastered": False}),
                            },
                        },
                        {
                            "id": "call_2",
                            "type": "function",
                            "function": {
                                "name": "draft_dev_feedback",
                                "arguments": json.dumps({
                                    "category": "ui",
                                    "route": "/mistakes",
                                    "description": "错题页横屏公式被裁切，联系 13900001111",
                                }),
                            },
                        },
                    ],
                    "finish_reason": "tool_calls",
                }
            else:
                # 第 2 轮：流式回复正文
                yield {"type": "delta", "text": "我查到你目前有 1 道未掌握的数学错题（二次函数含参最值）。"}
                yield {"type": "delta", "text": "另外已为你起草了产品反馈确认卡，请核对后点击「确认提交」。"}
                yield {
                    "type": "done",
                    "content": "我查到你目前有 1 道未掌握的数学错题（二次函数含参最值）。另外已为你起草了产品反馈确认卡，请核对后点击「确认提交」。",
                    "tool_calls": [],
                    "finish_reason": "stop",
                }

    monkeypatch.setattr(ac_mod, "get_llm", lambda: FakeLLM())

    resp = client.post(
        "/api/agent/chat/stream",
        json={
            "message": "帮我看看数学错题，另外错题页横屏公式被裁切了帮我记个 bug",
            "client_turn_id": "turn_idem_001",
            "surface": "mobile",
            "current_route": "/mistakes",
        },
    )
    assert resp.status_code == 200
    events = _parse_sse(resp.get_data(as_text=True))
    ev_names = [e["event"] for e in events]
    assert "meta" in ev_names
    assert "stage" in ev_names
    assert "card" in ev_names
    assert "delta" in ev_names
    assert ev_names[-1] == "done"

    done_payload = events[-1]["data"]
    cid = done_payload["conversation_id"]
    assert len(done_payload["cards"]) == 1
    draft_card = done_payload["cards"][0]
    assert draft_card["card_type"] == "dev_feedback_draft"
    assert draft_card["route"] == "/mistakes"
    assert "13900001111" not in draft_card["description"]

    # 关键红线断言：draft_dev_feedback 绝不自动入库 dev_feedback_items
    with db() as conn:
        cnt = conn.execute("SELECT COUNT(*) FROM dev_feedback_items").fetchone()[0]
        assert cnt == 0

    # 幂等重放：相同 client_turn_id 绝不再次调用 LLM
    prev_calls = call_count["n"]
    replay = client.post(
        "/api/agent/chat/stream",
        json={
            "conversation_id": cid,
            "message": "帮我看看数学错题，另外错题页横屏公式被裁切了帮我记个 bug",
            "client_turn_id": "turn_idem_001",
        },
    )
    assert replay.status_code == 200
    replay_events = _parse_sse(replay.get_data(as_text=True))
    assert replay_events[-1]["data"]["replayed"] is True
    assert call_count["n"] == prev_calls

    # 会话列表和消息历史均可正常拉取
    convs = client.get("/api/agent/conversations").get_json()["items"]
    assert len(convs) == 1 and convs[0]["id"] == cid
    msgs = client.get(f"/api/agent/conversations/{cid}/messages").get_json()["messages"]
    assert [m["role"] for m in msgs] == ["user", "assistant"]
    assert msgs[1]["cards"][0]["card_type"] == "dev_feedback_draft"


def test_write_intent_lifecycle_confirm_replay_cancel_and_expiry(client, helpers):
    stu = helpers.register_student(client, username="wi_stu", name="打卡同学")
    with db() as conn:
        task_id = conn.execute(
            "SELECT id FROM tasks WHERE owner_user_id = ? LIMIT 1", (stu["id"],)
        ).fetchone()["id"]
        m_cur = conn.execute(
            "INSERT INTO mistakes (owner_user_id, subject, question_text, reason, mastered) VALUES (?, '英语', '完形填空3', '词义混淆', 0)",
            (stu["id"],),
        )
        mistake_id = m_cur.lastrowid

    from agent_chat import ToolGateway
    gw = ToolGateway(actor_user=stu, owner_id=stu["id"], conversation_id=1, surface="web", current_route="/today")

    # 1. 编造不存在的 task_id 被拒
    bad = gw.execute("edu_record_intent", {"action": "checkin_task", "summary": "打卡", "task_id": 999999})
    assert bad["ok"] is False and bad["error"] == "task_not_found"

    # 2. 起草打卡确认卡 -> 未确认前 checkins 无记录
    draft_ck = gw.execute(
        "edu_record_intent",
        {"action": "checkin_task", "summary": "完成今日任务打卡", "task_id": task_id, "duration_minutes": 25},
    )
    assert draft_ck["ok"] is True
    assert draft_ck["persisted"] is False
    wi_ck = draft_ck["intent_id"]

    with db() as conn:
        assert conn.execute("SELECT COUNT(*) FROM checkins WHERE task_id = ?", (task_id,)).fetchone()[0] == 0

    # 点确认 -> 原子写入并返还回执
    c1 = client.post(f"/api/agent/write-intents/{wi_ck}/confirm")
    assert c1.status_code == 200
    assert c1.get_json()["status"] == "confirmed"
    assert c1.get_json()["receipt"]["task_id"] == task_id

    with db() as conn:
        assert conn.execute("SELECT COUNT(*) FROM checkins WHERE task_id = ? AND completed = 1", (task_id,)).fetchone()[0] == 1

    # 重放确认 -> 409 already_confirmed
    c2 = client.post(f"/api/agent/write-intents/{wi_ck}/confirm")
    assert c2.status_code == 409

    # 3. 标记错题掌握 + 建待办 + 定周目标 均正常执行
    wi_m = gw.execute("edu_record_intent", {"action": "mark_mistake_mastered", "summary": "标记已掌握", "mistake_id": mistake_id})["intent_id"]
    assert client.post(f"/api/agent/write-intents/{wi_m}/confirm").status_code == 200
    with db() as conn:
        assert conn.execute("SELECT mastered FROM mistakes WHERE id = ?", (mistake_id,)).fetchone()["mastered"] == 1

    wi_a = gw.execute("edu_record_intent", {"action": "create_assignment", "summary": "新建待办", "title": "重做两道函数大题", "kind": "practice"})["intent_id"]
    assert client.post(f"/api/agent/write-intents/{wi_a}/confirm").status_code == 200

    wi_g = gw.execute("edu_record_intent", {"action": "set_weekly_goal", "summary": "设本周目标", "goal_text": "清零科学力学错题"})["intent_id"]
    assert client.post(f"/api/agent/write-intents/{wi_g}/confirm").status_code == 200

    # 4. 取消测试
    wi_cancel = gw.execute("edu_record_intent", {"action": "create_assignment", "summary": "取消项", "title": "临时任务"})["intent_id"]
    assert client.post(f"/api/agent/write-intents/{wi_cancel}/cancel").status_code == 200
    assert client.post(f"/api/agent/write-intents/{wi_cancel}/confirm").status_code == 409

    # 5. 过期测试
    wi_exp = gw.execute("edu_record_intent", {"action": "create_assignment", "summary": "过期项", "title": "过期任务"})["intent_id"]
    with db() as conn:
        conn.execute("UPDATE edu_write_intents SET expires_at = '2020-01-01T00:00:00+00:00' WHERE id = ?", (wi_exp,))
    assert client.post(f"/api/agent/write-intents/{wi_exp}/confirm").status_code == 410

    # 6. 跨用户越权确认被拒 403
    wi_other = gw.execute("edu_record_intent", {"action": "create_assignment", "summary": "A的待办", "title": "不要被B确认"})["intent_id"]
    helpers.logout(client)
    helpers.register_student(client, username="wi_other", name="其他同学")
    assert client.post(f"/api/agent/write-intents/{wi_other}/confirm").status_code == 403
