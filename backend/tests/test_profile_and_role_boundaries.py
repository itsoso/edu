"""Regression tests for profile_builder concurrency/batching, parent/student role boundaries, and feynman limit guard."""

import json
import threading


def test_profile_builder_concurrent_builds_never_collide_on_version(client, helpers, monkeypatch):
    """两个并发 build_for_user 在 LLM 慢请求重叠时必须原子分配递增版本号，不能抛 UNIQUE 冲突。"""
    import profile_builder
    from db import db

    student = helpers.register_student(client, username="alice")
    uid = student["id"]

    # 插入一条近期错题以触发 pattern extraction 路径
    with db() as conn:
        conn.execute(
            """INSERT INTO mistakes
               (owner_user_id, subject, question_text, wrong_answer, correct_answer, reason, knowledge_point)
               VALUES (?, '数学', '解方程 x^2=4', 'x=2', 'x=±2', '漏根', '一元二次方程')""",
            (uid,),
        )

    barrier = threading.Barrier(2, timeout=5)

    def slow_summary(_profile):
        # 两个线程都卡在 LLM 阶段（此时已释放 Phase 1 DB 连接），再同时进入 Phase 3 写库
        barrier.wait()
        return ("阶段性总结", 0.0)

    monkeypatch.setattr(profile_builder, "_generate_summary", slow_summary)

    results = []
    errors = []

    def worker():
        try:
            results.append(profile_builder.build_for_user(uid, "cron_daily"))
        except Exception as exc:  # pragma: no cover - test asserts empty
            errors.append(exc)

    t1 = threading.Thread(target=worker)
    t2 = threading.Thread(target=worker)
    t1.start()
    t2.start()
    t1.join(timeout=10)
    t2.join(timeout=10)

    assert not errors, f"concurrent profile builds raised: {errors}"
    versions = sorted(r["version"] for r in results)
    assert versions == [1, 2]

    with db() as conn:
        rows = conn.execute(
            "SELECT version FROM student_profile WHERE owner_user_id = ? ORDER BY version",
            (uid,),
        ).fetchall()
    assert [r["version"] for r in rows] == [1, 2]


def test_profile_builder_batches_feynman_mistake_lookups(client, helpers):
    """_aggregate_knowledge 合并多个 Feynman 错题信号时应批量查询 mistakes，不再逐条 N+1。"""
    import profile_builder
    from db import db

    student = helpers.register_student(client, username="alice")
    uid = student["id"]
    with db() as conn:
        mids = []
        for idx in range(3):
            cur = conn.execute(
                """INSERT INTO mistakes
                   (owner_user_id, subject, question_text, reason, knowledge_point, mastered)
                   VALUES (?, '数学', ?, '概念不清', ?, 0)""",
                (uid, f"题{idx}", f"知识点{idx}"),
            )
            mids.append(cur.lastrowid)
            conn.execute(
                """INSERT INTO feynman_sessions
                   (owner_user_id, source_table, source_id, topic_seed, status,
                    ai_assessment_json, finished_at)
                   VALUES (?, 'mistakes', ?, ?, 'finished', ?, CURRENT_TIMESTAMP)""",
                (uid, cur.lastrowid, f"知识点{idx}", json.dumps({"understood": "understood", "confidence": 0.9})),
            )

        mistake_selects = []
        conn.set_trace_callback(
            lambda sql: mistake_selects.append(sql) if "FROM mistakes" in sql else None
        )
        try:
            knowledge = profile_builder._aggregate_knowledge(conn, uid)
        finally:
            conn.set_trace_callback(None)

    # 1 次主错题查询 + 1 次批量 IN 查询（而非 1 + 3 次）
    assert len(mistake_selects) == 2
    for idx in range(3):
        assert knowledge["数学"][f"知识点{idx}"]["feynman_understood"] is True


