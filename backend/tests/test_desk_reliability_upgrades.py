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


def test_start_from_mistake_web_aliases_and_text_only_blueprint_presolve(client, helpers, monkeypatch):
    import db as db_mod
    import routes.desk as desk_routes

    helpers.register_student(client, username="redo_text_kid")
    with db_mod.db() as conn:
        uid = conn.execute("SELECT id FROM users WHERE username = 'redo_text_kid'").fetchone()["id"]
        cur = conn.execute(
            """INSERT INTO mistakes (owner_user_id, subject, question_text, reason, knowledge_point, mastered)
               VALUES (?, '科学', '用滑轮组匀速提升 300N 重物，求机械效率', '计算错', '滑轮组机械效率', 0)""",
            (uid,),
        )
        mid = cur.lastrowid

    submitted: list[tuple] = []

    class FakeSolver:
        def configured(self):
            return True

        def presolve_blueprint(self, extract):
            return {"steps": ["确认动滑轮承担物重的绳子段数 n"], "final_answer": "80%"}

    monkeypatch.setattr(desk_routes, "get_desk_solver", lambda: FakeSolver())
    monkeypatch.setattr(desk_routes, "bg_submit", lambda fn, *a, **k: submitted.append((fn, a, k)))

    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]

    # 使用 Web 端字段别名 redo_mode='solo_0' 启动无原图纯文本错题重做
    r = client.post(
        f"/api/desk/sessions/{sid}/start-from-mistake",
        json={"mistake_id": mid, "redo_mode": "solo_0"},
    )
    assert r.status_code == 200
    body = r.get_json()
    prob = body["problem"]
    assert prob["redo_mode"] == "solo_0"
    assert prob["max_hints"] == 0
    assert prob["subject"] == "科学"
    assert prob["has_clean_frame"] is False
    assert prob["blueprint_status"] == "solving"
    assert "300N" in prob["problem_extract"]["problem_text"]
    assert len(submitted) == 1
    assert submitted[0][0] is desk_routes._run_text_blueprint_bg

    # 执行后台纯文本蓝图预解后，blueprint_status 应变为 ready
    fn, args, kwargs = submitted[0]
    fn(*args, **kwargs)
    st_after = client.get(f"/api/desk/sessions/{sid}").get_json()
    assert st_after["problem"]["blueprint_status"] == "ready"

    # 同时验证仅传 log_id 别名（无 mistake_id）也可正常启动而非 400
    fin = client.post(f"/api/desk/sessions/{sid}/finish-problem", json={"parked": True, "save_to_mistakes": False})
    assert fin.status_code == 200
    log_id = fin.get_json()["log_id"]
    r_log = client.post(
        f"/api/desk/sessions/{sid}/start-from-mistake",
        json={"log_id": log_id, "redo_mode": "fading_1"},
    )
    assert r_log.status_code == 200
    assert r_log.get_json()["problem"]["redo_mode"] == "fading_1"


def test_curator_180d_window_cooldown_and_subject_balance(client, helpers, monkeypatch):
    import datetime as dt
    import json
    import agent_curator
    import db as db_mod

    helpers.register_student(client, username="curator_180d_kid")
    old_75d = (dt.date.today() - dt.timedelta(days=75)).isoformat() + " 10:00:00"
    yesterday = (dt.date.today() - dt.timedelta(days=1)).isoformat()

    with db_mod.db() as conn:
        uid = conn.execute("SELECT id FROM users WHERE username = 'curator_180d_kid'").fetchone()["id"]
        conn.execute(
            """INSERT INTO student_profile (owner_user_id, version, profile_json, build_method, is_monthly_snapshot)
               VALUES (?, 1, ?, 'manual_rebuild', 0)""",
            (uid, json.dumps({"engagement": {"score_7d": 0.4}, "knowledge": {}})),
        )
        m1 = conn.execute(
            """INSERT INTO mistakes (owner_user_id, subject, question_text, reason, knowledge_point, mastered, created_at)
               VALUES (?, '数学', '二次函数区间最值问题', '不会做', '二次函数最值；分类讨论', 0, ?)""",
            (uid, old_75d),
        ).lastrowid
        m2 = conn.execute(
            """INSERT INTO mistakes (owner_user_id, subject, question_text, reason, knowledge_point, mastered, created_at)
               VALUES (?, '科学', '酸碱盐反应顺序图像', '概念模糊', '反应顺序；图像拐点', 0, ?)""",
            (uid, old_75d),
        ).lastrowid
        # 标记 m1 昨天刚推过，今天应优先把新鲜的 m2 排在前面
        conn.execute(
            """INSERT INTO curated_items
               (owner_user_id, date, kind, source_table, source_id, title, description, rationale, estimated_minutes, priority, profile_version)
               VALUES (?, ?, 'review_mistake', 'mistakes', ?, '旧推荐', 'desc', 'rat', 5, 1, 1)""",
            (uid, yesterday, m1),
        )

    monkeypatch.setattr(agent_curator, "_generate_rationale", lambda item: f"理由:{item['title']}")
    res = agent_curator.curate_for_user(uid)
    assert res["generated"] == 2

    with db_mod.db() as conn:
        today_rows = conn.execute(
            """SELECT source_id, title FROM curated_items
               WHERE owner_user_id = ? AND date = ? ORDER BY id ASC""",
            (uid, dt.date.today().isoformat()),
        ).fetchall()
    assert [r["source_id"] for r in today_rows] == [m2, m1]
    assert "复习科学 · 反应顺序" == today_rows[0]["title"]
    assert "复习数学 · 二次函数最值" == today_rows[1]["title"]


