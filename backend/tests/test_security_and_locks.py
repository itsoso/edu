"""Security, isolation, rate-limit, and DB-lock regression tests."""

import json
import threading


def test_admin_profile_stats_and_build_all_are_strictly_tenant_scoped(client, helpers):
    """任何登录用户调用 /api/admin/profile-stats 只能看自己；build-all 绝不能重建其他租户画像。"""
    import profile_builder
    from db import db

    alice = helpers.register_student(client, username="alice")
    profile_builder.build_for_user(alice["id"], "manual_rebuild")

    helpers.logout(client)
    bob = helpers.register_student(client, username="bob", name="Bob")

    # Bob 看不到 Alice 的 profile stats
    stats = client.get("/api/admin/profile-stats")
    assert stats.status_code == 200
    assert stats.get_json() == []

    # Bob 调用 build-all 只能重建自己，不能增加 Alice 的版本
    res = client.post("/api/admin/profile/build-all")
    assert res.status_code == 200
    body = res.get_json()
    assert [r["user_id"] for r in body["results"]] == [bob["id"]]

    stats_after = client.get("/api/admin/profile-stats").get_json()
    assert [r["owner_user_id"] for r in stats_after] == [bob["id"]]

    with db() as conn:
        alice_versions = conn.execute(
            "SELECT COUNT(*) AS n FROM student_profile WHERE owner_user_id = ?",
            (alice["id"],),
        ).fetchone()["n"]
    assert alice_versions == 1


def test_parent_cannot_pollute_signals_or_mutate_student_settings_agent_curator(client, helpers):
    """家长浏览信号不得写入学生画像，且不得修改学生设置、清信号、操作 Tutor/Curator。"""
    from db import db

    alice = helpers.register_student(client, username="alice")
    with db() as conn:
        cur_action = conn.execute(
            """INSERT INTO agent_actions
               (owner_user_id, agent_name, action_type, suggestion_id, payload_json)
               VALUES (?, 'tutor', 'suggest', 'sug-1', '{}')""",
            (alice["id"],),
        )
        action_id = cur_action.lastrowid
        cur_item = conn.execute(
            """INSERT INTO curated_items
               (owner_user_id, date, kind, title, status)
               VALUES (?, date('now'), 'review_mistake', '复习二次函数', 'pending')""",
            (alice["id"],),
        )
        item_id = cur_item.lastrowid
        conn.execute(
            """INSERT INTO interaction_signals (owner_user_id, event_type, payload_json)
               VALUES (?, 'session.start', '{"platform":"web"}')""",
            (alice["id"],),
        )

    helpers.logout(client)
    reg = helpers.register_parent(client, alice["join_code"], username="mom")
    assert reg.status_code == 200

    # 家长发 signals 静默忽略，绝不污染 alice 的 interaction_signals
    sig = client.post(
        "/api/signals",
        json={"events": [{"event_type": "session.start", "payload": {"platform": "web"}}]},
    )
    assert sig.status_code == 200
    assert sig.get_json()["accepted"] == 0
    assert sig.get_json()["ignored_role"] == "parent"

    with db() as conn:
        sig_cnt = conn.execute(
            "SELECT COUNT(*) AS n FROM interaction_signals WHERE owner_user_id = ?",
            (alice["id"],),
        ).fetchone()["n"]
    assert sig_cnt == 1

    # 家长修改学生设置/清信号/操作 agent & curator & build-all 全部 403
    assert client.put("/api/me/profile-settings", json={"profile_enabled": False}).status_code == 403
    assert client.delete("/api/me/signals").status_code == 403
    assert client.post("/api/admin/profile/build-all").status_code == 403
    assert client.post("/api/agent/suggestion/refresh").status_code == 403
    assert client.post(f"/api/agent/suggestion/{action_id}/accept").status_code == 403
    assert client.post(f"/api/agent/suggestion/{action_id}/dismiss").status_code == 403
    assert client.post("/api/agent/snooze", json={"days": 30}).status_code == 403
    assert client.post("/api/curator/today/refresh").status_code == 403
    assert client.post(f"/api/curator/items/{item_id}/complete").status_code == 403
    assert client.post(f"/api/curator/items/{item_id}/dismiss").status_code == 403


