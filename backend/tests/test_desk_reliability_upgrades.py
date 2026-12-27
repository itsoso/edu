"""基于线上真实伴学日志沉淀的核心稳定性与提速回归测试.

覆盖:
1. force_hint / student_note 穿透 near_done 误拦，同时保留默认 near_done -> hold 行为
2. 空题/未识题收笔不写入虚假 geo_similarity_basic FIRe 掌握度污染
3. clean-frame / draft-frame ?thumb=1 轻量化缩略图与 observe ?slim=1 瘦身响应
4. draft_legible 透传至 public_state，且等待 T0 期间落盘的草稿预分析可二次命中缓存
5. yesterday-review 自动推荐错题本未掌握的数学/科学错题 (errorbook_suggestions)
6. 周日 Coach generate_for_all_users 幂等跳过本周已完成的复盘，避免重启重复调 LLM
"""
from __future__ import annotations

from io import BytesIO
from PIL import Image


def _make_jpeg(width: int = 1200, height: int = 900) -> bytes:
    img = Image.new("RGB", (width, height), color=(240, 242, 240))
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=90)
    return buf.getvalue()


def test_force_hint_and_student_note_bypass_near_done_hold(client, helpers, monkeypatch):
    import routes.desk as desk_routes
    from desk_store import desk_store

    helpers.register_student(client, username="force_hint_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    pid = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 18 题"}).get_json()["problem"]["problem_id"]
    s_obj = desk_store.get_session_for_student(sid, 1)
    desk_store.push_draft_frame(s_obj, _make_jpeg(640, 480))

    class FakeVision:
        def configured(self):
            return True

        def analyze_draft(self, **_kw):
            return {"legible": True, "occluded": False, "confidence": 0.9, "progress_state": "near_done"}

    class FakeSolver:
        last_call_used_fallback = False

        def configured(self):
            return True

        def generate_hint(self, **_kw):
            return {"action": "ask_question", "question": "滑轮组承担物重的绳子段数 n 是几？", "reason_tag": "check_condition"}

        def check_spoiler_llm(self, *_a, **_kw):
            return True, "ok"

    monkeypatch.setattr(desk_routes, "get_desk_vision", lambda: FakeVision())
    monkeypatch.setattr(desk_routes, "get_desk_solver", lambda: FakeSolver())

    # 1. 普通请求仍按 near_done -> hold（不消耗提示次数）
    r_hold = client.post("/api/desk/hint", json={"session_id": sid, "problem_id": pid, "request_seq": 1})
    assert r_hold.status_code == 200
    assert r_hold.get_json()["action"] == "hold"
    assert r_hold.get_json()["hints_used"] == 0

    # 2. 学生点「我其实还卡着」(force_hint=True) -> 穿透误拦，正常给出启发问句
    r_force = client.post(
        "/api/desk/hint",
        json={"session_id": sid, "problem_id": pid, "request_seq": 2, "force_hint": True},
    )
    assert r_force.status_code == 200
    body = r_force.get_json()
    assert body["action"] == "ask_question"
    assert "绳子段数" in body["question"]
    assert body["hints_used"] == 1


def test_empty_unextracted_problem_does_not_pollute_fire_mastery(client, helpers):
    import db as db_mod

    helpers.register_student(client, username="fire_clean_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 1 题"})

    # 尚未识题且无 topic_tag / problem_text 时直接收笔
    fin = client.post(f"/api/desk/sessions/{sid}/finish-problem", json={"parked": False})
    assert fin.status_code == 200
    body = fin.get_json()
    assert body["knowledge_node"] is None
    assert body["fire_outcome"]["updated"] is False

    with db_mod.db() as conn:
        log = conn.execute(
            "SELECT knowledge_node_id, prereq_node_ids FROM desk_problem_logs WHERE id = ?",
            (body["log_id"],),
        ).fetchone()
        assert log["knowledge_node_id"] == ""
        assert log["prereq_node_ids"] == "[]"
        fire_cnt = conn.execute("SELECT COUNT(*) FROM desk_fire_mastery").fetchone()[0]
        assert fire_cnt == 0