def test_curator_today_includes_subject_and_desk_finish_auto_completes(client, helpers):
    import datetime as dt
    import db as db_mod

    helpers.register_student(client, username="curator_desk_sync_kid")
    today_str = dt.date.today().isoformat()
    with db_mod.db() as conn:
        uid = conn.execute("SELECT id FROM users WHERE username = 'curator_desk_sync_kid'").fetchone()["id"]
        mid = conn.execute(
            """INSERT INTO mistakes (owner_user_id, subject, question_text, reason, knowledge_point, mastered)
               VALUES (?, '科学', '判断沉淀先后顺序', '概念模糊', '反应顺序', 0)""",
            (uid,),
        ).lastrowid
        conn.execute(
            """INSERT INTO curated_items
               (owner_user_id, date, kind, source_table, source_id, title, description, rationale, estimated_minutes, priority, profile_version)
               VALUES (?, ?, 'review_mistake', 'mistakes', ?, '复习科学 · 反应顺序', '判断沉淀先后顺序', '待巩固', 5, 1, 1)""",
            (uid, today_str, mid),
        )

    # 1. GET /api/curator/today 透传真实学科 subject='科学'
    cur_res = client.get("/api/curator/today")
    assert cur_res.status_code == 200
    items = cur_res.get_json()["items"]
    assert len(items) == 1
    assert items[0]["subject"] == "科学"
    assert items[0]["status"] == "pending"

    # 2. 在「下一笔」真正重做完该错题并收笔 -> 自动回写今日 curated_items 为 completed
    sid = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()["session_id"]
    r_start = client.post(
        f"/api/desk/sessions/{sid}/start-from-mistake",
        json={"mistake_id": mid, "scaffold_mode": "solo_0"},
    )
    assert r_start.status_code == 200
    r_fin = client.post(f"/api/desk/sessions/{sid}/finish-problem", json={"parked": False})
    assert r_fin.status_code == 200

    cur_after = client.get("/api/curator/today").get_json()["items"]
    assert cur_after[0]["status"] == "completed"


def test_feynman_returns_source_context_and_auto_completes_curated_item(client, helpers, monkeypatch):
    import datetime as dt
    import agent_feynman
    import db as db_mod

    helpers.register_student(client, username="feynman_ctx_kid")
    today_str = dt.date.today().isoformat()
    with db_mod.db() as conn:
        uid = conn.execute("SELECT id FROM users WHERE username = 'feynman_ctx_kid'").fetchone()["id"]
        mid = conn.execute(
            """INSERT INTO mistakes
               (owner_user_id, subject, question_text, wrong_answer, correct_answer, reason, knowledge_point, mastered)
               VALUES (?, '科学', '向100g混合溶液中滴加20%NaOH溶液，沉淀质量先不变后上升', '选A', '选C', '概念模糊', '反应顺序', 0)""",
            (uid,),
        ).lastrowid
        conn.execute(
            """INSERT INTO curated_items
               (owner_user_id, date, kind, source_table, source_id, title, description, rationale, estimated_minutes, priority, profile_version)
               VALUES (?, ?, 'review_mistake', 'mistakes', ?, '复习科学 · 反应顺序', '混合溶液滴加', '待巩固', 5, 1, 1)""",
            (uid, today_str, mid),
        )

    monkeypatch.setattr(agent_feynman, "_generate_opening", lambda ctx: "为什么一开始滴加 NaOH 没有立刻出现沉淀呀？")
    monkeypatch.setattr(agent_feynman, "_generate_next_question", lambda convo, subj: "那酸消耗完之后呢？")
    monkeypatch.setattr(
        agent_feynman,
        "_evaluate",
        lambda convo: {"understood": "understood", "weak_points": [], "confidence": 0.9, "topic": "反应顺序"},
    )

    # 1. start 返回无剧透原题上下文（不含 correct_answer）
    r_start = client.post("/api/feynman/start", json={"source_table": "mistakes", "source_id": mid})
    assert r_start.status_code == 200
    sb = r_start.get_json()
    assert sb["source_context"]["subject"] == "科学"
    assert "沉淀质量先不变后上升" in sb["source_context"]["question"]
    assert "correct_answer" not in sb["source_context"]
    sid = sb["session_id"]

    # 2. GET /api/feynman/<id> 也完整透传 source_context
    r_get = client.get(f"/api/feynman/{sid}")
    assert r_get.status_code == 200
    assert "沉淀质量先不变后上升" in r_get.get_json()["source_context"]["question"]

    # 3. 讲一轮并主动结束 -> 自动回写今日 curated_items 为 completed
    assert client.post(f"/api/feynman/{sid}/turn", json={"student_answer": "因为酸碱中和优先于沉淀反应"}).status_code == 200
    r_fin = client.post(f"/api/feynman/{sid}/finish")
    assert r_fin.status_code == 200
    assert r_fin.get_json()["finished"] is True

    cur_after = client.get("/api/curator/today").get_json()["items"]
    assert cur_after[0]["status"] == "completed"


def test_llm_chat_disable_thinking_and_400_fallback(monkeypatch):
    import llm as llm_mod

    c = llm_mod.LLMClient()
    c.api_key = "test-key"
    c.base_url = "https://example.invalid/v1"
    c.model = "qwen3.8-max"

    seen_payloads: list[dict] = []

    class FakeResp:
        def __init__(self, status_code: int, body: dict):
            self.status_code = status_code
            self._body = body
            self.headers = {}
            self.text = str(body)

        def json(self):
            return self._body

        def raise_for_status(self):
            if self.status_code >= 400:
                import httpx
                req = httpx.Request("POST", "https://example.invalid/v1/chat/completions")
                resp = httpx.Response(self.status_code, request=req, text=self.text)
                raise httpx.HTTPStatusError("err", request=req, response=resp)

    class FakeClient:
        def post(self, url, json, headers, timeout):
            seen_payloads.append(dict(json))
            # 第一次带 enable_thinking 时模拟第三方网关返回 400，验证自动去参重试
            if len(seen_payloads) == 1:
                return FakeResp(400, {"error": "unknown field enable_thinking"})
            return FakeResp(200, {"choices": [{"message": {"content": "直接回答"}}]})

    monkeypatch.setattr(c, "_get_http_client", lambda: FakeClient())
    out = c.chat([{"role": "user", "content": "hi"}], disable_thinking=True)
    assert out == "直接回答"
    assert len(seen_payloads) == 2
    assert seen_payloads[0].get("enable_thinking") is False
    assert "enable_thinking" not in seen_payloads[1]


