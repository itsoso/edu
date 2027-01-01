"""全数据导出的完整性和失败可见性。"""

import sqlite3

import pytest


def test_export_includes_checkins_for_owned_tasks(client, helpers):
    helpers.register_student(client, username="alice")
    task_id = client.get("/api/tasks").get_json()[0]["id"]
    response = client.post(
        "/api/checkins",
        json={"task_id": task_id, "checkin_date": "2026-08-02"},
    )
    assert response.status_code == 200

    response = client.get("/api/user/export")
    assert response.status_code == 200
    assert "no-store" in (response.headers.get("Cache-Control") or "")
    assert response.headers.get("X-Content-Type-Options") == "nosniff"
    payload = response.get_json()
    assert len(payload["tables"]["checkins"]) == 1
    assert payload["tables"]["checkins"][0]["task_id"] == task_id


def test_export_student_includes_desk_tables_but_parent_cannot_see_them(client, helpers):
    """学生本人导出包含「下一笔」纯文本记录，绑定家长导出严禁越权包含。"""
    from db import db

    student = helpers.register_student(client, username="alice")
    with db() as conn:
        conn.execute(
            """INSERT INTO desk_problem_logs
               (owner_user_id, study_date, experiment_mode, problem_label, park_note)
               VALUES (?, '2026-12-26', 'B_vision', '压轴题1', '我已知道辅助线做法')""",
            (student["id"],),
        )
        conn.execute(
            """INSERT INTO desk_evening_plans
               (owner_user_id, study_date, target_finish_time, items_json)
               VALUES (?, '2026-12-26', '22:15', '[]')""",
            (student["id"],),
        )
        conn.execute(
            """INSERT INTO desk_fire_mastery
               (owner_user_id, node_id, rep_strength, interval_days, next_review_date)
               VALUES (?, 'math_quad', 1.5, 3.0, '2026-12-29')""",
            (student["id"],),
        )
        conn.execute(
            """INSERT INTO desk_vocab
               (owner_user_id, word, word_key, meaning)
               VALUES (?, 'Momentum', 'momentum', '动量')""",
            (student["id"],),
        )

    student_resp = client.get("/api/user/export")
    assert student_resp.status_code == 200
    student_tables = student_resp.get_json()["tables"]
    assert len(student_tables["desk_problem_logs"]) == 1
    assert student_tables["desk_problem_logs"][0]["problem_label"] == "压轴题1"
    assert len(student_tables["desk_evening_plans"]) == 1
    assert len(student_tables["desk_fire_mastery"]) == 1
    assert len(student_tables["desk_vocab"]) == 1
    assert student_tables["desk_vocab"][0]["word"] == "Momentum"

    # 切到绑定家长，不应导出学生私密「下一笔」表
    helpers.logout(client)
    reg_parent = helpers.register_parent(client, student["join_code"], username="mom")
    assert reg_parent.status_code == 200, reg_parent.get_json()

    parent_resp = client.get("/api/user/export")
    assert parent_resp.status_code == 200
    assert "no-store" in (parent_resp.headers.get("Cache-Control") or "")
    parent_tables = parent_resp.get_json()["tables"]
    assert "desk_problem_logs" not in parent_tables
    assert "desk_evening_plans" not in parent_tables
    assert "desk_fire_mastery" not in parent_tables
    assert "desk_vocab" not in parent_tables


def test_export_scopes_agent_conversations_and_feedback_to_actor_only(client, helpers):
    """Agent 对话与产品反馈严格按 actor_user_id 导出，学生与家长互不越权."""
    from db import db

    student = helpers.register_student(client, username="exp_stu")
    with db() as conn:
        cur = conn.execute(
            "INSERT INTO agent_conversations (actor_user_id, owner_user_id, title) VALUES (?, ?, '学生私聊')",
            (student["id"], student["id"]),
        )
        scid = cur.lastrowid
        conn.execute(
            "INSERT INTO agent_messages (conversation_id, role, content) VALUES (?, 'user', '学生提问内容')",
            (scid,),
        )
        conn.execute(
            """INSERT INTO dev_feedback_items
               (actor_user_id, actor_role, category, surface, route, description)
               VALUES (?, 'student', 'bug', 'mobile', '/mistakes', '学生提交的Bug')""",
            (student["id"],),
        )

    stu_tables = client.get("/api/user/export").get_json()["tables"]
    assert len(stu_tables["agent_conversations"]) == 1
    assert stu_tables["agent_messages"][0]["content"] == "学生提问内容"
    assert stu_tables["dev_feedback_items"][0]["description"] == "学生提交的Bug"

    helpers.logout(client)
    parent = helpers.register_parent(client, student["join_code"], username="exp_mom").get_json()["user"]
    with db() as conn:
        conn.execute(
            """INSERT INTO dev_feedback_items
               (actor_user_id, actor_role, category, surface, route, description)
               VALUES (?, 'parent', 'idea', 'web', '/trends', '家长提交的建议')""",
            (parent["id"],),
        )

    parent_tables = client.get("/api/user/export").get_json()["tables"]
    assert parent_tables["agent_conversations"] == []
    assert parent_tables["agent_messages"] == []
    assert len(parent_tables["dev_feedback_items"]) == 1
    assert parent_tables["dev_feedback_items"][0]["description"] == "家长提交的建议"


def test_export_surfaces_schema_errors(client, helpers, monkeypatch):
    helpers.register_student(client, username="alice")
    import routes.user_export as user_export

    monkeypatch.setattr(user_export, "TABLES", ["missing_table"])
    with pytest.raises(sqlite3.OperationalError):
        client.get("/api/user/export")