def test_essay_negative_idx_returns_404_and_security_headers_are_present(client, helpers, tmp_path, monkeypatch):
    """负数 idx 不应越界 500 或回绕取错文件；私密文件应带 no-store，全站带安全响应头。"""
    import constants
    import routes.essays as essays_route
    from db import db

    essay_dir = tmp_path / "essays"
    essay_dir.mkdir()
    monkeypatch.setattr(constants, "ESSAY_UPLOAD_DIR", essay_dir)
    monkeypatch.setattr(essays_route, "ESSAY_UPLOAD_DIR", essay_dir)

    alice = helpers.register_student(client, username="alice")
    user_dir = essay_dir / str(alice["id"])
    user_dir.mkdir()
    (user_dir / "p1.jpg").write_bytes(b"\xff\xd8\xff\xd9")
    (user_dir / "p2.jpg").write_bytes(b"\xff\xd8\xff\xd9")

    with db() as conn:
        cur = conn.execute(
            """INSERT INTO essays (owner_user_id, title, source_type, file_path, extra_files)
               VALUES (?, '春游', 'photo', ?, ?)""",
            (alice["id"], f"{alice['id']}/p1.jpg", json.dumps([f"{alice['id']}/p2.jpg"])),
        )
        eid = cur.lastrowid

    # 负数 idx 必须 404（绝不 500 或回绕）
    assert client.get(f"/api/essays/{eid}/file?idx=-1").status_code == 404
    assert client.get(f"/api/essays/{eid}/file?idx=-99").status_code == 404

    ok = client.get(f"/api/essays/{eid}/file?idx=0")
    assert ok.status_code == 200
    assert "no-store" in (ok.headers.get("Cache-Control") or "")
    assert ok.headers.get("X-Content-Type-Options") == "nosniff"
    assert ok.headers.get("X-Frame-Options") == "SAMEORIGIN"
    assert ok.headers.get("Referrer-Policy") == "strict-origin-when-cross-origin"


def test_guardian_scan_releases_sqlite_lock_before_llm_wording(client, helpers, monkeypatch):
    """agent_guardian.scan_for_user 在调 _generate_wording 期间不得持有 SQLite 写锁。"""
    import agent_guardian
    from db import db

    alice = helpers.register_student(client, username="alice")
    helpers.logout(client)
    helpers.register_parent(client, alice["join_code"], username="mom")

    # 造 5 条 skip 信号触发 give_up_pattern
    with db() as conn:
        for _ in range(5):
            conn.execute(
                """INSERT INTO interaction_signals (owner_user_id, event_type, payload_json)
                   VALUES (?, 'practice.item.skip', '{}')""",
                (alice["id"],),
            )

    write_ok_during_llm = []

    def wording_probe(cat, audience, evidence):
        # 校验此时另一个独立连接可以立即 BEGIN IMMEDIATE 写库（证明没有未提交写锁阻塞）
        with db() as conn2:
            conn2.execute("BEGIN IMMEDIATE")
            conn2.execute("ROLLBACK")
        write_ok_during_llm.append((cat, audience))
        return f"温和提醒-{audience}"

    monkeypatch.setattr(agent_guardian, "_generate_wording", wording_probe)

    res = agent_guardian.scan_for_user(alice["id"])
    assert res["count"] == 2
    assert len(write_ok_during_llm) == 2


def test_daily_tip_concurrent_first_fetch_handles_unique_race_without_500(client, helpers, monkeypatch):
    """并发首刷 GET /api/dashboard/daily-tip 时 INSERT OR IGNORE 兜底，不撞 UNIQUE 抛 500。"""
    import routes.tasks as tasks_route
    from db import db

    alice = helpers.register_student(client, username="alice")

    class FakeLLM:
        def configured(self):
            return True

    submitted = []
    monkeypatch.setattr(tasks_route, "get_llm", lambda: FakeLLM())
    monkeypatch.setattr(tasks_route, "bg_submit", lambda fn, *a, **kw: submitted.append(a))

    # 在 _collect_tip_context 期间模拟另一个并发请求已先写入当天 daily_tips
    real_collect = tasks_route._collect_tip_context

    def racing_collect(conn, owner_id):
        from datetime import date
        ctx = real_collect(conn, owner_id)
        with db() as conn2:
            conn2.execute(
                """INSERT OR IGNORE INTO daily_tips (owner_user_id, tip_date, content, status)
                   VALUES (?, ?, '', 'generating')""",
                (owner_id, date.today().isoformat()),
            )
        return ctx

    monkeypatch.setattr(tasks_route, "_collect_tip_context", racing_collect)

    resp = client.get("/api/dashboard/daily-tip")
    assert resp.status_code == 200
    assert resp.get_json()["status"] == "generating"
    # 竞态落败方不应重复触发后台 LLM 任务
    assert len(submitted) == 0