def test_desk_rtc_signaling_lifecycle_and_privacy(client, helpers):
    """Build 54: WebRTC 局域网 P2P 信令握手、增量 ICE、角色隔离与隐屏即清空."""
    helpers.register_student(client, username="rtc_signal_kid")
    sess = client.post("/api/desk/sessions", json={}).get_json()
    sid = sess["session_id"]
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"], "client": "ios-app"}).get_json()
    cam_tok = pair["camera_token"]
    cam_hdr = {"X-Desk-Camera-Token": cam_tok}

    # live_view 未开时拒绝发起信令
    r_closed = client.post(f"/api/desk/sessions/{sid}/rtc/signal", json={"role": "viewer", "type": "viewer_ready"})
    assert r_closed.status_code == 409

    # 开启实时画面
    r_on = client.post(f"/api/desk/sessions/{sid}/camera-settings", json={"live_view": True})
    assert r_on.status_code == 200
    assert "rtc_signal" not in r_on.get_json()

    # 摄像头 token 禁止冒充 viewer
    r_spoof = client.post(
        f"/api/desk/sessions/{sid}/rtc/signal",
        json={"role": "viewer", "type": "viewer_ready"},
        headers=cam_hdr,
    )
    assert r_spoof.status_code == 403

    # 1. Viewer 发起 viewer_ready
    r_vr = client.post(f"/api/desk/sessions/{sid}/rtc/signal", json={"role": "viewer", "type": "viewer_ready"})
    assert r_vr.status_code == 200
    epoch = r_vr.get_json()["epoch"]
    assert epoch >= 1

    # 2. Camera 感知 viewer_wanted 并上传 offer + ICE
    sig_cam = client.get(f"/api/desk/sessions/{sid}/rtc/signal?role=camera", headers=cam_hdr).get_json()
    assert sig_cam["viewer_wanted"] is True
    assert sig_cam["epoch"] == epoch

    r_off = client.post(
        f"/api/desk/sessions/{sid}/rtc/signal",
        json={"role": "camera", "type": "offer", "epoch": epoch, "sdp": "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n", "mode": "datachannel"},
        headers=cam_hdr,
    )
    assert r_off.status_code == 200
    assert r_off.get_json()["mode"] == "datachannel"

    r_cice = client.post(
        f"/api/desk/sessions/{sid}/rtc/signal",
        json={"role": "camera", "type": "ice", "epoch": epoch, "candidate": {"candidate": "candidate:1 1 UDP 2122252543 192.168.1.50 51234 typ host", "sdpMid": "0", "sdpMLineIndex": 0}},
        headers=cam_hdr,
    )
    assert r_cice.status_code == 200

    # 3. Viewer 拉取 offer + 增量 ICE，再回传 answer + ICE
    sig_v1 = client.get(f"/api/desk/sessions/{sid}/rtc/signal?role=viewer&since_ice=0").get_json()
    assert sig_v1["mode"] == "datachannel"
    assert sig_v1["offer"].startswith("v=0")
    assert len(sig_v1["remote_ice"]) == 1
    assert sig_v1["next_ice_idx"] == 1

    sig_v2 = client.get(f"/api/desk/sessions/{sid}/rtc/signal?role=viewer&since_ice=1").get_json()
    assert sig_v2["remote_ice"] == []

    r_ans = client.post(
        f"/api/desk/sessions/{sid}/rtc/signal",
        json={"role": "viewer", "type": "answer", "epoch": epoch, "sdp": "v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\n"},
    )
    assert r_ans.status_code == 200
    assert client.post(
        f"/api/desk/sessions/{sid}/rtc/signal",
        json={"role": "viewer", "type": "ice", "epoch": epoch, "candidate": {"candidate": "candidate:2 1 UDP 2122252543 192.168.1.60 54321 typ host", "sdpMid": "0", "sdpMLineIndex": 0}},
    ).status_code == 200

    sig_cam2 = client.get(f"/api/desk/sessions/{sid}/rtc/signal?role=camera&since_ice=0", headers=cam_hdr).get_json()
    assert sig_cam2["answer"].startswith("v=0")
    assert len(sig_cam2["remote_ice"]) == 1

    # 4. 关闭实时画面（专注隐屏）立即清空内存中所有 SDP/ICE
    assert client.post(f"/api/desk/sessions/{sid}/camera-settings", json={"live_view": False}).status_code == 200
    sig_after = client.get(f"/api/desk/sessions/{sid}/rtc/signal?role=viewer").get_json()
    assert sig_after["offer"] is None
    assert sig_after["answer"] is None
    assert sig_after["viewer_wanted"] is False
    assert sig_after["remote_ice"] == []


def test_desk_cam_bridge_mjpeg_stream_endpoint():
    """Build 54: 硬件摄像头桥接 _LanMjpegServer 暴露 /stream.mjpeg 持续流端点."""
    import urllib.request
    from desk_cam_bridge import _LanMjpegServer

    srv = _LanMjpegServer(host="127.0.0.1", port=0, token="testtok")
    srv.start()
    assert srv._httpd is not None
    bound_port = srv._httpd.server_port
    fake_jpg = b"\xff\xd8\xff\xe0FAKEJPEGDATA\xff\xd9"
    srv.set_frame(fake_jpg, active=True)
    mjpeg_url = f"http://127.0.0.1:{bound_port}/stream.mjpeg?token=testtok"
    try:
        with urllib.request.urlopen(mjpeg_url, timeout=3) as resp:
            ctype = resp.headers.get("Content-Type", "")
            assert "multipart/x-mixed-replace" in ctype
            assert "boundary=eduframe" in ctype
            chunk = resp.read1(256)
            assert b"--eduframe" in chunk
            assert fake_jpg in chunk
    finally:
        srv.stop()


