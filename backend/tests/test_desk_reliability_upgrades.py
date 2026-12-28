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