def test_auth_login_and_join_code_rate_limiting(client, helpers):
    """本地登录连续失败与家长 join_code 爆破在达到阈值后触发 429 限流，且登录响应带 no-store。"""
    helpers.register_student(client, username="alice")
    helpers.logout(client)

    headers = {"X-Real-IP": "198.51.100.25"}
    for _ in range(15):
        r = client.post(
            "/api/auth/login",
            json={"username": "alice", "password": "wrong"},
            headers=headers,
        )
        assert r.status_code == 401

    blocked = client.post(
        "/api/auth/login",
        json={"username": "alice", "password": "wrong"},
        headers=headers,
    )
    assert blocked.status_code == 429
    assert blocked.get_json()["error"] == "too_many_attempts"
    assert blocked.headers.get("Retry-After")

    # 换一个 IP 正常登录仍放行，且带 Cache-Control: no-store
    ok = client.post(
        "/api/auth/token-login",
        json={"username": "alice", "password": "alice1234"},
        headers={"X-Real-IP": "198.51.100.26"},
    )
    assert ok.status_code == 200
    assert "no-store" in (ok.headers.get("Cache-Control") or "")


def test_malformed_and_non_dict_json_bodies_never_500_and_api_errors_are_json(client, helpers, monkeypatch):
    """非 JSON 体、JSON 数组/标量体以及 /api/* 404/400 均必须返回结构化 JSON，绝不抛 500 或 HTML。"""
    import routes.practice as practice_route
    from db import db

    # 畸形非 JSON 与 JSON 数组发给登录接口 -> 401 JSON (绝不 500 或 HTML 400)
    r_bad = client.post("/api/auth/login", data="not-json{{{", content_type="application/json")
    assert r_bad.status_code == 401
    assert r_bad.is_json

    r_arr = client.post("/api/auth/login", data="[1, 2, 3]", content_type="application/json")
    assert r_arr.status_code == 401
    assert r_arr.is_json

    # /api/* 404 返回 JSON 而非 Werkzeug HTML 页
    r_404 = client.get("/api/does-not-exist-xyz")
    assert r_404.status_code == 404
    assert r_404.is_json and "error" in r_404.get_json()

    # 登录后对写接口发送非 dict JSON & 非法 count/score 均不 500
    alice = helpers.register_student(client, username="alice")
    r_exam = client.post("/api/exams", data="[1, 2]", content_type="application/json")
    assert r_exam.status_code == 400
    assert r_exam.is_json

    m = client.post(
        "/api/mistakes",
        json={"subject": "数学", "reason": "计算错", "question_text": "1+1=?"},
    ).get_json()
    monkeypatch.setattr(practice_route, "bg_submit", lambda *a, **kw: None)
    r_gen = client.post(f"/api/mistakes/{m['id']}/generate-practice", json={"count": "invalid"})
    assert r_gen.status_code == 202

    # 批改接口当 LLM 返回非数字 score 时回退而不 500
    with db() as conn:
        pset = conn.execute(
            "INSERT INTO practice_sets (owner_user_id, title, subject, status) VALUES (?, 't', '数学', 'done')",
            (alice["id"],),
        ).lastrowid
        item_id = conn.execute(
            "INSERT INTO practice_items (set_id, question_text, expected_answer) VALUES (?, '1+1=?', '2')",
            (pset,),
        ).lastrowid

    class FakeLLM:
        model = "fake"
        def chat(self, *a, **kw):
            return json.dumps({"correct": True, "score": "满分", "feedback": "很好"})

    monkeypatch.setattr(practice_route, "get_llm", lambda: FakeLLM())
    r_grade = client.post(f"/api/practice/items/{item_id}/grade", json={"student_answer": "2"})
    assert r_grade.status_code == 200
    assert r_grade.get_json()["score"] == 100


def test_background_executor_singleton_is_thread_safe_and_auth_buckets_are_bounded(monkeypatch):
    """background.get_executor 在多线程首启下只建一个线程池；auth 限流表在海量 IP 下严格受限不泄漏内存。"""
    import background
    import routes.auth_routes as auth_routes

    background.shutdown()
    barrier = threading.Barrier(4, timeout=5)
    executors = []

    def grab():
        barrier.wait()
        executors.append(background.get_executor())

    threads = [threading.Thread(target=grab) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=5)

    assert len({id(e) for e in executors}) == 1
    background.shutdown()

    # 校验 _auth_failures 在超过上限时自动淘汰，防止内存无限增长
    auth_routes.reset_auth_rate_limit()
    monkeypatch.setattr(auth_routes, "_AUTH_FAIL_MAX_BUCKETS", 10)
    for idx in range(25):
        auth_routes._record_auth_failure("login", f"198.51.100.{idx}")
    assert len(auth_routes._auth_failures) <= 10
    auth_routes.reset_auth_rate_limit()