def test_desk_live_translate_auto_page_turn_and_followup(client, helpers, monkeypatch):
    """Build 55: 桌面实时翻译、翻页自动防抖门控（移动中/未翻页零模型调用）、局部裁段与追问."""
    import routes.desk as desk_routes

    helpers.register_student(client, username="translate_kid")
    sess = client.post("/api/desk/sessions", json={}).get_json()
    sid = sess["session_id"]

    calls: list[dict] = []

    class FakeVision:
        def configured(self):
            return True

        def translate_image(self, image_bytes, *, mode="auto", cropped=False):
            calls.append({"fn": "image", "mode": mode, "cropped": cropped, "len": len(image_bytes)})
            return {
                "legible": True,
                "detected_kind": "paper" if mode != "exam" else "exam",
                "title": "Attention Is All You Need",
                "summary": "本文提出完全基于注意力机制的 Transformer 架构。",
                "paragraphs": [
                    {
                        "en": "We propose a new simple network architecture, the Transformer.",
                        "zh": "我们提出了一种全新的简洁网络架构 Transformer。",
                    }
                ],
                "glossary": [
                    {
                        "word": "architecture",
                        "phonetic": "/ˈɑːrkɪtektʃər/",
                        "meaning": "架构；体系结构",
                        "note": "论文高频术语",
                    }
                ],
                "key_sentence": {
                    "en": "We propose a new simple network architecture, the Transformer.",
                    "structure": "主干 We propose a new architecture，the Transformer 作同位语",
                    "zh": "我们提出了一种全新的简洁网络架构 Transformer。",
                },
                "exam_tip": "注意同位语解释核心名词" if mode == "exam" else "",
            }

        def translate_text(self, text, *, mode="auto"):
            calls.append({"fn": "text", "mode": mode, "text": text})
            return {
                "legible": True,
                "detected_kind": "general",
                "title": "段落精译",
                "summary": "概括这段英文",
                "paragraphs": [{"en": text, "zh": "对应中文译文"}],
                "glossary": [],
                "key_sentence": None,
                "exam_tip": "",
            }

        def answer_translation_followup(self, question, prev_translation, *, image_bytes=None, mode="auto"):
            calls.append({"fn": "ask", "q": question, "has_img": bool(image_bytes)})
            return {
                "answer": "the Transformer 在句中作 architecture 的同位语，用来直接命名该架构。",
                "highlight_quote": "a new simple network architecture, the Transformer",
            }

    monkeypatch.setattr(desk_routes, "get_desk_vision", lambda: FakeVision())

    def _solid_jpeg(rgb: tuple[int, int, int]) -> bytes:
        img = Image.new("RGB", (640, 480), color=rgb)
        buf = BytesIO()
        img.save(buf, format="JPEG", quality=85)
        return buf.getvalue()

    page1 = _solid_jpeg((230, 230, 230))
    page2 = _solid_jpeg((60, 60, 60))

    # 1. 手动翻译第 1 页（带局部裁段）
    r1 = client.post(
        f"/api/desk/sessions/{sid}/translate",
        data={"mode": "paper", "crop_region": '{"x1":0.1,"y1":0.1,"x2":0.8,"y2":0.6}', "file": (BytesIO(page1), "p1.jpg")},
        content_type="multipart/form-data",
    )
    assert r1.status_code == 200
    b1 = r1.get_json()
    assert b1["status"] == "ok"
    assert b1["cropped"] is True
    assert b1["translation"]["title"] == "Attention Is All You Need"
    assert len(calls) == 1 and calls[0]["cropped"] is True

    # 2. 自动翻页探测同一页 -> 零模型调用直接返回 unchanged
    r_same = client.post(
        f"/api/desk/sessions/{sid}/translate",
        data={"mode": "paper", "auto": "1", "file": (BytesIO(page1), "p1.jpg")},
        content_type="multipart/form-data",
    )
    assert r_same.status_code == 200
    assert r_same.get_json()["status"] == "unchanged"
    assert len(calls) == 1

    # 3. 翻到第 2 页：首帧视为移动中 (moving，零模型调用)，静止后第 2 帧自动翻译！
    r_mov = client.post(
        f"/api/desk/sessions/{sid}/translate",
        data={"mode": "paper", "auto": "1", "file": (BytesIO(page2), "p2.jpg")},
        content_type="multipart/form-data",
    )
    assert r_mov.status_code == 200
    assert r_mov.get_json()["status"] == "moving"
    assert len(calls) == 1

    r_settled = client.post(
        f"/api/desk/sessions/{sid}/translate",
        data={"mode": "paper", "auto": "1", "file": (BytesIO(page2), "p2.jpg")},
        content_type="multipart/form-data",
    )
    assert r_settled.status_code == 200
    assert r_settled.get_json()["status"] == "ok"
    assert len(calls) == 2

    # 4. 追问当前页：自动带入内存图片与上次翻译上下文
    r_ask = client.post(
        f"/api/desk/sessions/{sid}/translate/ask",
        json={"question": "the Transformer 在句中做什么成分？", "mode": "paper"},
    )
    assert r_ask.status_code == 200
    assert "同位语" in r_ask.get_json()["answer"]
    assert calls[-1]["fn"] == "ask" and calls[-1]["has_img"] is True

    # 5. 免会话文本直译端点可用
    r_standalone = client.post("/api/desk/translate", json={"text": "Knowledge is power.", "mode": "exam"})
    assert r_standalone.status_code == 200
    assert r_standalone.get_json()["translation"]["paragraphs"][0]["zh"] == "对应中文译文"

    # 6. 暂停会话后自动清空内存翻译帧与上下文
    assert client.post(f"/api/desk/sessions/{sid}/pause", json={"paused": True}).status_code == 200
    assert client.post(f"/api/desk/sessions/{sid}/pause", json={"paused": False}).status_code == 200
    r_ask_after = client.post(
        f"/api/desk/sessions/{sid}/translate/ask",
        json={"question": "再问一句", "mode": "paper"},
    )
    assert r_ask_after.status_code == 409