def test_parent_cannot_bypass_student_only_profile_and_coach_writes(client, helpers):
    """绑定家长可以只读看画像，但绝不能改/删学生画像、纠偏或周日复盘。"""
    import profile_builder
    from db import db

    student = helpers.register_student(client, username="alice")
    uid = student["id"]
    profile_builder.build_for_user(uid, "manual_rebuild")

    # 学生写入一条 correction + 一条 coach_reviews
    corr = client.post(
        "/api/me/profile/correct",
        json={"field_path": "error_patterns.粗心", "action": "dismiss"},
    )
    assert corr.status_code == 200
    cid = client.get("/api/me/profile/corrections").get_json()[0]["id"]

    with db() as conn:
        conn.execute(
            """INSERT INTO coach_reviews (owner_user_id, week_start, content_md, status)
               VALUES (?, '2026-12-21', '本周总结', 'done')""",
            (uid,),
        )

    # 切到绑定家长
    helpers.logout(client)
    reg_parent = helpers.register_parent(client, student["join_code"], username="mom")
    assert reg_parent.status_code == 200, reg_parent.get_json()

    # 家长读画像应明确标记只读 parent 视角
    prof = client.get("/api/me/profile")
    assert prof.status_code == 200
    prof_data = prof.get_json()
    assert prof_data["viewer_role"] == "parent"
    assert prof_data["can_edit"] is False

    # 家长所有 student-only 写接口必须被 403 students_only 拦截
    assert client.post(
        "/api/me/profile/correct",
        json={"field_path": "error_patterns.hack", "action": "dismiss"},
    ).status_code == 403
    assert client.delete(f"/api/me/profile/corrections/{cid}").status_code == 403
    assert client.post("/api/me/profile/rebuild").status_code == 403
    assert client.delete("/api/me/profile").status_code == 403
    assert client.post("/api/coach/this-week/regenerate").status_code == 403
    assert client.delete("/api/coach/week/2026-12-21").status_code == 403

    # 确认学生数据安然无恙
    with db() as conn:
        assert conn.execute(
            "SELECT COUNT(*) AS n FROM student_profile WHERE owner_user_id = ?", (uid,)
        ).fetchone()["n"] >= 1
        assert conn.execute(
            "SELECT COUNT(*) AS n FROM coach_reviews WHERE owner_user_id = ?", (uid,)
        ).fetchone()["n"] == 1


def test_guardian_alerts_isolated_by_viewer_not_owner_id(client, helpers):
    """学生只看到 audience='student' 提醒，绑定家长只看到发给自己的 audience='parent' 提醒且不能越权确认学生提醒。"""
    from db import db

    student = helpers.register_student(client, username="alice")
    helpers.logout(client)
    reg_parent = helpers.register_parent(client, student["join_code"], username="mom")
    assert reg_parent.status_code == 200
    parent_id = reg_parent.get_json()["user"]["id"]

    with db() as conn:
        cur_stu = conn.execute(
            """INSERT INTO guardian_alerts
               (owner_user_id, target_user_id, severity, category, title, message, audience)
               VALUES (?, ?, 'medium', 'engagement_drop', '学生提醒', '休息一下再继续', 'student')""",
            (student["id"], student["id"]),
        )
        stu_alert_id = cur_stu.lastrowid
        cur_par = conn.execute(
            """INSERT INTO guardian_alerts
               (owner_user_id, target_user_id, severity, category, title, message, audience)
               VALUES (?, ?, 'medium', 'engagement_drop', '家长提醒', '本周多陪伴聊聊', 'parent')""",
            (student["id"], parent_id),
        )
        par_alert_id = cur_par.lastrowid

    # 当前登录是家长：只能看到发给 parent_id 的提醒
    p_alerts = client.get("/api/guardian/alerts").get_json()
    assert [a["id"] for a in p_alerts] == [par_alert_id]
    assert p_alerts[0]["audience"] == "parent"

    # 家长不能 acknowledge 学生提醒，但可以 acknowledge 自己的
    assert client.post(f"/api/guardian/alerts/{stu_alert_id}/acknowledge").status_code == 403
    assert client.post(f"/api/guardian/alerts/{par_alert_id}/acknowledge").status_code == 200
    assert client.get("/api/guardian/alerts").get_json() == []

    # 切回学生：仍能看到未确认的学生提醒，看不到家长提醒
    helpers.logout(client)
    helpers.login(client, "alice", "alice1234")
    s_alerts = client.get("/api/guardian/alerts").get_json()
    assert [a["id"] for a in s_alerts] == [stu_alert_id]
    assert s_alerts[0]["audience"] == "student"


def test_feynman_sessions_handles_invalid_limit_gracefully(client, helpers):
    """GET /api/feynman/sessions?limit=abc 不应 500 崩溃。"""
    helpers.register_student(client, username="alice")
    resp = client.get("/api/feynman/sessions?limit=notanumber")
    assert resp.status_code == 200
    assert resp.get_json() == []
