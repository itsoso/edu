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
    assert isinstance(done_payload.get("followups"), list) and len(done_payload["followups"]) >= 1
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


def test_multimodal_photo_qa_add_mistake_and_parent_image_block(client, helpers, monkeypatch):
    import base64
    import io
    from PIL import Image
    import agent_chat as ac_mod

    buf = io.BytesIO()
    Image.new("RGB", (64, 64), color=(240, 240, 240)).save(buf, format="PNG")
    png_b64 = base64.b64encode(buf.getvalue()).decode("ascii")

    stu = helpers.register_student(client, username="mm_stu", name="拍题同学")

    # 1. 伪造图片魔数被 400 拒绝
    bad = client.post(
        "/api/agent/chat/stream",
        json={"message": "看题", "image_base64": base64.b64encode(b"not-a-png").decode()},
    )
    assert bad.status_code == 400
    assert bad.get_json()["error"] == "unsupported_image_format"

    # 2. 合法图片触发多模态消息与 add_mistake 确认卡，且图片 base64 不落库 SQLite
    captured_messages: list[list[dict]] = []

    class FakeVisionLLM:
        model = "fake-vision-brain"

        def configured(self):
            return True

        def chat_stream_with_tools(self, messages, tools=None, **kwargs):
            captured_messages.append(list(messages))
            if len(captured_messages) == 1:
                yield {
                    "type": "done",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "call_m1",
                            "type": "function",
                            "function": {
                                "name": "edu_record_intent",
                                "arguments": json.dumps({
                                    "action": "add_mistake",
                                    "summary": "将这道二次函数题收入数学错题本",
                                    "subject": "数学",
                                    "question_text": "已知 $y=x^2-2x-3$，求顶点坐标",
                                    "reason": "计算错",
                                    "knowledge_point": "二次函数顶点式",
                                }),
                            },
                        }
                    ],
                    "finish_reason": "tool_calls",
                }
            else:
                yield {"type": "delta", "text": "我们先看第一步：把 $x^2-2x$ 配方成 $(x-1)^2-1$。下方确认卡可一键收入错题本。"}
                yield {
                    "type": "done",
                    "content": "我们先看第一步：把 $x^2-2x$ 配方成 $(x-1)^2-1$。下方确认卡可一键收入错题本。",
                    "tool_calls": [],
                    "finish_reason": "stop",
                }

    monkeypatch.setattr(ac_mod, "get_llm", lambda: FakeVisionLLM())

    resp = client.post(
        "/api/agent/chat/stream",
        json={"message": "这道题帮我启发一下，顺便收入错题本", "image_base64": f"data:image/png;base64,{png_b64}"},
    )
    assert resp.status_code == 200
    evs = _parse_sse(resp.get_data(as_text=True))
    assert any(e["event"] == "stage" and e["data"].get("stage") == "vision" for e in evs)
    # 验证发给 LLM 的 user 消息包含多模态 image_url
    user_turn = captured_messages[0][-1]
    assert isinstance(user_turn["content"], list)
    assert user_turn["content"][1]["type"] == "image_url"
    assert user_turn["content"][1]["image_url"]["url"].startswith("data:image/jpeg;base64,")

    # 验证 SQLite agent_messages 绝不存储 base64 大图
    cid = evs[-1]["data"]["conversation_id"]
    with db() as conn:
        raw_user = conn.execute(
            "SELECT content FROM agent_messages WHERE conversation_id = ? AND role = 'user'",
            (cid,),
        ).fetchone()["content"]
        assert "data:image" not in raw_user
        assert "[附带图片]" in raw_user
        # 未点确认前 mistakes 表仍为空
        assert conn.execute("SELECT COUNT(*) FROM mistakes WHERE owner_user_id = ?", (stu["id"],)).fetchone()[0] == 0

    # 点确认执行 add_mistake -> 原子写入 mistakes
    wi_id = evs[-1]["data"]["cards"][0]["intent_id"]
    conf = client.post(f"/api/agent/write-intents/{wi_id}/confirm")
    assert conf.status_code == 200
    assert conf.get_json()["receipt"]["mistake_id"] > 0
    with db() as conn:
        row = conn.execute("SELECT subject, knowledge_point FROM mistakes WHERE owner_user_id = ?", (stu["id"],)).fetchone()
        assert row["subject"] == "数学" and row["knowledge_point"] == "二次函数顶点式"

    # 3. 重命名会话正常工作
    ren = client.patch(f"/api/agent/conversations/{cid}", json={"title": "二次函数配方法"})
    assert ren.status_code == 200 and ren.get_json()["title"] == "二次函数配方法"

    # 4. 家长角色在对话中附带图片被严格拒绝 403
    helpers.logout(client)
    helpers.register_parent(client, stu["join_code"], username="mm_mom", name="妈妈")
    blocked = client.post(
        "/api/agent/chat/stream",
        json={"message": "看看图", "image_base64": png_b64},
    )
    assert blocked.status_code == 403
    assert blocked.get_json()["error"] == "parent_image_not_allowed"