def test_desk_check_work_and_verify_solution_live_frame_and_student_note(client, helpers, monkeypatch):
    """Build 55: 免开题实时作业核对(全科/手写选项如 B /局部裁题/追问联动) + verify-solution 实时帧兜底与 student_note 透传."""
    from io import BytesIO
    from PIL import Image
    import routes.desk as desk_routes

    helpers.register_student(client, username="check_work_kid")
    res = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision", "subject": "英语"})
    assert res.status_code == 201
    sid = res.get_json()["session_id"]

    vision_calls: list[dict] = []
    solver_calls: list[dict] = []

    class FakeVision:
        def configured(self):
            return True

        def check_homework_image(self, image_bytes, *, student_note="", cropped=False):
            vision_calls.append({"fn": "check", "note": student_note, "cropped": cropped, "nbytes": len(image_bytes)})
            return {
                "legible": True,
                "subject": "英语",
                "overall_summary": "第 1 题你选了 B，有 1 处动词时态线索需要再核对。",
                "items": [
                    {
                        "question_ref": "第 1 题",
                        "question_summary": "— Where is Tom? — He ___ to the library.",
                        "detected_answer": "手写 B (has been)",
                        "verdict": "incorrect",
                        "feedback": "你写了 B（has been 表示去过已回来），但题干问 Tom 现在人在哪，还没回来。",
                        "hint": "对比 has been to 与 has gone to 的区别。",
                        "correct_explanation": "正确答案选 C（has gone）。因为人此时不在现场，应用 has gone to。",
                    }
                ],
            }

        def answer_translation_followup(self, question, prev_translation, *, image_bytes=None, mode="auto"):
            vision_calls.append(
                {
                    "fn": "ask",
                    "q": question,
                    "title": (prev_translation or {}).get("title"),
                    "has_img": bool(image_bytes),
                }
            )
            return {
                "answer": "has been to 表示去过已经回来了；has gone to 表示去了还没回来，所以这里不能选 B。",
                "highlight_quote": "Where is Tom?",
            }

        def analyze_draft(self, clean_image_bytes, draft_images, problem_summary):
            vision_calls.append({"fn": "analyze_draft", "n_drafts": len(draft_images)})
            return {
                "legible": True,
                "occluded": False,
                "confidence": 0.92,
                "written_steps": ["第1题手写 B"],
                "chosen_answers": [{"question": "第1题", "answer": "B"}],
                "last_written_line": "第1题手写 B",
                "suspected_misread": False,
                "misread_detail": "",
                "stuck_region": None,
            }

    class FakeSolver:
        def configured(self):
            return True

        def verify_solution(self, *, problem_extract, blueprint, draft_analysis, student_note=""):
            solver_calls.append({"note": student_note, "steps": draft_analysis.get("written_steps")})
            return {
                "verdict": "needs_rethink",
                "feedback": "第一题选 B 偏了，注意区分 has been to 和 has gone to。",
                "first_issue_line": "第1题手写 B",
                "draft_region": None,
            }

    monkeypatch.setattr(desk_routes, "get_desk_vision", lambda: FakeVision())
    monkeypatch.setattr(desk_routes, "get_desk_solver", lambda: FakeSolver())

    img = Image.new("RGB", (640, 480), color=(240, 240, 240))
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=85)
    frame_bytes = buf.getvalue()

    # 1. 免开题会话实时核对（带手写/口述备注 + 框选单题）
    r_chk = client.post(
        f"/api/desk/sessions/{sid}/check-work",
        data={
            "student_note": "第一题我写了B",
            "crop_region": '{"x1":0.05,"y1":0.05,"x2":0.9,"y2":0.5}',
            "file": (BytesIO(frame_bytes), "hw.jpg"),
        },
        content_type="multipart/form-data",
    )
    assert r_chk.status_code == 200
    body = r_chk.get_json()
    assert body["ok"] is True
    assert body["cropped"] is True
    assert body["check"]["items"][0]["verdict"] == "incorrect"
    assert body["check"]["items"][0]["detected_answer"] == "手写 B (has been)"
    assert vision_calls[0]["note"] == "第一题我写了B"
    assert vision_calls[0]["cropped"] is True

    # 2. 紧接着追问“为什么 B 不对？”自动复用刚核对的上下文与画面
    r_ask = client.post(
        f"/api/desk/sessions/{sid}/translate/ask",
        json={"question": "为什么 B 不对？", "mode": "exam"},
    )
    assert r_ask.status_code == 200
    assert "has gone to" in r_ask.get_json()["answer"]
    assert vision_calls[-1]["fn"] == "ask"
    assert vision_calls[-1]["has_img"] is True
    assert "作业核对" in (vision_calls[-1]["title"] or "")

    # 3. 免会话单机核对端点同样可用
    r_solo = client.post(
        "/api/desk/check-work",
        data={"student_note": "第一题选B", "file": (BytesIO(frame_bytes), "solo.jpg")},
        content_type="multipart/form-data",
    )
    assert r_solo.status_code == 200
    assert r_solo.get_json()["check"]["subject"] == "英语"

    # 4. 已有旧流程 verify-solution：即使没有 draft_frames，也能用 live_frame + student_note 兜底核对（不再误报“还没看到草稿图”）
    from desk_store import desk_store

    assert desk_store.set_live_frame(sid, frame_bytes) is not None
    r_prob = client.post(
        f"/api/desk/sessions/{sid}/problem",
        json={"label": "英语单选第1题", "preset": "standard", "subject": "英语"},
    )
    assert r_prob.status_code == 200

    r_verify = client.post(
        f"/api/desk/sessions/{sid}/verify-solution",
        json={"student_note": "第一题我写了B"},
    )
    assert r_verify.status_code == 200
    vb = r_verify.get_json()
    assert vb["verdict"] == "needs_rethink"
    assert "has gone to" in vb["feedback"]
    assert solver_calls[-1]["note"] == "第一题我写了B"
    assert any(c["fn"] == "analyze_draft" and c["n_drafts"] == 1 for c in vision_calls)