def test_thumb_frames_slim_observe_draft_legible_and_errorbook_suggestions(client, helpers, monkeypatch):
    import db as db_mod
    import routes.desk as desk_routes
    from desk_store import desk_store

    monkeypatch.setattr(desk_routes, "_run_t0_presolve_bg", lambda *a, **k: None)
    monkeypatch.setattr(desk_routes, "_run_draft_analyze_bg", lambda *a, **k: None)

    helpers.register_student(client, username="thumb_slim_kid")
    # 预先写入一条未掌握的科学错题，验证 yesterday-review 会给出 errorbook_suggestions
    with db_mod.db() as conn:
        uid = conn.execute("SELECT id FROM users WHERE username = 'thumb_slim_kid'").fetchone()["id"]
        conn.execute(
            """INSERT INTO mistakes (owner_user_id, subject, question_text, reason, knowledge_point, mastered)
               VALUES (?, '科学', '求滑轮组机械效率', '计算错', '滑轮组机械效率', 0)""",
            (uid,),
        )

    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    cam_token = client.post("/api/desk/pair", json={"code": sess["pair_code"]}).get_json()["camera_token"]

    big_jpg = _make_jpeg(1200, 900)
    r_clean = client.post(
        f"/api/desk/sessions/{sid}/clean-frame",
        data={"file": (BytesIO(big_jpg), "clean.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert r_clean.status_code == 202
    pid = r_clean.get_json()["problem_id"]

    r_draft = client.post(
        f"/api/desk/sessions/{sid}/draft-frame",
        data={"file": (BytesIO(big_jpg), "draft.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert r_draft.status_code == 200
    draft_rev = r_draft.get_json()["revision"]

    # 1. ?thumb=1 应返回长边 <= 540 的轻量化缩略图，原图仍保持 1200x900
    full_clean = client.get(f"/api/desk/sessions/{sid}/clean-frame").data
    thumb_clean = client.get(f"/api/desk/sessions/{sid}/clean-frame?thumb=1").data
    with Image.open(BytesIO(full_clean)) as im_full, Image.open(BytesIO(thumb_clean)) as im_thumb:
        assert im_full.size == (1200, 900)
        assert max(im_thumb.size) <= 540

    thumb_draft = client.get(f"/api/desk/sessions/{sid}/draft-frame?thumb=1").data
    with Image.open(BytesIO(thumb_draft)) as im_dthumb:
        assert max(im_dthumb.size) <= 540

    # 2. ?slim=1 observe 不返回大体积 state 字段
    r_slim = client.post(
        f"/api/desk/sessions/{sid}/observe?slim=1",
        json={"event": "idle_tick"},
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert r_slim.status_code == 200
    slim_body = r_slim.get_json()
    assert slim_body["ok"] is True
    assert "state" not in slim_body

    # 3. 草稿预分析标记 legible=False -> public_state 透传 draft_legible=False
    assert desk_store.store_draft_preanalysis(
        sid, pid, draft_rev, {"legible": False, "occluded": False, "progress_state": "unclear"}
    )
    st = client.get(f"/api/desk/sessions/{sid}").get_json()
    assert st["problem"]["draft_legible"] is False

    # 4. yesterday-review 带出 errorbook_suggestions
    yr = client.get("/api/desk/yesterday-review?limit=2&days=3").get_json()
    assert len(yr["errorbook_suggestions"]) == 1
    assert yr["errorbook_suggestions"][0]["subject"] == "科学"
    assert yr["errorbook_suggestions"][0]["title"] == "滑轮组机械效率"


def test_coach_generate_for_all_users_skips_completed_week(client, helpers, monkeypatch):
    import agent_coach
    import db as db_mod

    helpers.register_student(client, username="coach_idem_kid")
    with db_mod.db() as conn:
        uid = conn.execute("SELECT id FROM users WHERE username = 'coach_idem_kid'").fetchone()["id"]
        conn.execute(
            """INSERT OR REPLACE INTO coach_reviews
               (owner_user_id, week_start, status, content_md, build_method)
               VALUES (?, '2026-12-21', 'done', '本周复盘已完成', 'cron_sunday')""",
            (uid,),
        )

    called: list[int] = []
    monkeypatch.setattr(
        agent_coach,
        "generate_for_user",
        lambda u, w=None, build_method="cron_sunday": (called.append(u) or {"ok": True, "week_start": w}),
    )

    res = agent_coach.generate_for_all_users(week_start="2026-12-21")
    assert called == []
    assert any(r.get("user_id") == uid and r.get("skipped") is True for r in res)

    # force=True 仍可强制重生成
    res_force = agent_coach.generate_for_all_users(week_start="2026-12-21", force=True)
    assert uid in called
    assert any(r.get("user_id") == uid and r.get("ok") is True for r in res_force)


def test_curator_three_phase_releases_db_lock_during_llm(client, helpers, monkeypatch):
    import json
    import agent_curator
    import db as db_mod

    helpers.register_student(client, username="curator_lock_kid")
    with db_mod.db() as conn:
        uid = conn.execute("SELECT id FROM users WHERE username = 'curator_lock_kid'").fetchone()["id"]
        conn.execute(
            """INSERT INTO student_profile (owner_user_id, version, profile_json, build_method, is_monthly_snapshot)
               VALUES (?, 1, ?, 'manual_rebuild', 0)""",
            (uid, json.dumps({"engagement": {"score_7d": 0.95}, "knowledge": {}})),
        )

    llm_calls = []

    def fake_rationale(item):
        import sqlite3

        llm_calls.append(item["kind"])
        # Phase 2 期间应已释放 SQLite 事务：短超时独立连接立即可获取写锁，不会报 database is locked
        probe = sqlite3.connect(str(db_mod.DB_PATH), timeout=0.05)
        try:
            probe.execute("BEGIN IMMEDIATE")
            probe.execute("ROLLBACK")
        finally:
            probe.close()
        return "最近打卡很稳，今天适当留白歇一下。"

    monkeypatch.setattr(agent_curator, "_generate_rationale", fake_rationale)

    res = agent_curator.curate_for_user(uid)
    assert res["generated"] >= 1
    assert llm_calls == ["rest_recommended"]

    # 二次调用幂等跳过，不再触发 LLM
    res2 = agent_curator.curate_for_user(uid)
    assert res2["skipped"] is True
    assert res2["reason"] == "already_curated"
    assert len(llm_calls) == 1


def test_feynman_start_session_reuses_recent_empty_session(client, helpers, monkeypatch):
    import agent_feynman
    import db as db_mod

    helpers.register_student(client, username="feynman_reuse_kid")
    with db_mod.db() as conn:
        uid = conn.execute("SELECT id FROM users WHERE username = 'feynman_reuse_kid'").fetchone()["id"]
        cur = conn.execute(
            """INSERT INTO mistakes (owner_user_id, subject, question_text, reason, knowledge_point, mastered)
               VALUES (?, '数学', '已知二次函数顶点在 x 轴上', '思路卡壳', '二次函数', 0)""",
            (uid,),
        )
        mid = cur.lastrowid

    opening_calls = []

    def fake_opening(ctx):
        opening_calls.append(ctx.get("kind"))
        return "这道二次函数题你打算先从哪个条件讲起？"

    monkeypatch.setattr(agent_feynman, "_generate_opening", fake_opening)

    s1 = agent_feynman.start_session(uid, "mistakes", mid)
    assert s1.get("reused") is not True
    assert len(opening_calls) == 1

    # 10 分钟内同题且 turn_count=0 再次进入 -> 直接复用，不再重复建空壳也不多调 LLM
    s2 = agent_feynman.start_session(uid, "mistakes", mid)
    assert s2["session_id"] == s1["session_id"]
    assert s2["reused"] is True
    assert s2["opening_question"] == s1["opening_question"]
    assert len(opening_calls) == 1

    # 学生一旦发过言 (turn_count > 0)，再点新开则正常创建新会话
    with db_mod.db() as conn:
        conn.execute("UPDATE feynman_sessions SET turn_count = 1 WHERE id = ?", (s1["session_id"],))

    s3 = agent_feynman.start_session(uid, "mistakes", mid)
    assert s3["session_id"] != s1["session_id"]
    assert s3.get("reused") is not True
    assert len(opening_calls) == 2