def test_cross_device_feedback_hydration_and_bootstrap_attention(client, helpers, monkeypatch):
    import hashlib
    import agent_chat as ac_mod

    raw_hub_tok = "hub-tok-hydration-test-0123456789abcdef"
    monkeypatch.setenv("EDU_HUB_ADMIN_TOKEN_SHA256", hashlib.sha256(raw_hub_tok.encode()).hexdigest())
    helpers.register_student(client, username="hyd_stu", name="跨端同学")

    class FakeDraftLLM:
        model = "fake-draft"
        calls = 0

        def configured(self):
            return True

        def chat_stream_with_tools(self, messages, tools=None, **kwargs):
            self.calls += 1
            if self.calls == 1:
                yield {
                    "type": "done",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "call_dfb",
                            "type": "function",
                            "function": {
                                "name": "draft_dev_feedback",
                                "arguments": json.dumps({"category": "ui", "route": "/agent", "description": "按钮间距太窄"}),
                            },
                        }
                    ],
                    "finish_reason": "tool_calls",
                }
            else:
                yield {"type": "delta", "text": "已起草确认卡。"}
                yield {"type": "done", "content": "已起草确认卡。", "tool_calls": [], "finish_reason": "stop"}

    monkeypatch.setattr(ac_mod, "get_llm", lambda: FakeDraftLLM())
    evs = _parse_sse(
        client.post("/api/agent/chat/stream", json={"message": "按钮间距太窄"}).get_data(as_text=True)
    )
    cid = evs[-1]["data"]["conversation_id"]
    draft_id = evs[-1]["data"]["cards"][0]["draft_id"]

    # 提交该草稿并由 hub 推进到 discussing
    fb = client.post(
        "/api/dev-feedback",
        json={"category": "ui", "surface": "mobile", "route": "/agent", "description": "按钮间距太窄", "draft_id": draft_id},
    ).get_json()
    anon = client.application.test_client()
    anon.post(
        f"/api/admin/dev-feedback/{fb['id']}/status",
        json={"hub_status": "discussing", "system_reply": "方案：将按钮间距调大至 12px，确认吗？"},
        headers={"Authorization": f"Bearer {raw_hub_tok}"},
    )

    # 1. 拉取会话消息时自动跨端水合 submitted_item (无需 localStorage)
    msgs = client.get(f"/api/agent/conversations/{cid}/messages").get_json()["messages"]
    card = msgs[1]["cards"][0]
    assert card["submitted_item"]["id"] == fb["id"]
    assert card["submitted_item"]["stage"] == "discussing"

    # 2. bootstrap 返回 feedback_attention 待确认提醒（并验证超过 3 条时 discussing_count 不被 [:3] 截断）
    for idx in range(3):
        extra_fb = client.post(
            "/api/dev-feedback",
            json={"category": "ux", "surface": "web", "route": "/agent", "description": f"额外讨论项 {idx}"},
        ).get_json()
        anon.post(
            f"/api/admin/dev-feedback/{extra_fb['id']}/status",
            json={"hub_status": "discussing", "system_reply": f"方案 {idx}"},
            headers={"Authorization": f"Bearer {raw_hub_tok}"},
        )
    boot = client.get("/api/agent/bootstrap").get_json()
    assert boot["feedback_attention"]["discussing_count"] == 4
    assert len(boot["feedback_attention"]["items_needing_reply"]) == 3
    assert all(it["stage"] == "discussing" for it in boot["feedback_attention"]["items_needing_reply"])