def test_desk_auto_check_motion_gate_and_save_mistake(client, helpers, monkeypatch):
    """Build 56: 写完自动检（光照不变局部笔迹门控 writing/unchanged/ok）+ 核对错题一键收入错题本（含题目图）."""
    from io import BytesIO
    from PIL import Image, ImageDraw
    import routes.desk as desk_routes
    from desk_models import compute_frame_fingerprint, fingerprint_local_diff

    def _paper_jpeg(bg: int, draw_ink: bool = False) -> bytes:
        img = Image.new("RGB", (640, 480), color=(bg, bg, bg))
        if draw_ink:
            d = ImageDraw.Draw(img)
            # 模拟纸面局部新写下的手写选项与横线（约占画面 6%）
            d.rectangle([120, 120, 260, 220], fill=(25, 25, 25))
        buf = BytesIO()
        img.save(buf, format="JPEG", quality=88)
        return buf.getvalue()

    blank_day = _paper_jpeg(220, draw_ink=False)
    blank_bright = _paper_jpeg(245, draw_ink=False)
    written_page = _paper_jpeg(220, draw_ink=True)

    # 1. 光照整体变化 +25 -> 局部笔迹差异接近 0；写下局部笔迹 -> 局部差异显著
    fp_day = compute_frame_fingerprint(blank_day)
    fp_bright = compute_frame_fingerprint(blank_bright)
    fp_written = compute_frame_fingerprint(written_page)
    assert fingerprint_local_diff(fp_day, fp_bright) < 2.0
    assert fingerprint_local_diff(fp_day, fp_written) > 40.0

    helpers.register_student(client, username="autocheck_kid")
    sid = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()["session_id"]

    calls: list[int] = []

    class FakeVision:
        def configured(self):
            return True

        def check_homework_image(self, image_bytes, *, student_note="", cropped=False):
            calls.append(len(image_bytes))
            return {
                "legible": True,
                "subject": "英语",
                "overall_summary": "第 1 题选 B 有误。",
                "items": [
                    {
                        "question_ref": "第 1 题",
                        "question_summary": "He ___ to Beijing twice.",
                        "detected_answer": "手写 B",
                        "verdict": "incorrect",
                        "feedback": "此处应表示去过两次已回来。",
                        "hint": "留意 twice 对应的完成时短语。",
                        "correct_explanation": "选 has been to。",
                    }
                ],
            }

    monkeypatch.setattr(desk_routes, "get_desk_vision", lambda: FakeVision())

    # 2. 首次手动核对建立基线
    r0 = client.post(
        f"/api/desk/sessions/{sid}/check-work",
        data={"file": (BytesIO(blank_day), "p0.jpg")},
        content_type="multipart/form-data",
    )
    assert r0.status_code == 200
    assert r0.get_json()["status"] == "ok"
    assert len(calls) == 1

    # 3. 仅台灯变亮，未添新笔迹 -> auto=1 返回 unchanged，零模型调用
    r_same = client.post(
        f"/api/desk/sessions/{sid}/check-work",
        data={"auto": "1", "file": (BytesIO(blank_bright), "p1.jpg")},
        content_type="multipart/form-data",
    )
    assert r_same.status_code == 200
    assert r_same.get_json()["status"] == "unchanged"
    assert len(calls) == 1

    # 4. 纸面新出现笔迹：首帧判定 writing（零调用），停笔静止后第 2 帧自动触发核对！
    r_w1 = client.post(
        f"/api/desk/sessions/{sid}/check-work",
        data={"auto": "1", "file": (BytesIO(written_page), "p2.jpg")},
        content_type="multipart/form-data",
    )
    assert r_w1.status_code == 200
    assert r_w1.get_json()["status"] == "writing"
    assert len(calls) == 1

    r_w2 = client.post(
        f"/api/desk/sessions/{sid}/check-work",
        data={"auto": "1", "file": (BytesIO(written_page), "p3.jpg")},
        content_type="multipart/form-data",
    )
    assert r_w2.status_code == 200
    assert r_w2.get_json()["status"] == "ok"
    assert len(calls) == 2

    # 5. 一键收入错题本（自动携带刚核对的画面并落库 mistakes）
    r_save = client.post(
        f"/api/desk/sessions/{sid}/check-work/save-mistake",
        json={
            "subject": "英语",
            "question_ref": "第 1 题",
            "question_summary": "He ___ to Beijing twice.",
            "detected_answer": "手写 B",
            "feedback": "此处应表示去过两次已回来。",
            "hint": "留意 twice 对应的完成时短语。",
            "correct_explanation": "选 has been to。",
            "include_image": True,
        },
    )
    assert r_save.status_code == 201
    sb = r_save.get_json()
    assert sb["ok"] is True
    assert sb["mistake_id"] > 0
    assert sb["has_image"] is True

    # 空内容校验返回 400
    r_bad = client.post("/api/desk/check-work/save-mistake", json={"subject": "英语"})
    assert r_bad.status_code == 400


def test_desk_vocab_crud_dedup_and_tenant_isolation(client, helpers):
    """Build 58: 桌面伴读生词本 CRUD、按词形去重累次、掌握状态切换与严格租户隔离."""
    helpers.register_student(client, username="vocab_kid_a")

    # 1. 空字段返回 400
    assert client.post("/api/desk/vocab", json={"word": "scale"}).status_code == 400

    # 2. 首次收藏返回 201
    r1 = client.post(
        "/api/desk/vocab",
        json={
            "word": "Architecture",
            "phonetic": "/ˈɑːrkɪtektʃər/",
            "meaning": "架构；体系结构",
            "note": "论文高频术语",
            "source_title": "Attention Is All You Need",
            "mode": "paper",
        },
    )
    assert r1.status_code == 201
    b1 = r1.get_json()
    assert b1["ok"] is True and b1["existed"] is False
    vid = b1["item"]["id"]
    assert b1["item"]["seen_count"] == 1
    assert b1["item"]["mastered"] is False

    # 3. 标记已掌握 -> active_count=0, mastered_count=1
    rp = client.patch(f"/api/desk/vocab/{vid}", json={"mastered": True})
    assert rp.status_code == 200
    assert rp.get_json()["item"]["mastered"] is True

    gl_active = client.get("/api/desk/vocab?status=active").get_json()
    assert gl_active["active_count"] == 0 and gl_active["mastered_count"] == 1
    assert gl_active["items"] == []

    # 4. 换大小写再次收藏同一词 -> 去重累加 seen_count=2 并恢复待复习 (mastered=False)
    r2 = client.post(
        "/api/desk/vocab",
        json={"word": "architecture", "meaning": "网络架构"},
    )
    assert r2.status_code == 200
    b2 = r2.get_json()
    assert b2["existed"] is True
    assert b2["item"]["id"] == vid
    assert b2["item"]["seen_count"] == 2
    assert b2["item"]["mastered"] is False
    assert b2["item"]["phonetic"] == "/ˈɑːrkɪtektʃər/"

    # 5. 跨账号租户隔离：另一位学生不可见、不可修改、不可删除
    helpers.register_student(client, username="vocab_kid_b")
    assert client.get("/api/desk/vocab?status=all").get_json()["items"] == []
    assert client.patch(f"/api/desk/vocab/{vid}", json={"mastered": True}).status_code == 404
    assert client.delete(f"/api/desk/vocab/{vid}").status_code == 404

    # 6. 原账号删除成功
    r_login = client.post("/api/auth/login", json={"username": "vocab_kid_a", "password": "alice1234"})
    assert r_login.status_code == 200
    assert client.delete(f"/api/desk/vocab/{vid}").status_code == 200
    assert client.get("/api/desk/vocab?status=all").get_json()["items"] == []


def test_camera_status_exposes_rtc_viewer_wanted_and_updates_etag(client, helpers):
    """Build 59: camera-status 透出 rtc_viewer_wanted 并纳入 ETag，手机相机零空闲 /rtc/signal 轮询."""
    helpers.register_student(client, username="rtc_gate_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"], "client": "ios"}).get_json()
    cam_tok = pair["camera_token"]

    # 开启 live_view
    assert client.post(f"/api/desk/sessions/{sid}/camera-settings", json={"live_view": True}).status_code == 200

    # 1. 默认无 WebRTC 请求 -> rtc_viewer_wanted=False，携带 ETag 命中 304
    r1 = client.get(f"/api/desk/sessions/{sid}/camera-status", headers={"X-Desk-Camera-Token": cam_tok})
    assert r1.status_code == 200
    assert r1.get_json()["rtc_viewer_wanted"] is False
    etag1 = r1.headers.get("ETag")
    assert etag1

    r_304 = client.get(
        f"/api/desk/sessions/{sid}/camera-status",
        headers={"X-Desk-Camera-Token": cam_tok, "If-None-Match": etag1},
    )
    assert r_304.status_code == 304

    # 2. 观测台发起 viewer_ready -> ETag 立刻变更，camera-status 返回 200 且 rtc_viewer_wanted=True
    r_sig = client.post(f"/api/desk/sessions/{sid}/rtc/signal", json={"role": "viewer", "type": "viewer_ready"})
    assert r_sig.status_code == 200

    r2 = client.get(
        f"/api/desk/sessions/{sid}/camera-status",
        headers={"X-Desk-Camera-Token": cam_tok, "If-None-Match": etag1},
    )
    assert r2.status_code == 200
    assert r2.get_json()["rtc_viewer_wanted"] is True
    assert r2.headers.get("ETag") != etag1


def test_build61_clean_frame_translate_standalone_mistake_photo_and_vocab_search(client, helpers, monkeypatch):
    """Build 61: clean 帧翻译 owner_id 修复、单机核对存错题带原图、生词检索与全科打印筛选."""
    import base64
    from io import BytesIO
    from PIL import Image
    import routes.desk as desk_routes

    helpers.register_student(client, username="b61_kid")

    # 构造一张 64x64 真实 JPEG
    img = Image.new("RGB", (64, 64), (245, 245, 240))
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=85)
    jpeg_bytes = buf.getvalue()
    jpeg_b64 = "data:image/jpeg;base64," + base64.b64encode(jpeg_bytes).decode("ascii")

    # 1. 会话 clean 帧翻译（此前错传 s.problem.problem_id 导致永远返回 404 no_frame_available）
    class _FakeVision:
        def configured(self):
            return True

        def translate_image(self, image_bytes, *, mode="auto", cropped=False):
            assert len(image_bytes) > 50
            return {
                "legible": True,
                "detected_kind": "exam",
                "title": "Clean Frame Translation",
                "summary": "干净原题帧翻译成功",
                "paragraphs": [{"en": "Find F.", "zh": "求力 F。"}],
                "glossary": [],
                "key_sentence": None,
                "exam_tip": "",
            }

    monkeypatch.setattr(desk_routes, "get_desk_vision", lambda: _FakeVision())

    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"], "client": "ios"}).get_json()
    cam_tok = pair["camera_token"]
    assert client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "力学第18题"}).status_code == 200
    r_clean = client.post(
        f"/api/desk/sessions/{sid}/clean-frame",
        headers={"X-Desk-Camera-Token": cam_tok},
        data={"file": (BytesIO(jpeg_bytes), "clean.jpg")},
        content_type="multipart/form-data",
    )
    assert r_clean.status_code in (200, 202)
    r_tr = client.post(f"/api/desk/sessions/{sid}/translate", json={"source": "clean", "mode": "exam"})
    assert r_tr.status_code == 200, r_tr.get_json()
    assert r_tr.get_json()["translation"]["title"] == "Clean Frame Translation"

    # 2. 单机核对存错题：JSON image_b64 与 multipart file 均可保存原图，且 include_image="0" 正确禁用图片
    r_json_m = client.post(
        "/api/desk/check-work/save-mistake",
        json={
            "subject": "物理",
            "question_ref": "第18题",
            "question_summary": "求滑轮组机械效率",
            "detected_answer": "B",
            "feedback": "应选C",
            "include_image": True,
            "image_b64": jpeg_b64,
        },
    )
    assert r_json_m.status_code == 201
    assert r_json_m.get_json()["has_image"] is True

    r_form_m = client.post(
        "/api/desk/check-work/save-mistake",
        data={
            "subject": "物理",
            "question_ref": "第19题",
            "question_summary": "杠杆平衡条件",
            "detected_answer": "A",
            "feedback": "力臂画错了",
            "include_image": "1",
            "file": (BytesIO(jpeg_bytes), "mistake.jpg"),
        },
        content_type="multipart/form-data",
    )
    assert r_form_m.status_code == 201
    assert r_form_m.get_json()["has_image"] is True

    r_no_img = client.post(
        "/api/desk/check-work/save-mistake",
        data={
            "subject": "物理",
            "question_ref": "第20题",
            "question_summary": "功率计算",
            "detected_answer": "D",
            "feedback": "单位未换算",
            "include_image": "0",
            "file": (BytesIO(jpeg_bytes), "skip.jpg"),
        },
        content_type="multipart/form-data",
    )
    assert r_no_img.status_code == 201
    assert r_no_img.get_json()["has_image"] is False

    # 3. 周末重做卷元数据支持物理等全科筛选
    r_meta = client.get("/api/desk/printable-worksheet/meta?subject=物理")
    assert r_meta.status_code == 200
    assert r_meta.get_json()["count"] >= 3

    # 4. 生词本关键词搜索（忽略大小写、安全转义 % 通配符，总计数不变）
    assert client.post("/api/desk/vocab", json={"word": "Momentum", "meaning": "动量"}).status_code == 201
    assert client.post("/api/desk/vocab", json={"word": "Torque", "meaning": "力矩；转矩"}).status_code == 201
    assert client.post("/api/desk/vocab", json={"word": "100%_pure", "meaning": "百分百纯度"}).status_code == 201

    r_q1 = client.get("/api/desk/vocab?status=active&q=mom").get_json()
    assert r_q1["active_count"] == 3
    assert [it["word"] for it in r_q1["items"]] == ["Momentum"]

    r_q2 = client.get("/api/desk/vocab?status=active&q=力矩").get_json()
    assert [it["word"] for it in r_q2["items"]] == ["Torque"]

    r_q_esc = client.get("/api/desk/vocab?status=active&q=%25_").get_json()
    assert [it["word"] for it in r_q_esc["items"]] == ["100%_pure"]