def test_cjk_compound_method_search_and_idempotent_retry_replay(client, helpers, monkeypatch, tmp_path):
    import agent_chat as ac_mod
    import constants
    from llm import LLMError

    stu = helpers.register_student(client, username="cjk_retry_stu", name="检索重试同学")
    fake_content_dir = tmp_path / "content"
    fake_content_dir.mkdir()
    (fake_content_dir / "math_tips.md").write_text(
        "# 数学技巧\n\n## 二次函数大题思路\n遇到二次函数求最值时，先看对称轴位置，再结合含参区间分类讨论。\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(constants, "CONTENT_DIR", fake_content_dir)

    gw = ac_mod.ToolGateway(
        actor_user=stu,
        owner_id=stu["id"],
        conversation_id=1,
        surface="web",
        current_route="/agent",
    )
    # 无空格中文复合词检索：通过 CJK 二元组依然能命中对应章节
    res = gw.execute("edu_search_methods", {"query": "二次函数含参最值", "subject": "数学"})
    assert res["ok"] is True
    assert res["count"] >= 1
    assert "二次函数大题思路" in res["matches"][0]["title"]

    # 模拟第 1 次失败，第 2 次携带相同 client_turn_id 重试成功，第 3 次幂等重放仍带 followups
    class FlakyThenSuccessLLM:
        model = "fake-flaky"
        attempt = 0

        def configured(self):
            return True

        def chat_stream_with_tools(self, messages, tools=None, **kwargs):
            self.attempt += 1
            if self.attempt == 1:
                raise LLMError("upstream timeout")
            if self.attempt == 2:
                yield {
                    "type": "done",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "call_m1",
                            "type": "function",
                            "function": {
                                "name": "edu_query",
                                "arguments": json.dumps({"dimension": "mistakes"}),
                            },
                        }
                    ],
                    "finish_reason": "tool_calls",
                }
            else:
                yield {"type": "delta", "text": "重试成功，已帮你看过错题分布。"}
                yield {
                    "type": "done",
                    "content": "重试成功，已帮你看过错题分布。",
                    "tool_calls": [],
                    "finish_reason": "stop",
                }

    fake_llm = FlakyThenSuccessLLM()
    monkeypatch.setattr(ac_mod, "get_llm", lambda: fake_llm)
    turn_id = "retry_turn_001"

    evs1 = _parse_sse(
        client.post(
            "/api/agent/chat/stream",
            json={"message": "看看我的错题", "client_turn_id": turn_id},
        ).get_data(as_text=True)
    )
    assert any(e["event"] == "error" for e in evs1)
    cid = next(e["data"]["conversation_id"] for e in evs1 if e["event"] == "meta")

    evs2 = _parse_sse(
        client.post(
            "/api/agent/chat/stream",
            json={"conversation_id": cid, "message": "看看我的错题", "client_turn_id": turn_id},
        ).get_data(as_text=True)
    )
    done2 = [e["data"] for e in evs2 if e["event"] == "done"][-1]
    assert "重试成功" in done2["content"]
    assert len(done2["followups"]) >= 1

    # 验证重试没有重复插入 user 消息
    with db() as conn:
        u_cnt = conn.execute(
            "SELECT COUNT(*) FROM agent_messages WHERE conversation_id = ? AND role = 'user'",
            (cid,),
        ).fetchone()[0]
        assert u_cnt == 1

    # 幂等重放也返回 followups
    evs3 = _parse_sse(
        client.post(
            "/api/agent/chat/stream",
            json={"conversation_id": cid, "message": "看看我的错题", "client_turn_id": turn_id},
        ).get_data(as_text=True)
    )
    done3 = [e["data"] for e in evs3 if e["event"] == "done"][-1]
    assert done3.get("replayed") is True
    assert done3.get("followups") == done2["followups"]


def test_expired_write_intent_hydration_deleted_target_404_and_chat_rate_limit(client, helpers, monkeypatch):
    import agent_chat as ac_mod

    stu = helpers.register_student(client, username="wi_edge_stu", name="边界同学")
    with db() as conn:
        m_cur = conn.execute(
            "INSERT INTO mistakes (owner_user_id, subject, question_text, reason, knowledge_point, mastered) "
            "VALUES (?, '数学', '待删错题', '计算错', '圆周角', 0)",
            (stu["id"],),
        )
        mid = m_cur.lastrowid
        c_cur = conn.execute(
            "INSERT INTO agent_conversations (actor_user_id, owner_user_id, title) VALUES (?, ?, '确认卡边界')",
            (stu["id"], stu["id"]),
        )
        cid = c_cur.lastrowid

    gw = ac_mod.ToolGateway(
        actor_user=stu,
        owner_id=stu["id"],
        conversation_id=cid,
        surface="web",
        current_route="/agent",
    )
    res_del = gw.execute(
        "edu_record_intent",
        {"action": "mark_mistake_mastered", "mistake_id": mid, "summary": "标记圆周角错题掌握"},
    )
    wi_del_id = res_del["intent_id"]

    res_exp = gw.execute(
        "edu_record_intent",
        {"action": "create_assignment", "title": "旧待办", "summary": "添加旧待办"},
    )
    wi_exp_id = res_exp["intent_id"]
    with db() as conn:
        # 删除目标错题，验证 confirm 优雅返回 404 而非 500
        conn.execute("DELETE FROM mistakes WHERE id = ?", (mid,))
        # 将另一张卡设为已过期并写入消息卡片，验证 list_messages 自动水合为 expired
        conn.execute("UPDATE edu_write_intents SET expires_at = '2020-01-01T00:00:00+00:00' WHERE id = ?", (wi_exp_id,))
        conn.execute(
            "INSERT INTO agent_messages (conversation_id, role, content, cards_json) VALUES (?, 'assistant', '请确认', ?)",
            (cid, json.dumps([gw.emitted_cards[1]], ensure_ascii=False)),
        )

    conf_missing = client.post(f"/api/agent/write-intents/{wi_del_id}/confirm")
    assert conf_missing.status_code == 404
    assert conf_missing.get_json()["error"] == "mistake_not_found"

    msgs = client.get(f"/api/agent/conversations/{cid}/messages").get_json()["messages"]
    assert msgs[0]["cards"][0]["status"] == "expired"

    # 验证聊天流限流：前 20 次正常，第 21 次 429，但已完成的 client_turn_id 重放不受限流拦截
    class QuickLLM:
        model = "fake-quick"

        def configured(self):
            return True

        def chat_stream_with_tools(self, messages, tools=None, **kwargs):
            yield {"type": "delta", "text": "ok"}
            yield {"type": "done", "content": "ok", "tool_calls": [], "finish_reason": "stop"}

    monkeypatch.setattr(ac_mod, "get_llm", lambda: QuickLLM())
    for i in range(20):
        r = client.post(
            "/api/agent/chat/stream",
            json={"conversation_id": cid, "message": f"ping {i}", "client_turn_id": f"turn_{i}"},
        )
        assert r.status_code == 200
        _ = r.get_data(as_text=True)

    r21 = client.post(
        "/api/agent/chat/stream",
        json={"conversation_id": cid, "message": "ping 20", "client_turn_id": "turn_20"},
    )
    assert r21.status_code == 429
    assert r21.get_json()["error"] == "rate_limited"

    replay = client.post(
        "/api/agent/chat/stream",
        json={"conversation_id": cid, "message": "ping 0", "client_turn_id": "turn_0"},
    )
    assert replay.status_code == 200
    evs = _parse_sse(replay.get_data(as_text=True))
    assert any(e["event"] == "done" and e["data"].get("replayed") for e in evs)