def test_build62_voice_route_auto_rotate_mistake_dedup_and_vocab_srs_export(client, helpers, monkeypatch):
    """Build 62: 模型语音意图路由、AI 一键自动摆正、错题同日去重补图、生词 SRS 间隔调度与 CSV 安全导出."""
    import base64
    from io import BytesIO
    from PIL import Image
    import routes.desk as desk_routes

    helpers.register_student(client, username="b62_kid")

    img = Image.new("RGB", (64, 64), (240, 240, 235))
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=85)
    jpeg_bytes = buf.getvalue()
    jpeg_b64 = "data:image/jpeg;base64," + base64.b64encode(jpeg_bytes).decode("ascii")

    orient_answers = iter(
        [
            {"clockwise_fix_deg": 90, "confidence": "high", "reason": "文字朝左，顺时针转90度"},
            {"clockwise_fix_deg": 0, "confidence": "high", "reason": "已正向可读"},
        ]
    )

    class _FakeVision62:
        def configured(self):
            return True

        def route_voice_command(self, transcript, *, has_problem=False, has_context=False, require_wake_word=False):
            assert "第一题" in transcript
            return {
                "matched": True,
                "intent": "check_work",
                "student_note": "第一题我选B",
                "question": "",
            }

        def detect_frame_orientation(self, image_bytes):
            assert len(image_bytes) > 50
            return next(orient_answers)

    monkeypatch.setattr(desk_routes, "get_desk_vision", lambda: _FakeVision62())

    # 1. 模型结构化语音意图路由
    r_vr = client.post(
        "/api/desk/voice-route",
        json={
            "transcript": "下一笔，第一题我选B对不对",
            "has_problem": False,
            "has_context": False,
            "require_wake_word": True,
        },
    )
    assert r_vr.status_code == 200
    vr_data = r_vr.get_json()
    assert vr_data["ok"] is True
    assert vr_data["matched"] is True
    assert vr_data["intent"] == "check_work"
    assert vr_data["student_note"] == "第一题我选B"

    # 2. AI 一键自动摆正（0 -> 90，二次检测为 0 保持 90）
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"], "client": "ios"}).get_json()
    cam_tok = pair["camera_token"]
    assert (
        client.post(
            f"/api/desk/sessions/{sid}/live-frame",
            headers={"X-Desk-Camera-Token": cam_tok},
            data=jpeg_bytes,
            content_type="image/jpeg",
        ).status_code
        == 200
    )

    r_ar1 = client.post(f"/api/desk/sessions/{sid}/auto-rotate", json={})
    assert r_ar1.status_code == 200
    ar1 = r_ar1.get_json()
    assert ar1["ok"] is True and ar1["applied_delta"] == 90 and ar1["rotation"] == 90

    r_ar2 = client.post(f"/api/desk/sessions/{sid}/auto-rotate", json={})
    assert r_ar2.status_code == 200
    ar2 = r_ar2.get_json()
    assert ar2["applied_delta"] == 0 and ar2["rotation"] == 90

    # 3. 错题本同日幂等去重 + 补图
    m_payload = {
        "subject": "英语",
        "question_ref": "第1题",
        "question_summary": "时态选择",
        "detected_answer": "B",
        "feedback": "应选现在完成时 C",
    }
    rm1 = client.post("/api/desk/check-work/save-mistake", json=m_payload)
    assert rm1.status_code == 201
    m1 = rm1.get_json()
    assert m1["existed"] is False and m1["has_image"] is False

    rm2 = client.post("/api/desk/check-work/save-mistake", json={**m_payload, "image_b64": jpeg_b64})
    assert rm2.status_code == 200
    m2 = rm2.get_json()
    assert m2["existed"] is True and m2["mistake_id"] == m1["mistake_id"] and m2["has_image"] is True

    # 4. 生词本 SRS 间隔调度（good 延后 -> again 重置）+ CSV 防公式注入导出
    rv = client.post("/api/desk/vocab", json={"word": "Entropy", "meaning": "熵"})
    assert rv.status_code == 201
    vid = rv.get_json()["item"]["id"]
    assert rv.get_json()["item"]["is_due"] is True

    r_good = client.patch(f"/api/desk/vocab/{vid}", json={"review_result": "good"})
    assert r_good.status_code == 200
    g_item = r_good.get_json()["item"]
    assert g_item["interval_days"] == 3.0
    assert g_item["is_due"] is False
    assert g_item["mastered"] is False

    due_list = client.get("/api/desk/vocab?status=due").get_json()
    assert due_list["due_count"] == 0 and due_list["active_count"] == 1

    r_again = client.patch(f"/api/desk/vocab/{vid}", json={"review_result": "again"})
    assert r_again.status_code == 200
    assert r_again.get_json()["item"]["interval_days"] == 1.0
    assert r_again.get_json()["item"]["is_due"] is True

    # 注入防护验证：含前导 = 的词条导出自动加单引号前缀
    assert client.post("/api/desk/vocab", json={"word": "=SUM(A1)", "meaning": "公式测试"}).status_code == 201
    r_csv = client.get("/api/desk/vocab/export?status=all")
    assert r_csv.status_code == 200
    assert "text/csv" in (r_csv.headers.get("Content-Type") or "")
    csv_text = r_csv.data.decode("utf-8-sig")
    assert "Entropy" in csv_text
    assert "'=SUM(A1)" in csv_text








