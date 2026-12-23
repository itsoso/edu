"""下一笔 (Desk Copilot) 完整单元测试: 权限隔离、双机配对、Qwen+Gemini 流水线、防泄题与竞态丢弃."""
from __future__ import annotations

import datetime as dt
from io import BytesIO

import pytest


@pytest.fixture(autouse=True)
def clean_desk_store():
    from desk_store import desk_store
    from desk_models import reset_desk_clients

    desk_store.clear_all()
    reset_desk_clients()
    yield
    desk_store.clear_all()
    reset_desk_clients()


def _create_student_and_session(client, helpers, username="liyan", mode="A_timer"):
    student = helpers.register_student(client, username=username)
    resp = client.post(
        "/api/desk/sessions",
        json={"experiment_mode": mode, "sleep_guard_enabled": True, "sleep_guard_hour": 22},
    )
    assert resp.status_code == 201, resp.get_json()
    return student, resp.get_json()


def test_student_only_and_multi_tenant_isolation(client, helpers):
    student = helpers.register_student(client, username="alice")
    sess = client.post("/api/desk/sessions", json={}).get_json()
    sid = sess["session_id"]

    # 家长无法创建或读取实时伴学会话 (隐私边界)
    helpers.logout(client)
    resp = helpers.register_parent(client, student["join_code"], username="dad")
    assert resp.status_code == 200
    assert client.post("/api/desk/sessions", json={}).status_code == 403
    assert client.get(f"/api/desk/sessions/{sid}").status_code == 403
    assert client.get("/api/desk/logs").status_code == 403

    # 另一名学生无法读取或操作 alice 的会话
    helpers.logout(client)
    helpers.register_student(client, username="bob")
    assert client.get(f"/api/desk/sessions/{sid}").status_code == 404
    assert client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第1题"}).status_code == 404
    assert client.post("/api/desk/hint", json={"session_id": sid}).status_code == 404


def test_pairing_code_single_use_and_revoked_on_end(client, helpers):
    _, sess = _create_student_and_session(client, helpers)
    sid = sess["session_id"]
    code = sess["pair_code"]
    assert code and len(code) == 6

    # 模拟未登录的 iPhone 相机消费一次性配对码
    pair_resp = client.post("/api/desk/pair", json={"code": code, "client": "ios-native"})
    assert pair_resp.status_code == 200
    paired = pair_resp.get_json()
    assert paired["session_id"] == sid
    cam_token = paired["camera_token"]
    assert cam_token

    # 配对码一次性作废, 不能二次复用
    assert client.post("/api/desk/pair", json={"code": code}).status_code == 404

    # 凭 camera_token 可访问相机状态
    status_resp = client.get(
        f"/api/desk/sessions/{sid}/camera-status",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert status_resp.status_code == 200

    # 结束会话后, camera_token 立即失效
    assert client.post(f"/api/desk/sessions/{sid}/end").status_code == 200
    assert (
        client.get(
            f"/api/desk/sessions/{sid}/camera-status",
            headers={"X-Desk-Camera-Token": cam_token},
        ).status_code
        == 401
    )


def test_t0_qwen_vision_and_gemini_presolve_never_leaks_blueprint(client, helpers, monkeypatch):
    import routes.desk as desk_route

    _, sess = _create_student_and_session(client, helpers)
    sid = sess["session_id"]
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"]}).get_json()
    cam_token = pair["camera_token"]

    submitted = {}

    def fake_submit(fn, *args, **kwargs):
        submitted["fn"] = fn
        submitted["args"] = args
        submitted["kwargs"] = kwargs

    monkeypatch.setattr(desk_route, "bg_submit", fake_submit)

    class FakeQwenVision:
        model = "qwen3.6-plus"

        def configured(self):
            return True

        def extract_problem(self, clean_bytes, problem_label=""):
            assert clean_bytes == b"clean-jpg-bytes"
            return {
                "legible": True,
                "confidence": 0.95,
                "unclear_parts": [],
                "subject": "数学",
                "topic_tag": "二次函数最值",
                "difficulty_tier": "standard",
                "problem_text": "已知 y = x^2 - 6x + 5, 当 0 <= x <= 2 时求 y 的最小值。",
                "given_conditions": ["y = x^2 - 6x + 5", "0 <= x <= 2"],
                "target_question": "求 y 的最小值",
                "diagram_topology": "开口向上抛物线",
                "condition_regions": [{"label": "0 <= x <= 2", "bbox": [0.4, 0.1, 0.7, 0.2]}],
            }

    class FakeGeminiSolver:
        model = "gemini-4-neon"
        hint_model = "gemini-4-hydrogen"
        protocol = "openai"

        def configured(self):
            return True

        def presolve_blueprint(self, extract):
            assert extract["topic_tag"] == "二次函数最值"
            return {
                "solvable": True,
                "internal_solution": "配方 y=(x-3)^2-4, 区间 [0,2] 在对称轴左侧单调递减, 最小值 y(2)=-3",
                "final_answer_tokens": ["-3", "y(2)=-3"],
                "forbidden_constructions": [],
                "key_conditions": ["0 <= x <= 2"],
                "common_traps": ["直接取顶点 x=3"],
                "socratic_checkpoints": [],
                "transfer_prompt": "次日变式：若 4 <= x <= 6，先画出位置再写最小值。",
            }

    monkeypatch.setattr(desk_route, "get_desk_vision", lambda: FakeQwenVision())
    monkeypatch.setattr(desk_route, "get_desk_solver", lambda: FakeGeminiSolver())

    # 相机定格干净原题帧 (T0)
    up = client.post(
        f"/api/desk/sessions/{sid}/clean-frame",
        data={"file": (BytesIO(b"clean-jpg-bytes"), "clean.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert up.status_code == 202
    assert submitted["fn"].__name__ == "_run_t0_presolve_bg"

    # 执行后台 T0 预解任务
    submitted["fn"](*submitted["args"], **submitted["kwargs"])

    # 获取会话状态: 必须显示 blueprint_status=ready, 但严禁泄露 internal_solution 或 final_answer_tokens!
    state = client.get(f"/api/desk/sessions/{sid}").get_json()
    prob = state["problem"]
    assert prob["blueprint_status"] == "ready"
    assert prob["has_clean_frame"] is True
    assert prob["problem_extract"]["topic_tag"] == "二次函数最值"
    raw_json = str(state)
    assert "internal_solution" not in raw_json
    assert "final_answer_tokens" not in raw_json
    assert "y(2)=-3" not in raw_json

    # 学生本人可以拉取内存干净原图
    img_resp = client.get(f"/api/desk/sessions/{sid}/clean-frame")
    assert img_resp.status_code == 200
    assert img_resp.data == b"clean-jpg-bytes"


def test_tn_hint_pipeline_max_two_and_anti_spoiler_guard(client, helpers, monkeypatch):
    import routes.desk as desk_route
    from desk_store import desk_store

    _, sess = _create_student_and_session(client, helpers)
    sid = sess["session_id"]
    p_resp = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 22 题", "preset": "challenge"})
    pid = p_resp.get_json()["problem"]["problem_id"]

    # 直接写入干净图 + 预解蓝图 + 草稿图
    s_obj = desk_store.get_session_for_student(sid, 1)
    desk_store.set_clean_frame(s_obj, b"clean-img")
    desk_store.update_problem_extract(
        sid,
        pid,
        {
            "topic_tag": "相似三角形",
            "problem_text": "DE // BC, AD:DB=2:1, S_DBCE=20, 求 S_ADE",
            "given_conditions": ["DE // BC", "AD:DB=2:1", "S_DBCE=20"],
            "target_question": "求 S_ADE",
            "condition_regions": [{"label": "AD:DB=2:1", "bbox": [0.1, 0.2, 0.4, 0.3]}],
            "legible": True,
        },
    )
    desk_store.update_blueprint(
        sid,
        pid,
        {
            "internal_solution": "AD:AB=2:3, 面积比 4:9, 故 S_ADE=16",
            "final_answer_tokens": ["16", "选B"],
            "forbidden_constructions": ["连接OC"],
            "key_conditions": ["AD:DB=2:1"],
        },
        ok=True,
    )
    desk_store.push_draft_frame(s_obj, b"draft-1")

    class FakeQwen:
        def configured(self):
            return True

        def analyze_draft(self, **_kw):
            return {
                "legible": True,
                "occluded": False,
                "confidence": 0.92,
                "clarification_question": None,
                "written_steps": ["△ADE ~ △ABC", "AD/DB = 2/1"],
                "latest_step": "AD/DB = 2/1",
                "diagram_markings": [],
                "repeated_pattern": "重复写 AD/DB=2/1",
                "suspected_copy_or_sign_error": {"found": False, "line_ref": "", "detail": ""},
                "progress_state": "repeating",
            }

    hint_outputs = iter(
        [
            # Hint 1: 正常不剧透
            {
                "action": "ask_question",
                "question": "你写的 AD 和 DB，是两个三角形的对应边吗？",
                "reason_tag": "check_condition",
                "highlight_label": None,
                "show_clean_diagram": False,
            },
            # Hint 2: 故意泄露答案 16 -> 应被确定性防泄题拦截并降级安全模板
            {
                "action": "ask_question",
                "question": "面积比 4:9，算出来是不是等于 16？",
                "reason_tag": "switch_representation",
                "highlight_label": "AD:DB=2:1",
                "show_clean_diagram": True,
            },
        ]
    )

    class FakeGemini:
        def configured(self):
            return True

        def generate_hint(self, **_kw):
            return next(hint_outputs)

        def check_spoiler_llm(self, *_a, **_kw):
            return True, "ok"

    monkeypatch.setattr(desk_route, "get_desk_vision", lambda: FakeQwen())
    monkeypatch.setattr(desk_route, "get_desk_solver", lambda: FakeGemini())

    # 第 1 条提示
    r1 = client.post("/api/desk/hint", json={"session_id": sid, "problem_id": pid, "request_seq": 1})
    assert r1.status_code == 200
    d1 = r1.get_json()
    assert d1["action"] == "ask_question"
    assert d1["question"] == "你写的 AD 和 DB，是两个三角形的对应边吗？"
    assert d1["hints_used"] == 1
    assert d1["source"] == "gemini_solver"

    # 第 2 条提示 (泄露 16 -> 触发防泄题降级)
    r2 = client.post("/api/desk/hint", json={"session_id": sid, "problem_id": pid, "request_seq": 2})
    assert r2.status_code == 200
    d2 = r2.get_json()
    assert d2["source"] == "fallback_guard"
    assert "16" not in d2["question"]
    assert d2["hints_used"] == 2

    # 第 3 条提示被硬上限拦截
    r3 = client.post("/api/desk/hint", json={"session_id": sid, "problem_id": pid, "request_seq": 3})
    assert r3.status_code == 409
    assert r3.get_json()["error"] == "hint_limit_reached"

    # 点“看错了”撤回第 2 条提示后, hints_used 变回 1 且记录 misread_count=1
    m_resp = client.post(f"/api/desk/sessions/{sid}/misread")
    assert m_resp.status_code == 200
    assert m_resp.get_json()["problem"]["hints_used"] == 1
    assert m_resp.get_json()["problem"]["misread_count"] == 1


def test_stale_hint_discarded_when_student_writes_new_stroke_mid_flight(client, helpers, monkeypatch):
    import routes.desk as desk_route
    from desk_store import desk_store

    _, sess = _create_student_and_session(client, helpers)
    sid = sess["session_id"]
    pid = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 18 题"}).get_json()["problem"]["problem_id"]
    s_obj = desk_store.get_session_for_student(sid, 1)
    desk_store.push_draft_frame(s_obj, b"draft-old")

    class FakeQwen:
        def configured(self):
            return True

        def analyze_draft(self, **_kw):
            # 模拟在模型推理期间, 学生自己突然想通并落笔写了新步骤!
            desk_store.push_draft_frame(s_obj, b"draft-new", has_new_stroke=True)
            return {"legible": True, "occluded": False, "confidence": 0.9, "progress_state": "stalled"}

    class FakeGemini:
        def configured(self):
            return True

        def generate_hint(self, **_kw):
            return {"action": "ask_question", "question": "过期的提示问题？"}

        def check_spoiler_llm(self, *_a, **_kw):
            return True, "ok"

    monkeypatch.setattr(desk_route, "get_desk_vision", lambda: FakeQwen())
    monkeypatch.setattr(desk_route, "get_desk_solver", lambda: FakeGemini())

    resp = client.post("/api/desk/hint", json={"session_id": sid, "problem_id": pid, "request_seq": 1})
    assert resp.status_code == 409
    assert resp.get_json()["action"] == "stale_discarded"
    # 确认没有记入 hints_used
    assert client.get(f"/api/desk/sessions/{sid}").get_json()["problem"]["hints_used"] == 0


def test_pause_wipes_draft_frames_and_near_done_holds(client, helpers, monkeypatch):
    import routes.desk as desk_route
    from desk_store import desk_store

    _, sess = _create_student_and_session(client, helpers)
    sid = sess["session_id"]
    pid = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 19 题"}).get_json()["problem"]["problem_id"]
    s_obj = desk_store.get_session_for_student(sid, 1)
    desk_store.push_draft_frame(s_obj, b"draft-a")
    assert desk_store.get_session_for_student(sid, 1).problem.draft_frame_count == 1

    # 暂停必须立刻清空草稿帧
    p_resp = client.post(f"/api/desk/sessions/{sid}/pause", json={"paused": True})
    assert p_resp.status_code == 200
    assert desk_store.get_session_for_student(sid, 1).problem.draft_frame_count == 0
    assert client.get(f"/api/desk/sessions/{sid}/draft-frame").status_code == 404

    # 恢复后测试 near_done -> hold
    client.post(f"/api/desk/sessions/{sid}/pause", json={"paused": False})
    desk_store.push_draft_frame(s_obj, b"draft-almost-done")

    class FakeQwen:
        def configured(self):
            return True

        def analyze_draft(self, **_kw):
            return {"legible": True, "occluded": False, "confidence": 0.95, "progress_state": "near_done"}

    class FakeGemini:
        def configured(self):
            return True

    monkeypatch.setattr(desk_route, "get_desk_vision", lambda: FakeQwen())
    monkeypatch.setattr(desk_route, "get_desk_solver", lambda: FakeGemini())

    r = client.post("/api/desk/hint", json={"session_id": sid, "problem_id": pid, "request_seq": 1})
    assert r.status_code == 200
    assert r.get_json()["action"] == "hold"
    assert r.get_json()["hints_used"] == 0


def test_observation_rules_occlusion_cooldown_and_sleep_guard():
    from desk_store import desk_store

    s = desk_store.create_session(owner_user_id=99, experiment_mode="B_vision", sleep_guard_enabled=True, sleep_guard_hour=22)
    s = desk_store.start_problem(s.session_id, 99, label="压轴23", preset="challenge")  # 6m early, 14m late
    t0 = s.problem.started_at
    daytime = dt.datetime(2026, 12, 21, 20, 30)
    nighttime = dt.datetime(2026, 12, 21, 22, 15)

    # 1. 前 6 分钟保护期不打扰
    assert desk_store.record_observation(s, "idle_tick", now_ts=t0 + 240, now_dt=daytime)["action"] == "protect"

    # 2. 手部遮挡冻结计时与判断
    assert desk_store.record_observation(s, "hand_occluded", now_ts=t0 + 250, now_dt=daytime)["action"] == "freeze"
    assert desk_store.record_observation(s, "idle_tick", now_ts=t0 + 600, now_dt=daytime)["action"] == "freeze"
    # 恢复可见时, 遮挡期间的 350 秒不计入有效答题时间!
    desk_store.record_observation(s, "visible", now_ts=t0 + 600, now_dt=daytime)
    s_latest = desk_store.get_session_for_student(s.session_id, 99)
    assert int(s_latest.effective_elapsed_sec(t0 + 600)) == 250

    # 3. 到达第 6.5 分钟且近 3 分钟无进展 -> 触发首次邀请
    out = desk_store.record_observation(s, "idle_tick", now_ts=t0 + 750, now_dt=daytime)  # elapsed = 400s (>360s)
    assert out == {"action": "invite", "kind": "hint_invite"}

    # 4. 选择继续 -> 冷却期安静
    desk_store.dismiss_invite(s.session_id, 99)
    assert desk_store.record_observation(s, "idle_tick", now_ts=t0 + 800, now_dt=daytime)["action"] == "quiet"

    # 5. 22:15 睡眠守护模式: 原本 14 分钟的压轴题自动收紧到 9 分钟 (540s) 提醒收尾!
    out_night = desk_store.record_observation(s, "idle_tick", now_ts=t0 + 910, now_dt=nighttime)  # elapsed = 560s (>540s)
    assert out_night == {"action": "invite", "kind": "time_check"}


def test_finish_problem_explicit_save_to_mistakes_and_transfer_check(client, helpers):
    from desk_store import desk_store

    _, sess = _create_student_and_session(client, helpers, mode="B_vision")
    sid = sess["session_id"]
    pid = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 23 题"}).get_json()["problem"]["problem_id"]
    s_obj = desk_store.get_session_for_student(sid, 1)
    desk_store.set_clean_frame(s_obj, b"img-data")
    desk_store.update_problem_extract(
        sid, pid, {"topic_tag": "圆与相似", "problem_text": "圆 O 切线证明题", "legible": True}
    )

    # 1. 不勾选 save_to_mistakes 时绝不自动写入错题本
    r_no = client.post(
        f"/api/desk/sessions/{sid}/finish-problem",
        json={"parked": False, "save_to_mistakes": False},
    )
    assert r_no.status_code == 200
    assert r_no.get_json()["saved_mistake_id"] is None
    assert client.get("/api/mistakes").get_json() == []
    # 结束后原图立刻从内存清空
    assert client.get(f"/api/desk/sessions/{sid}/clean-frame").status_code == 404

    # 2. 第二题显式勾选“收进错题本”, 写入学生自写的卡点但绝不填答案
    pid2 = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 24 题"}).get_json()["problem"]["problem_id"]
    desk_store.update_problem_extract(
        sid, pid2, {"topic_tag": "二次函数动点", "problem_text": "求三角形最大面积", "legible": True}
    )
    r_yes = client.post(
        f"/api/desk/sessions/{sid}/finish-problem",
        json={
            "parked": True,
            "park_note": "我已知道设点坐标，还没弄懂怎样用铅垂高表示面积。",
            "save_to_mistakes": True,
        },
    )
    assert r_yes.status_code == 200
    log_id = r_yes.get_json()["log_id"]
    mid = r_yes.get_json()["saved_mistake_id"]
    assert mid is not None

    mistakes = client.get("/api/mistakes").get_json()
    assert len(mistakes) == 1
    assert mistakes[0]["id"] == mid
    assert mistakes[0]["correct_answer"] == ""
    assert mistakes[0]["solution_steps"] == ""
    assert "铅垂高" in mistakes[0]["wrong_answer"]

    # 3. 次日迁移检验打卡
    t_resp = client.patch(f"/api/desk/logs/{log_id}/transfer", json={"transfer_status": "step1_ok"})
    assert t_resp.status_code == 200
    logs = client.get("/api/desk/logs").get_json()
    assert len(logs) == 2
    assert logs[0]["transfer_status"] == "step1_ok"

    # 4. 两周 A/B 实验汇总统计接口
    stats = client.get("/api/desk/stats?days=14").get_json()
    assert stats["overall"]["count"] == 2
    assert stats["B_vision"]["count"] == 2
    assert stats["B_vision"]["parked_count"] == 1
    assert stats["B_vision"]["transfer_checked"] == 1
    assert stats["B_vision"]["transfer_pass_rate"] == 1.0
    assert stats["A_timer"]["count"] == 0


def test_draft_preanalyze_cache_hit_and_copy_slip_nudge(client, helpers, monkeypatch):
    import routes.desk as desk_route
    from desk_store import desk_store

    _, sess = _create_student_and_session(client, helpers, mode="B_vision")
    sid = sess["session_id"]
    pid = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 20 题"}).get_json()["problem"]["problem_id"]

    # 模拟已答题 3 分钟 (超过 2 分钟前置抄错提醒门槛)
    desk_store.set_problem_elapsed_for_test(sid, 1, 180.0)

    submitted = []
    monkeypatch.setattr(desk_route, "bg_submit", lambda fn, *a, **kw: submitted.append((fn, a, kw)))

    vision_calls = {"count": 0}

    class FakeQwen:
        def configured(self):
            return True

        def analyze_draft(self, **_kw):
            vision_calls["count"] += 1
            return {
                "legible": True,
                "occluded": False,
                "confidence": 0.94,
                "clarification_question": None,
                "written_steps": ["y = x^2 + 6x + 5"],
                "latest_step": "y = x^2 + 6x + 5",
                "diagram_markings": [],
                "repeated_pattern": None,
                "suspected_copy_or_sign_error": {
                    "found": True,
                    "line_ref": "第 1 行",
                    "detail": "负号抄成正号",
                },
                "progress_state": "stalled",
            }

    class FakeGemini:
        def configured(self):
            return True

        def generate_hint(self, **_kw):
            return {"action": "ask_question", "question": "对照题干核查一下第 1 行的符号？", "reason_tag": "check_sign"}

        def check_spoiler_llm(self, *_a, **_kw):
            return True, "ok"

    monkeypatch.setattr(desk_route, "get_desk_vision", lambda: FakeQwen())
    monkeypatch.setattr(desk_route, "get_desk_solver", lambda: FakeGemini())

    # 上传草稿帧应触发后台预分析任务
    up = client.post(
        f"/api/desk/sessions/{sid}/draft-frame",
        data={"file": (BytesIO(b"draft-jpeg-bytes"), "draft.jpg")},
        content_type="multipart/form-data",
    )
    assert up.status_code == 200
    assert up.get_json()["preanalyze_queued"] is True
    assert len(submitted) == 1

    # 拉取内存草稿预览帧用于“看错了”框选
    df_resp = client.get(f"/api/desk/sessions/{sid}/draft-frame")
    assert df_resp.status_code == 200
    assert df_resp.data == b"draft-jpeg-bytes"

    # 运行后台预分析 -> 缓存命中 + 触发 copy_slip 轻提醒
    fn, args, kwargs = submitted[0]
    fn(*args, **kwargs)
    assert vision_calls["count"] == 1

    st = client.get(f"/api/desk/sessions/{sid}").get_json()
    assert st["problem"]["draft_analysis_warm"] is True
    assert st["problem"]["pending_invite"]["kind"] == "copy_slip"
    assert "第 1 行" in st["problem"]["pending_invite"]["message"]

    # 学生点击提示 -> 直接命中缓存 (vision_calls 保持为 1, 零视觉等待!)
    h_resp = client.post("/api/desk/hint", json={"session_id": sid, "problem_id": pid, "request_seq": 1})
    assert h_resp.status_code == 200
    hd = h_resp.get_json()
    assert hd["vision_cache_hit"] is True
    assert vision_calls["count"] == 1

    # 学生点“看错了”并框选 focus_region 重读 -> 绕过缓存强制调用 Qwen 放大重读
    client.post(f"/api/desk/sessions/{sid}/misread")
    h2_resp = client.post(
        "/api/desk/hint",
        json={
            "session_id": sid,
            "problem_id": pid,
            "request_seq": 2,
            "focus_region": {"x1": 0.1, "y1": 0.2, "x2": 0.6, "y2": 0.5},
        },
    )
    assert h2_resp.status_code == 200
    assert h2_resp.get_json()["vision_cache_hit"] is False
    assert vision_calls["count"] == 2


def test_multi_worker_shared_ram_store(tmp_path):
    """验证两个独立 DeskSessionStore 实例 (模拟 Gunicorn 多 Worker) 共享同一 tmpfs SQLite."""
    from desk_store import DeskSessionStore

    shared_db = tmp_path / "shared_shm_desk.db"
    worker1 = DeskSessionStore(db_path=shared_db)
    worker2 = DeskSessionStore(db_path=shared_db)

    # Worker 1 (iPad) 创建会话并拿到一次性配对码
    s1 = worker1.create_session(owner_user_id=7, experiment_mode="B_vision")
    v_init = worker1.get_state_version(s1.session_id, 7)[0]

    # Worker 2 (iPhone) 消费一次性配对码 -> Worker 1 立刻不能重复消费, 且 state_version 递增
    paired = worker2.pair_camera(s1.pair_code, client_kind="ios-native")
    assert paired is not None
    assert paired["session_id"] == s1.session_id
    assert worker1.pair_camera(s1.pair_code) is None

    v_after_pair, ev_type, st = worker1.get_state_version(s1.session_id, 7)
    assert v_after_pair > v_init
    assert ev_type == "camera_paired"
    assert st["camera_connected"] is True

    # Worker 2 定格干净原题帧 -> Worker 1 直接读到同一帧字节
    s_cam = worker2.verify_camera_token(s1.session_id, paired["camera_token"])
    assert s_cam is not None
    worker2.set_clean_frame(s_cam, b"cross-worker-clean-frame")
    assert worker1.get_clean_frame_bytes(s1.session_id, 7) == b"cross-worker-clean-frame"

    # Worker 1 结束会话 -> Worker 2 的 camera_token 立刻失效且帧已删除
    assert worker1.end_session(s1.session_id, 7) is True
    assert worker2.verify_camera_token(s1.session_id, paired["camera_token"]) is None
    assert worker2.get_clean_frame_bytes(s1.session_id, 7) is None


def test_active_session_resume_and_remote_camera_shutter(client, helpers):
    # 尚未开会话时 active 返回 null
    helpers.register_student(client, username="resume_kid")
    assert client.get("/api/desk/sessions/active").get_json() == {"session": None}

    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"]}).get_json()
    cam_token = pair["camera_token"]

    # 刷新 iPad 后通过 /active 恢复原会话
    resumed = client.get("/api/desk/sessions/active").get_json()["session"]
    assert resumed is not None
    assert resumed["session_id"] == sid
    assert resumed["camera_connected"] is True

    # iPad 发送远程快门指令 (capture_clean) -> iPhone 在 camera-status 中立即收到
    cmd_resp = client.post(f"/api/desk/sessions/{sid}/camera-command", json={"action": "capture_clean"})
    assert cmd_resp.status_code == 200
    cmd_id = cmd_resp.get_json()["command"]["id"]

    st1 = client.get(
        f"/api/desk/sessions/{sid}/camera-status",
        headers={"X-Desk-Camera-Token": cam_token},
    ).get_json()
    assert st1["pending_command"]["id"] == cmd_id
    assert st1["pending_command"]["action"] == "capture_clean"

    # iPhone ack_cmd_id 后指令消费清空，不重复执行
    st2 = client.get(
        f"/api/desk/sessions/{sid}/camera-status?ack_cmd_id={cmd_id}",
        headers={"X-Desk-Camera-Token": cam_token},
    ).get_json()
    assert st2["pending_command"] is None

    # 非法动作被 400 拒绝
    assert client.post(f"/api/desk/sessions/{sid}/camera-command", json={"action": "record_video"}).status_code == 400

    # 结束会话后 active 回归 null
    assert client.post(f"/api/desk/sessions/{sid}/end").status_code == 200
    assert client.get("/api/desk/sessions/active").get_json() == {"session": None}


def test_pair_endpoint_rate_limit_blocks_brute_force(client, helpers):
    from desk_store import PAIR_RATE_MAX_FAILS

    _, sess = _create_student_and_session(client, helpers, username="rate_kid")
    headers = {"X-Real-IP": "203.0.113.42"}

    for _ in range(PAIR_RATE_MAX_FAILS):
        r = client.post("/api/desk/pair", json={"code": "BAD999"}, headers=headers)
        assert r.status_code == 404

    # 达到阈值后返回 429
    blocked = client.post("/api/desk/pair", json={"code": sess["pair_code"]}, headers=headers)
    assert blocked.status_code == 429
    assert blocked.get_json()["error"] == "too_many_pair_attempts"

    # 其他正常 IP 不受影响且可正常配对
    ok = client.post("/api/desk/pair", json={"code": sess["pair_code"]}, headers={"X-Real-IP": "198.51.100.7"})
    assert ok.status_code == 200


def test_hint_waits_briefly_for_inflight_t0_blueprint(client, helpers, monkeypatch):
    import routes.desk as desk_route
    from desk_store import desk_store

    _, sess = _create_student_and_session(client, helpers, username="t0wait_kid")
    sid = sess["session_id"]
    pid = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 21 题"}).get_json()["problem"]["problem_id"]
    s_obj = desk_store.get_session_for_student(sid, 1)
    desk_store.set_clean_frame(s_obj, b"clean-frame")
    # 此时 blueprint_status == 'extracting'

    monkeypatch.setattr(desk_route, "T0_BLUEPRINT_WAIT_SEC", 5.0)
    monkeypatch.setattr(desk_route, "T0_BLUEPRINT_POLL_SEC", 0.01)
    monkeypatch.setattr(desk_route.time, "sleep", lambda _sec: None)

    orig_get_presolve = desk_store.get_problem_presolve_state
    polls = {"n": 0}

    def fake_get_presolve(session_id, owner_id, problem_id):
        polls["n"] += 1
        if polls["n"] >= 2:
            desk_store.update_problem_extract(
                session_id, problem_id, {"topic_tag": "圆切线", "problem_text": "证明 AB 是切线", "legible": True}
            )
            desk_store.update_blueprint(
                session_id,
                problem_id,
                {"internal_solution": "连半径证垂直", "final_answer_tokens": ["90度"], "forbidden_constructions": []},
                ok=True,
            )
        return orig_get_presolve(session_id, owner_id, problem_id)

    monkeypatch.setattr(desk_store, "get_problem_presolve_state", fake_get_presolve)

    seen_bp = {}

    class FakeVision:
        def configured(self):
            return True

    class FakeSolver:
        def configured(self):
            return True

        def generate_hint(self, **kw):
            seen_bp["blueprint"] = kw.get("blueprint")
            return {"action": "ask_question", "question": "要证切线，圆心和切点之间有什么关系？"}

        def check_spoiler_llm(self, *_a, **_kw):
            return True, "ok"

    monkeypatch.setattr(desk_route, "get_desk_vision", lambda: FakeVision())
    monkeypatch.setattr(desk_route, "get_desk_solver", lambda: FakeSolver())

    resp = client.post("/api/desk/hint", json={"session_id": sid, "problem_id": pid, "request_seq": 1})
    assert resp.status_code == 200
    assert seen_bp["blueprint"] is not None
    assert seen_bp["blueprint"]["final_answer_tokens"] == ["90度"]


def test_anti_spoiler_one_shot_self_correction_and_bad_param_safety(client, helpers, monkeypatch):
    import routes.desk as desk_route
    from desk_models import crop_normalized_region
    from desk_store import desk_store
    from PIL import Image

    _, sess = _create_student_and_session(client, helpers, username="retry_kid")
    sid = sess["session_id"]
    pid = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 26 题"}).get_json()["problem"]["problem_id"]
    desk_store.update_blueprint(
        sid,
        pid,
        {"internal_solution": "连接OC证垂直", "final_answer_tokens": ["16"], "forbidden_constructions": ["连接OC"]},
        ok=True,
    )

    calls = []

    class FakeVision:
        def configured(self):
            return True

    class SelfCorrectingSolver:
        def configured(self):
            return True

        def generate_hint(self, **kw):
            fb = kw.get("spoiler_retry_feedback", "")
            calls.append(fb)
            if not fb:
                # 第一次故意泄露禁止辅助线 '连接OC'
                return {"action": "ask_question", "question": "试着连接OC看看能不能出现直角？", "reason_tag": "check_condition"}
            # 第二次根据反馈纠偏为不泄题的苏格拉底反问
            return {"action": "ask_question", "question": "题目里的切点信息，和圆心放在一起能想到什么性质？", "reason_tag": "check_condition"}

        def check_spoiler_llm(self, *_a, **_kw):
            return True, "ok"

    monkeypatch.setattr(desk_route, "get_desk_vision", lambda: FakeVision())
    monkeypatch.setattr(desk_route, "get_desk_solver", lambda: SelfCorrectingSolver())

    # 传非法 hint_level / request_seq 字符串也不应 500
    r = client.post(
        "/api/desk/hint",
        json={"session_id": sid, "problem_id": pid, "request_seq": "bad", "hint_level": "oops"},
    )
    assert r.status_code == 200
    data = r.get_json()
    assert data["source"] == "gemini_solver_retried"
    assert "连接OC" not in data["question"]
    assert "切点" in data["question"]
    assert len(calls) == 2 and "forbidden_construction:连接OC" in calls[1]

    # /logs 与 /stats 传入非法 days 参数不 500
    assert client.get("/api/desk/logs?days=not_a_num").status_code == 200
    assert client.get("/api/desk/stats?days=not_a_num").status_code == 200

    # 验证 crop_normalized_region 自动放大浅色小区域并输出合法 JPEG
    buf = BytesIO()
    Image.new("RGB", (600, 400), "white").save(buf, format="JPEG")
    cropped = crop_normalized_region(buf.getvalue(), {"x1": 0.2, "y1": 0.2, "x2": 0.4, "y2": 0.4})
    assert cropped is not None and cropped.startswith(b"\xff\xd8")
    out_img = Image.open(BytesIO(cropped))
    assert max(out_img.size) >= 400


def test_layer_b_guard_fails_closed_and_image_pixel_bomb_blocked(client, helpers, monkeypatch):
    import desk_models
    import routes.desk as desk_route
    from desk_store import desk_store
    from llm import LLMError
    from PIL import Image

    # 1. Layer B 独立防泄题模型超时/故障时必须 fail-closed 直接走安全兜底，且不重试 solver
    _, sess = _create_student_and_session(client, helpers, username="failclosed_kid")
    sid = sess["session_id"]
    pid = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 27 题"}).get_json()["problem"]["problem_id"]
    desk_store.update_blueprint(
        sid,
        pid,
        {"internal_solution": "配方求最值", "final_answer_tokens": ["-3"], "forbidden_constructions": []},
        ok=True,
    )

    solver_calls = {"n": 0}

    class FakeVision:
        def configured(self):
            return True

    class FailClosedSolver(desk_models.DeskSolverClient):
        def __init__(self):
            self.api_key = "dummy"
            self.protocol = "openai"
            self.base_url = "http://invalid"
            self.model = "qwen4-max"
            self.hint_model = "qwen4-max"
            self.guard_model = "deepseek-v4.1-flash-1214"
            self.hint_timeout = 5.0
            self.use_llm_spoiler_guard = True

        def generate_hint(self, **_kw):
            solver_calls["n"] += 1
            return {"action": "ask_question", "question": "你看看顶点横坐标落在区间里了吗？"}

        def _call_json(self, *_a, **_kw):
            raise LLMError("guard_timeout")

    monkeypatch.setattr(desk_route, "get_desk_vision", lambda: FakeVision())
    monkeypatch.setattr(desk_route, "get_desk_solver", lambda: FailClosedSolver())

    r = client.post("/api/desk/hint", json={"session_id": sid, "problem_id": pid, "request_seq": 1})
    assert r.status_code == 200
    assert r.get_json()["source"] == "fallback_guard"
    assert solver_calls["n"] == 1  # guard_unavailable 时不浪费二次重试

    # 2. 超像素图像触发 MAX_IMAGE_PIXELS 拦截 (防解压炸弹透传)
    monkeypatch.setattr(desk_models, "MAX_IMAGE_PIXELS", 1000)
    big_buf = BytesIO()
    Image.new("RGB", (50, 50), "white").save(big_buf, format="JPEG")  # 2500 > 1000
    with pytest.raises(LLMError, match="image_too_large"):
        desk_models.image_bytes_to_data_url(big_buf.getvalue())

    # 3. verify_camera_token 15 秒内重复校验不重复写库
    paired, err = desk_store.pair_camera_atomic(sess["pair_code"], client_kind="web", client_ip="198.51.100.9")
    assert err is None and paired is not None
    tok = paired["camera_token"]
    s_first = desk_store.verify_camera_token(sid, tok)
    assert s_first is not None
    ts1 = s_first.camera_last_seen
    s_second = desk_store.verify_camera_token(sid, tok)
    assert s_second is not None
    assert s_second.camera_last_seen == ts1


def test_remote_camera_calibration_settings_and_ephemeral_preview_frame(client, helpers):
    student = helpers.register_student(client, username="calib_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"]}).get_json()
    cam_token = pair["camera_token"]

    # 1. iPad 远程调整变焦/旋转/熄屏并触发零成本预览图
    cfg_resp = client.post(
        f"/api/desk/sessions/{sid}/camera-settings",
        json={"zoom": 1.5, "rotation": 180, "dim_screen": True, "trigger_preview": True},
    )
    assert cfg_resp.status_code == 200
    st_body = cfg_resp.get_json()
    assert st_body["camera_settings"] == {
        "zoom": 1.5,
        "rotation": 180,
        "dim_screen": True,
        "exposure": "standard",
        "live_view": False,
    }
    assert st_body["pending_camera_cmd"]["action"] == "capture_preview"

    # 2. iPhone 相机在 camera-status 中读到新参数与 capture_preview 指令
    cam_st = client.get(
        f"/api/desk/sessions/{sid}/camera-status",
        headers={"X-Desk-Camera-Token": cam_token},
    ).get_json()
    assert cam_st["camera_settings"] == {
        "zoom": 1.5,
        "rotation": 180,
        "dim_screen": True,
        "exposure": "standard",
        "live_view": False,
    }
    assert cam_st["pending_command"]["action"] == "capture_preview"

    # 3. iPhone 上传纯内存取景预览帧 -> 清除 pending_command，学生可读、家长 403
    up = client.post(
        f"/api/desk/sessions/{sid}/preview-frame",
        data={"file": (BytesIO(b"preview-jpeg-bytes"), "preview.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert up.status_code == 200
    assert up.get_json()["preview_revision"] == 1

    img = client.get(f"/api/desk/sessions/{sid}/preview-frame")
    assert img.status_code == 200
    assert img.data == b"preview-jpeg-bytes"

    # 家长禁止查看预览帧
    helpers.logout(client)
    helpers.register_parent(client, student["join_code"], username="calib_parent")
    assert client.get(f"/api/desk/sessions/{sid}/preview-frame").status_code == 403

    # 切回学生开题后，校准预览帧立即从 /dev/shm 清空
    helpers.logout(client)
    helpers.login(client, "calib_kid", "alice1234")
    client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 1 题"})
    assert client.get(f"/api/desk/sessions/{sid}/preview-frame").status_code == 404


def test_trusted_lamp_camera_binding_auto_connect_and_revoke(client, helpers):
    """固定灯杆机位一次扫码绑定 -> 无会话保持关摄待机 -> 次晚免扫码自动连 -> 一键解绑立刻失效."""
    helpers.register_student(client, username="lamp_kid")
    s1 = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid1 = s1["session_id"]

    # 首次扫码带 remember_device=True
    pair = client.post(
        "/api/desk/pair",
        json={
            "code": s1["pair_code"],
            "client": "ios-app",
            "remember_device": True,
            "device_name": "大路灯 iPhone 17 Pro Max",
        },
    ).get_json()
    assert "owner_user_id" not in pair
    trusted = pair["trusted_device"]
    assert trusted["device_name"] == "大路灯 iPhone 17 Pro Max"
    dev_token = trusted["device_token"]
    dev_id = trusted["device_id"]

    # 学生列表可见绑定设备，但不返回 token 摘要
    listed = client.get("/api/desk/trusted-cameras").get_json()
    assert len(listed) == 1
    assert listed[0]["id"] == dev_id
    assert "token_hash" not in listed[0]

    # 今晚结束伴学 -> 灯杆机位探测 auto-connect 只能得到 waiting=True（绝不私自建会话）
    client.post(f"/api/desk/sessions/{sid1}/end")
    wait_res = client.post(
        "/api/desk/camera/auto-connect",
        json={"client": "ios-app"},
        headers={"X-Desk-Device-Token": dev_token},
    )
    assert wait_res.status_code == 200
    assert wait_res.get_json()["waiting"] is True

    # 次晚学生在 iPad 开了新会话 -> 灯杆机位免扫码静默自动连入
    s2 = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid2 = s2["session_id"]
    auto_res = client.post(
        "/api/desk/camera/auto-connect",
        json={"client": "ios-app"},
        headers={"X-Desk-Device-Token": dev_token},
    )
    assert auto_res.status_code == 200
    auto_body = auto_res.get_json()
    assert auto_body["waiting"] is False
    assert auto_body["session_id"] == sid2
    cam_tok2 = auto_body["camera_token"]
    assert cam_tok2

    # iPad 立刻看到相机已连
    st2 = client.get(f"/api/desk/sessions/{sid2}").get_json()
    assert st2["camera_connected"] is True

    # 学生一键解绑 -> 设备 token 401 且当前会话相机 token 立刻失效
    del_res = client.delete(f"/api/desk/trusted-cameras/{dev_id}")
    assert del_res.status_code == 200
    assert (
        client.post(
            "/api/desk/camera/auto-connect",
            headers={"X-Desk-Device-Token": dev_token},
        ).status_code
        == 401
    )
    assert (
        client.get(
            f"/api/desk/sessions/{sid2}/camera-status",
            headers={"X-Desk-Camera-Token": cam_tok2},
        ).status_code
        == 401
    )


def test_stuck_reason_classification_mistake_enrichment_and_weekend_drill(client, helpers, monkeypatch):
    """卡壳错因分类沉淀到错题本（不泄题）+ stats 分布统计 + 周末同类微练生成."""
    from desk_models import get_desk_solver

    helpers.register_student(client, username="drill_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 23 题"})

    # 模拟体面跳过并显式选定「辅助线/模型卡壳」且入错题本
    fin = client.post(
        f"/api/desk/sessions/{sid}/finish-problem",
        json={
            "parked": True,
            "park_note": "我已知道：AB=AC；还没弄懂：怎么构造相似三角形辅助线",
            "stuck_reason": "aux_line",
            "save_to_mistakes": True,
        },
    )
    assert fin.status_code == 200
    fbody = fin.get_json()
    assert fbody["summary"]["stuck_reason"] == "aux_line"
    assert fbody["summary"]["stuck_reason_label"] == "辅助线/模型卡壳"
    assert fbody["saved_mistake_id"] is not None

    # 错题本记录不含答案但带精准卡壳原因
    mistakes = client.get("/api/mistakes").get_json()
    saved = [m for m in mistakes if m["id"] == fbody["saved_mistake_id"]][0]
    assert "辅助线/模型卡壳" in saved["reason"]
    assert saved["correct_answer"] == ""

    # stats 返回卡壳分布和周末聚焦点
    stats = client.get("/api/desk/stats?days=14").get_json()
    assert stats["stuck_breakdown"][0]["reason"] == "aux_line"
    assert stats["weekend_focus"]["top_reason"] == "aux_line"
    assert stats["weekend_focus"]["top_label"] == "辅助线/模型卡壳"

    # 周末同类微练（在无主/热备 API 密钥时走安全兜底模板也能返回结构化微练题）
    monkeypatch.setattr(get_desk_solver(), "api_key", None)
    monkeypatch.setattr(get_desk_solver(), "fallback_api_key", "")
    drill_res = client.post("/api/desk/weekend-drill", json={"days": 14, "count": 2})
    assert drill_res.status_code == 200
    dbody = drill_res.get_json()
    assert dbody["focus_reason"] == "aux_line"
    assert dbody["focus_label"] == "辅助线/模型卡壳"
    assert len(dbody["drills"]) == 2
    assert dbody["drills"][0]["first_step_goal"]
    assert dbody["drills"][0]["self_check_clue"]


def test_clean_frame_roi_crop_retriggers_t0_presolve(client, helpers, monkeypatch):
    """一页多题 ROI 框选裁剪：纯内存缩小至单题区域并立刻重新触发 T0 识题预解."""
    from PIL import Image
    import routes.desk as desk_route

    student, sess = _create_student_and_session(client, helpers, username="crop_kid", mode="B_vision")
    sid = sess["session_id"]
    client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 24 题"})

    # 造一张 800x600 内存 JPEG
    img = Image.new("RGB", (800, 600), color=(245, 245, 245))
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=85)
    raw_jpg = buf.getvalue()

    calls = []

    def fake_submit(fn, *args, **kwargs):
        calls.append((fn.__name__, args))

    monkeypatch.setattr(desk_route, "bg_submit", fake_submit)

    up = client.post(
        f"/api/desk/sessions/{sid}/clean-frame",
        data={"file": (BytesIO(raw_jpg), "clean.jpg")},
        content_type="multipart/form-data",
    )
    assert up.status_code == 202
    rev1 = up.get_json()["revision"]

    # 无效超小框 / 越界框直接 400
    assert (
        client.post(
            f"/api/desk/sessions/{sid}/clean-frame/crop",
            json={"crop_region": {"x1": 0.1, "y1": 0.1, "x2": 0.12, "y2": 0.12}},
        ).status_code
        == 400
    )
    assert (
        client.post(
            f"/api/desk/sessions/{sid}/clean-frame/crop",
            json={"crop_region": {"x1": -0.2, "y1": 0.1, "x2": 0.5, "y2": 0.5}},
        ).status_code
        == 400
    )

    # 合法框选单题 -> 202 并触发重新 T0 预解，且图片尺寸确实变小
    crop_res = client.post(
        f"/api/desk/sessions/{sid}/clean-frame/crop",
        json={"crop_region": {"x1": 0.1, "y1": 0.2, "x2": 0.6, "y2": 0.7}},
    )
    assert crop_res.status_code == 202, crop_res.get_json()
    assert crop_res.get_json()["revision"] > rev1
    assert len(calls) == 2

    cropped_resp = client.get(f"/api/desk/sessions/{sid}/clean-frame")
    assert cropped_resp.status_code == 200
    with Image.open(BytesIO(cropped_resp.data)) as cimg:
        assert cimg.size[0] < 800 and cimg.size[1] < 600

    # 并发换题 CAS 保护：expected_problem_id 不匹配时拒绝覆盖新题
    from desk_store import desk_store

    assert desk_store.set_clean_frame(sid, raw_jpg, expected_problem_id="p_stale_999") is None

    # 另一名学生无法越权裁剪
    helpers.logout(client)
    helpers.register_student(client, username="crop_other")
    assert (
        client.post(
            f"/api/desk/sessions/{sid}/clean-frame/crop",
            json={"crop_region": {"x1": 0.1, "y1": 0.1, "x2": 0.5, "y2": 0.5}},
        ).status_code
        == 409
    )


def test_solver_hot_fallback_on_429_and_connection_pooling(client, helpers, monkeypatch):
    """主力解题模型遇 429 自动切热备模型，同时复用持久化 httpx.Client 连接池."""
    from desk_models import DeskSolverClient
    from llm import LLMError

    monkeypatch.setenv("DESK_SOLVER_BASE_URL", "https://primary.example/v1")
    monkeypatch.setenv("DESK_SOLVER_API_KEY", "pk_test")
    monkeypatch.setenv("DESK_SOLVER_MODEL", "gemini-4-neon")
    monkeypatch.setenv("DESK_HINT_MODEL", "gemini-4-hydrogen")
    monkeypatch.setenv("DESK_SOLVER_FALLBACK_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1")
    monkeypatch.setenv("DESK_SOLVER_FALLBACK_API_KEY", "sk_fb_test")
    monkeypatch.setenv("DESK_SOLVER_FALLBACK_MODEL", "qwen3.6-plus")
    monkeypatch.delenv("DESK_SOLVER_FALLBACK_DISABLED", raising=False)

    solver = DeskSolverClient()
    assert solver.fallback_configured() is True
    # 持久化连接池复用同一个 httpx.Client 实例
    c1 = solver._get_http_client()
    c2 = solver._get_http_client()
    assert c1 is c2

    seen_calls = []

    def fake_openai(prompt, model, temperature, timeout, max_tokens, base_url=None, api_key=None):
        seen_calls.append((base_url or solver.base_url, model))
        if base_url is None:
            raise LLMError("solver_http_429")
        return '{"action":"ask_question","question":"题目里的相切条件能推出哪两个角垂直？","reason_tag":"check_condition","highlight_label":null,"show_clean_diagram":false}'

    monkeypatch.setattr(solver, "_call_openai_compat", fake_openai)
    out = solver._call_json("test prompt", model="gemini-4-hydrogen")
    assert out["action"] == "ask_question"
    assert solver.last_call_used_fallback is True
    assert len(seen_calls) == 2
    assert seen_calls[0][1] == "gemini-4-hydrogen"
    assert seen_calls[1] == ("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3.6-plus")
    solver.close()

    # 主 key 缺失但热备已配置时，configured() 仍为 True 且直接走热备链路
    monkeypatch.delenv("DESK_SOLVER_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    monkeypatch.delenv("EDU_LLM_API_KEY", raising=False)
    fb_only = DeskSolverClient()
    assert fb_only.configured() is True
    monkeypatch.setattr(fb_only, "_call_openai_compat", fake_openai)
    out_fb = fb_only._call_json("test prompt")
    assert out_fb["action"] == "ask_question"
    assert fb_only.last_call_used_fallback is True
    fb_only.close()

    # /api/desk/config 暴露热备就绪状态但不泄露任何密钥
    helpers.register_student(client, username="cfg_kid")
    cfg = client.get("/api/desk/config").get_json()
    assert cfg["solver_fallback_configured"] is True
    assert cfg["solver_fallback_model"] == "qwen3.6-plus"
    assert "sk_fb_test" not in str(cfg) and "pk_test" not in str(cfg)


def test_best_fallback_hint_uses_verified_t0_checkpoint_and_blocks_leaky_checkpoint():
    """T0 预解蓝图存在时，异常兜底优先选用通过确定性防泄题校验的题目专属问句."""
    from desk_models import pick_best_fallback_hint

    bp = {
        "final_answer_tokens": ["16", "x=2"],
        "forbidden_constructions": ["连接OC"],
        "socratic_checkpoints": [
            {
                "stage": "bad",
                "check_question": "试试连接OC然后算出面积16？",
                "representation_nudge": "把条件标到图上，哪两条边组成了直角？",
            },
            {
                "stage": "good",
                "check_question": "题干里“与圆相切”这个条件你还没标到图上吗？",
                "representation_nudge": "把已知角度全标进三角形里看看？",
            },
        ],
    }
    q1, used1 = pick_best_fallback_hint(1, [], bp)
    assert used1 is True
    assert q1 == "题干里“与圆相切”这个条件你还没标到图上吗？"

    q2, used2 = pick_best_fallback_hint(2, [q1], bp)
    assert used2 is True
    assert q2 == "把条件标到图上，哪两条边组成了直角？"

    # 若无蓝图或所有 checkpoint 都已用过，平稳退回预审通用问句
    q3, used3 = pick_best_fallback_hint(1, [], None)
    assert used3 is False
    assert len(q3) > 5


def test_yesterday_review_prioritizes_prior_day_and_enforces_student_only(client, helpers):
    """昨晚 2 分钟微复盘接口仅返回前几日（排除当天刚跳过的题）未迁移卡壳题，并严格隔离家长与其他学生."""
    from db import db

    student = helpers.register_student(client, username="rev_kid")
    yesterday = (dt.date.today() - dt.timedelta(days=1)).isoformat()
    two_days_ago = (dt.date.today() - dt.timedelta(days=2)).isoformat()
    today = dt.date.today().isoformat()

    with db() as conn:
        conn.execute(
            """INSERT INTO desk_problem_logs
               (owner_user_id, study_date, experiment_mode, problem_label, topic_tag,
                duration_sec, hints_count, misread_count, parked, park_note,
                stuck_reason, transfer_prompt, transfer_status)
               VALUES (?, ?, 'B_vision', '第 22 题', '圆的切线', 540, 1, 0, 1, '没看出直角',
                       'aux_line', '盖住旧稿，写出切线带来的第一条垂直关系', 'pending')""",
            (student["id"], yesterday),
        )
        conn.execute(
            """INSERT INTO desk_problem_logs
               (owner_user_id, study_date, experiment_mode, problem_label, topic_tag,
                duration_sec, hints_count, misread_count, parked, park_note,
                stuck_reason, transfer_prompt, transfer_status)
               VALUES (?, ?, 'B_vision', '第 20 题', '二次函数', 610, 2, 0, 1, '最值讨论漏端点',
                       'case_split', '', 'pending')""",
            (student["id"], two_days_ago),
        )
        conn.execute(
            """INSERT INTO desk_problem_logs
               (owner_user_id, study_date, experiment_mode, problem_label, topic_tag,
                duration_sec, hints_count, misread_count, parked, park_note,
                stuck_reason, transfer_prompt, transfer_status)
               VALUES (?, ?, 'B_vision', '今晚刚跳过的第 25 题', '旋转', 400, 1, 0, 1, '刚跳过',
                       'aux_line', '', 'pending')""",
            (student["id"], today),
        )
        conn.execute(
            """INSERT INTO desk_problem_logs
               (owner_user_id, study_date, experiment_mode, problem_label, topic_tag,
                duration_sec, hints_count, misread_count, parked, park_note,
                stuck_reason, transfer_prompt, transfer_status)
               VALUES (?, ?, 'B_vision', '第 10 题', '相似', 300, 1, 0, 0, '',
                       'read_miss', '已掌握', 'step1_ok')""",
            (student["id"], yesterday),
        )

    res = client.get("/api/desk/yesterday-review?limit=2")
    assert res.status_code == 200
    body = res.get_json()
    # 当天刚跳过的第 25 题与已掌握的第 10 题均不混入「昨晚微复盘」
    assert body["total_pending"] == 2
    assert len(body["items"]) == 2
    assert body["items"][0]["problem_label"] == "第 22 题"
    assert body["items"][0]["stuck_reason_label"] == "辅助线/模型卡壳"
    assert "切线" in body["items"][0]["transfer_prompt"]
    assert body["items"][1]["problem_label"] == "第 20 题"
    assert body["items"][1]["transfer_prompt"]

    # 家长访问被 403 拦截
    helpers.logout(client)
    helpers.register_parent(client, student["join_code"], username="rev_dad")
    assert client.get("/api/desk/yesterday-review").status_code == 403


def test_desk_frame_etag_304_and_privacy_after_pause(client, helpers, monkeypatch):
    """帧下载支持 ETag/304 条件复用省流量，且暂停清空后即使带旧 If-None-Match 也必须返回 404."""
    import routes.desk as desk_routes

    monkeypatch.setattr(desk_routes, "_run_t0_presolve_bg", lambda *a, **k: None)
    monkeypatch.setattr(desk_routes, "_run_draft_analyze_bg", lambda *a, **k: None)
    helpers.register_student(client, username="etag_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 12 题"})

    from io import BytesIO
    from PIL import Image

    buf = BytesIO()
    Image.new("RGB", (120, 90), color=(220, 220, 220)).save(buf, format="JPEG")
    raw_jpg = buf.getvalue()

    # 同时验证二进制 multipart/form-data 上传路径
    r_prev = client.post(
        f"/api/desk/sessions/{sid}/preview-frame",
        data={"file": (BytesIO(raw_jpg), "preview.jpg")},
        content_type="multipart/form-data",
    )
    assert r_prev.status_code == 200

    r_clean = client.post(
        f"/api/desk/sessions/{sid}/clean-frame",
        data={"file": (BytesIO(raw_jpg), "clean.jpg")},
        content_type="multipart/form-data",
    )
    assert r_clean.status_code == 202

    r_draft = client.post(
        f"/api/desk/sessions/{sid}/draft-frame",
        data={"file": (BytesIO(raw_jpg), "draft.jpg"), "has_new_stroke": "1"},
        content_type="multipart/form-data",
    )
    assert r_draft.status_code == 200

    for kind in ("preview-frame", "clean-frame", "draft-frame"):
        r1 = client.get(f"/api/desk/sessions/{sid}/{kind}")
        assert r1.status_code == 200
        etag = r1.headers.get("ETag")
        assert etag
        assert r1.headers.get("Cache-Control") == "private, no-cache"
        assert "Authorization" in (r1.headers.get("Vary") or "")
        r304 = client.get(f"/api/desk/sessions/{sid}/{kind}", headers={"If-None-Match": etag})
        assert r304.status_code == 304
        assert r304.data == b""
        assert (
            client.get(
                f"/api/desk/sessions/{sid}/{kind}",
                headers={"If-None-Match": f'"other", W/{etag}'},
            ).status_code
            == 304
        )
        assert (
            client.get(
                f"/api/desk/sessions/{sid}/{kind}", headers={"If-None-Match": "*"}
            ).status_code
            == 304
        )

    # 暂停清空草稿帧后，带旧 ETag 或 * 访问 draft-frame 必须返回 404（绝不误返 304 泄露旧帧）
    draft_etag = client.get(f"/api/desk/sessions/{sid}/draft-frame").headers["ETag"]
    client.post(f"/api/desk/sessions/{sid}/pause", json={"paused": True})
    assert (
        client.get(
            f"/api/desk/sessions/{sid}/draft-frame", headers={"If-None-Match": draft_etag}
        ).status_code
        == 404
    )
    assert (
        client.get(
            f"/api/desk/sessions/{sid}/draft-frame", headers={"If-None-Match": "*"}
        ).status_code
        == 404
    )


def test_clean_revision_decoupled_from_draft_uploads_and_fast_hint_no_think(client, helpers, monkeypatch):
    """写草稿递增 draft_revision 时绝不改变 clean_revision；短提示路径对 Qwen 开启 enable_thinking=False."""
    import routes.desk as desk_routes
    from desk_models import DeskSolverClient

    monkeypatch.setattr(desk_routes, "_run_t0_presolve_bg", lambda *a, **k: None)
    monkeypatch.setattr(desk_routes, "_run_draft_analyze_bg", lambda *a, **k: None)

    helpers.register_student(client, username="cleanrev_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 18 题"})

    from io import BytesIO
    from PIL import Image

    buf = BytesIO()
    Image.new("RGB", (200, 150), color=(240, 240, 240)).save(buf, format="JPEG")
    raw_jpg = buf.getvalue()

    r_clean = client.post(
        f"/api/desk/sessions/{sid}/clean-frame",
        data={"file": (BytesIO(raw_jpg), "clean.jpg")},
        content_type="multipart/form-data",
    )
    assert r_clean.status_code == 202
    assert r_clean.get_json()["clean_revision"] == 1

    # 连续上传 2 帧草稿 -> draft_revision 递增，但 clean_revision 恒定为 1（防止 iPad 重复下载原题图）
    for _ in range(2):
        r_d = client.post(
            f"/api/desk/sessions/{sid}/draft-frame",
            data={"file": (BytesIO(raw_jpg), "draft.jpg"), "has_new_stroke": "1"},
            content_type="multipart/form-data",
        )
        assert r_d.status_code == 200

    st = client.get(f"/api/desk/sessions/{sid}").get_json()
    assert st["problem"]["clean_revision"] == 1
    assert st["problem"]["draft_revision"] >= 3

    # 裁剪单题重拍原题 -> clean_revision 递增为 2
    r_crop = client.post(
        f"/api/desk/sessions/{sid}/clean-frame/crop",
        json={"crop_region": {"x1": 0.1, "y1": 0.1, "x2": 0.8, "y2": 0.8}},
    )
    assert r_crop.status_code == 202
    assert r_crop.get_json()["clean_revision"] == 2

    # 验证 DeskSolverClient 在短提示路径自动带 enable_thinking=False，预解蓝图不带
    monkeypatch.setenv("DESK_SOLVER_BASE_URL", "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1")
    monkeypatch.setenv("DESK_SOLVER_API_KEY", "test-key")
    monkeypatch.setenv("DESK_SOLVER_MODEL", "qwen4-max")
    monkeypatch.setenv("DESK_HINT_MODEL", "qwen4-max")
    monkeypatch.setenv("DESK_HINT_DISABLE_THINKING", "1")
    solver = DeskSolverClient()

    seen_payloads: list[dict] = []

    class _FakeResp:
        status_code = 200

        def raise_for_status(self):
            return None

        def json(self):
            return {"choices": [{"message": {"content": '{"action": "ask_question", "question": "试试看面积关系？"}'}}]}

    class _FakeClient:
        def post(self, url, json=None, headers=None, timeout=None):
            seen_payloads.append(dict(json or {}))
            return _FakeResp()

    monkeypatch.setattr(solver, "_get_http_client", lambda: _FakeClient())
    solver.presolve_blueprint({"problem_text": "AB=AC"})
    solver.generate_hint({"problem_text": "AB=AC"}, {"internal_solution": "..."}, {"stage": "stuck"}, 1, [])
    assert "enable_thinking" not in seen_payloads[0]
    assert seen_payloads[1].get("enable_thinking") is False
    assert "response_format" not in seen_payloads[1]

    # 兼容网关偶发返回单元素数组包装 JSON
    from desk_models import _coerce_json_object

    assert _coerce_json_object('[{"action": "ask_question", "question": "试试高？"}]') == {
        "action": "ask_question",
        "question": "试试高？",
    }
    assert _coerce_json_object(
        '[{"role": "assistant", "content": "{\\"safe\\": true, \\"reason\\": \\"ok\\"}"}]'
    ) == {"safe": True, "reason": "ok"}

    # 验证 DeepSeek Layer-B 防泄题模型开启 enable_thinking=False 且保留 response_format=json_object
    seen_payloads.clear()
    monkeypatch.setenv("DESK_GUARD_MODEL", "deepseek-v4.1-flash-1214")
    guard_solver = DeskSolverClient()
    monkeypatch.setattr(guard_solver, "_get_http_client", lambda: _FakeClient())
    guard_solver.check_spoiler_llm(
        "试试面积法？",
        [],
        {"final_answer_tokens": ["9.6"], "forbidden_constructions": ["连AD"]},
    )
    assert seen_payloads[0].get("enable_thinking") is False
    assert seen_payloads[0].get("response_format") == {"type": "json_object"}


def test_session_and_camera_status_json_etag_304_conditional_polling(client, helpers):
    """高频状态轮询支持 ETag/304 零字节空转，状态一变 ETag 立即刷新返回 200."""
    helpers.register_student(client, username="poll304_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"]}).get_json()
    cam_tok = pair["camera_token"]

    # 1. iPad 状态轮询：首次 200 带 ETag -> 未变化带 If-None-Match 返回 304 空包 -> 改相机设置后返回 200 新 ETag
    r1 = client.get(f"/api/desk/sessions/{sid}")
    assert r1.status_code == 200
    etag1 = r1.headers.get("ETag")
    assert etag1 and r1.headers.get("Cache-Control") == "private, no-cache"

    r2 = client.get(f"/api/desk/sessions/{sid}", headers={"If-None-Match": etag1})
    assert r2.status_code == 304
    assert r2.data == b""

    client.post(f"/api/desk/sessions/{sid}/camera-settings", json={"zoom": 1.5, "trigger_preview": True})
    r3 = client.get(f"/api/desk/sessions/{sid}", headers={"If-None-Match": etag1})
    assert r3.status_code == 200
    assert r3.headers.get("ETag") != etag1

    # 2. iPhone camera-status 轮询：首次 200 带 pending_command -> 相同 ETag 返回 304 -> ack 后强制 200 且清指令
    c1 = client.get(f"/api/desk/sessions/{sid}/camera-status", headers={"X-Desk-Camera-Token": cam_tok})
    assert c1.status_code == 200
    c_etag1 = c1.headers.get("ETag")
    cmd_id = c1.get_json()["pending_command"]["id"]
    assert c_etag1 and cmd_id

    c2 = client.get(
        f"/api/desk/sessions/{sid}/camera-status",
        headers={"X-Desk-Camera-Token": cam_tok, "If-None-Match": c_etag1},
    )
    assert c2.status_code == 304
    assert c2.data == b""

    c_ack = client.get(
        f"/api/desk/sessions/{sid}/camera-status?ack_cmd_id={cmd_id}",
        headers={"X-Desk-Camera-Token": cam_tok, "If-None-Match": c_etag1},
    )
    assert c_ack.status_code == 200
    assert c_ack.get_json()["pending_command"] is None


def test_mistake_clean_problem_image_persistence_auth_etag_and_cleanup(client, helpers, monkeypatch, tmp_path):
    """学生主动勾选收入错题本时仅持久化干净原题图（绝不存草稿），鉴权/ETag/删除清理闭环完整."""
    import constants as const_mod
    import routes.desk as desk_routes
    import routes.mistakes as mistakes_routes

    monkeypatch.setattr(const_mod, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(mistakes_routes, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(desk_routes, "_run_t0_presolve_bg", lambda *a, **k: None)
    monkeypatch.setattr(desk_routes, "_run_draft_analyze_bg", lambda *a, **k: None)

    helpers.register_student(client, username="img_mistake_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 22 题 几何"})

    from io import BytesIO
    from PIL import Image

    buf = BytesIO()
    Image.new("RGB", (320, 240), color=(245, 240, 230)).save(buf, format="JPEG")
    clean_jpg = buf.getvalue()

    assert (
        client.post(
            f"/api/desk/sessions/{sid}/clean-frame",
            data={"file": (BytesIO(clean_jpg), "clean.jpg")},
            content_type="multipart/form-data",
        ).status_code
        == 202
    )
    assert (
        client.post(
            f"/api/desk/sessions/{sid}/draft-frame",
            data={"file": (BytesIO(clean_jpg), "draft.jpg"), "has_new_stroke": "1"},
            content_type="multipart/form-data",
        ).status_code
        == 200
    )

    fin = client.post(
        f"/api/desk/sessions/{sid}/finish-problem",
        json={"parked": True, "park_note": "辅助线没想到", "stuck_reason": "aux_line", "save_to_mistakes": True},
    )
    assert fin.status_code == 200
    body = fin.get_json()
    mid = body["saved_mistake_id"]
    img_url = body["clean_image_url"]
    assert mid and img_url == f"/api/mistakes/{mid}/image"

    # 错题本与陪练日志均返回 clean/image_url 且不泄露服务器内部 image_path
    mistakes_list = client.get("/api/mistakes").get_json()
    assert len(mistakes_list) == 1
    assert mistakes_list[0]["image_url"] == img_url
    assert "image_path" not in mistakes_list[0]

    logs = client.get("/api/desk/logs?days=14").get_json()
    assert logs[0]["clean_image_url"] == img_url

    # 本人拉取原题图 200 + ETag/304 复用
    r_img = client.get(img_url)
    assert r_img.status_code == 200
    assert r_img.mimetype == "image/jpeg"
    etag = r_img.headers.get("ETag")
    assert etag
    assert client.get(img_url, headers={"If-None-Match": etag}).status_code == 304

    # 其他账号访问 403 越权拦截
    helpers.logout(client)
    helpers.register_student(client, username="other_kid")
    assert client.get(img_url).status_code == 403

    # 原学生删除错题后磁盘文件同步清理
    helpers.logout(client)
    helpers.login(client, "img_mistake_kid", "alice1234")
    files_before = list((tmp_path / "mistakes").glob("desk_*.jpg"))
    assert len(files_before) == 1
    assert client.delete(f"/api/mistakes/{mid}").status_code == 200
    assert list((tmp_path / "mistakes").glob("desk_*.jpg")) == []


def test_start_from_mistake_fading_scaffold_and_auto_mastery(client, helpers, monkeypatch, tmp_path):
    """错题原图一键上灯杆重做：跨账号鉴权隔离、撤脚手架限 1 线索/0 提示挑战、独立完成自动回写迁移与掌握."""
    import constants as const_mod
    import routes.desk as desk_routes
    import routes.mistakes as mistakes_routes
    from PIL import Image

    monkeypatch.setattr(const_mod, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(mistakes_routes, "UPLOAD_DIR", tmp_path)
    t0_calls = []
    monkeypatch.setattr(desk_routes, "bg_submit", lambda fn, *a, **k: t0_calls.append(fn.__name__))

    helpers.register_student(client, username="redo_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 23 题 相似"})

    buf = BytesIO()
    Image.new("RGB", (320, 240), color=(250, 245, 235)).save(buf, format="JPEG")
    clean_jpg = buf.getvalue()
    assert (
        client.post(
            f"/api/desk/sessions/{sid}/clean-frame",
            data={"file": (BytesIO(clean_jpg), "clean.jpg")},
            content_type="multipart/form-data",
        ).status_code
        == 202
    )
    fin = client.post(
        f"/api/desk/sessions/{sid}/finish-problem",
        json={"parked": True, "park_note": "辅助线没想到", "stuck_reason": "aux_line", "save_to_mistakes": True},
    ).get_json()
    mid = fin["saved_mistake_id"]
    orig_log_id = fin["log_id"]
    assert mid and orig_log_id

    # 跨账号禁止借用他人错题原图重做
    helpers.logout(client)
    helpers.register_student(client, username="redo_intruder")
    s2 = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()["session_id"]
    assert (
        client.post(
            f"/api/desk/sessions/{s2}/start-from-mistake",
            json={"mistake_id": mid, "scaffold_mode": "fading_1"},
        ).status_code
        == 404
    )

    # 原学生开启 fading_1 重做：自动加载已存原题图，max_hints 收紧为 1，第 2 次求助被拦截
    helpers.logout(client)
    helpers.login(client, "redo_kid", "alice1234")
    monkeypatch.setattr(desk_routes.get_desk_solver(), "api_key", None)
    monkeypatch.setattr(desk_routes.get_desk_solver(), "fallback_api_key", "")
    r_fading = client.post(
        f"/api/desk/sessions/{sid}/start-from-mistake",
        json={"mistake_id": mid, "review_log_id": orig_log_id, "scaffold_mode": "fading_1"},
    )
    assert r_fading.status_code == 200, r_fading.get_json()
    st_f = r_fading.get_json()
    assert st_f["problem"]["max_hints"] == 1
    assert st_f["problem"]["redo_mode"] == "fading_1"
    assert st_f["problem"]["has_clean_frame"] is True
    assert st_f["problem"]["source_mistake_id"] == mid
    assert st_f["problem"]["source_log_id"] == orig_log_id
    assert client.get(f"/api/desk/sessions/{sid}/clean-frame").status_code == 200

    h1 = client.post("/api/desk/hint", json={"session_id": sid, "request_seq": 1})
    assert h1.status_code == 200
    assert h1.get_json()["max_hints"] == 1
    h2 = client.post("/api/desk/hint", json={"session_id": sid, "request_seq": 2})
    assert h2.status_code == 409
    assert h2.get_json()["error"] == "hint_limit_reached"

    # 切到 solo_0 零提示挑战：0 条可用提示，直接「写完了」自动打卡 full_ok 并标记错题已掌握
    r_solo = client.post(
        f"/api/desk/sessions/{sid}/start-from-mistake",
        json={"mistake_id": mid, "review_log_id": orig_log_id, "scaffold_mode": "solo_0"},
    )
    assert r_solo.status_code == 200
    assert r_solo.get_json()["problem"]["max_hints"] == 0
    assert r_solo.get_json()["problem"]["redo_mode"] == "solo_0"
    assert (
        client.post("/api/desk/hint", json={"session_id": sid, "request_seq": 1}).status_code == 409
    )

    fin_solo = client.post(
        f"/api/desk/sessions/{sid}/finish-problem",
        json={"parked": False, "save_to_mistakes": False},
    )
    assert fin_solo.status_code == 200
    fs_body = fin_solo.get_json()
    assert fs_body["auto_transfer_status"] == "full_ok"
    assert fs_body["auto_mastered_mistake_id"] == mid

    mistakes_after = client.get("/api/mistakes").get_json()
    assert len(mistakes_after) == 1  # 未重复创建第二条错题
    assert mistakes_after[0]["mastered"] == 1
    logs_after = client.get("/api/desk/logs?days=14").get_json()
    orig_log = [l for l in logs_after if l["id"] == orig_log_id][0]
    assert orig_log["transfer_status"] == "full_ok"


def test_hint_l1_clean_region_and_draft_suspect_region(client, helpers, monkeypatch):
    """L1 提示即可返回原图条件柔光框，且草稿抄错/符号疑点同步返回非剧透 draft_region 定位框."""
    from desk_store import desk_store
    import routes.desk as desk_routes

    helpers.register_student(client, username="focus_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    p_st = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 19 题"}).get_json()
    pid = p_st["problem"]["problem_id"]

    # 预填原题图、草稿图与 condition_regions
    desk_store.set_clean_frame(sid, b"\xff\xd8\xff\xe0clean_jpg_stub", expected_problem_id=pid)
    desk_store.update_problem_extract(
        sid,
        pid,
        {
            "legible": True,
            "topic_tag": "圆的切线",
            "problem_text": "已知 PA 与圆 O 相切于点 A",
            "given_conditions": ["PA 与圆 O 相切于 A"],
            "condition_regions": [{"label": "PA与圆O相切", "bbox": [0.1, 0.12, 0.55, 0.28]}],
        },
    )
    desk_store.update_blueprint(
        sid,
        pid,
        {"final_answer_tokens": ["30度"], "forbidden_constructions": ["连接OA"]},
        ok=True,
    )
    desk_store.push_draft_frame(sid, b"\xff\xd8\xff\xe0draft_jpg_stub", has_new_stroke=True)

    class StubVision:
        def configured(self):
            return True

        def analyze_draft(self, **kwargs):
            return {
                "legible": True,
                "occluded": False,
                "confidence": 0.94,
                "written_steps": ["∠P + ∠A = 180°"],
                "latest_step": "∠P + ∠A = 180°",
                "suspected_copy_or_sign_error": {
                    "found": True,
                    "line_ref": "第 2 行",
                    "detail": "符号方向疑似写反",
                    "focus_bbox": [0.15, 0.52, 0.72, 0.64],
                },
                "latest_step_bbox": [0.15, 0.52, 0.72, 0.64],
                "progress_state": "stalled",
            }

    class StubSolver:
        last_call_used_fallback = False

        def configured(self):
            return True

        def generate_hint(self, **kwargs):
            return {
                "action": "ask_question",
                "question": "第 2 行的角关系和切线条件核对过了吗？",
                "reason_tag": "check_sign",
                "highlight_label": "PA与圆O相切",
                "highlight_draft": True,
                "show_clean_diagram": True,
            }

        def check_spoiler_llm(self, *a, **k):
            return True, "safe"

    monkeypatch.setattr(desk_routes, "get_desk_vision", lambda: StubVision())
    monkeypatch.setattr(desk_routes, "get_desk_solver", lambda: StubSolver())

    res = client.post(
        "/api/desk/hint",
        json={"session_id": sid, "problem_id": pid, "hint_level": 1, "request_seq": 1},
    )
    assert res.status_code == 200, res.get_json()
    body = res.get_json()
    assert body["region"] == {"label": "PA与圆O相切", "bbox": [0.1, 0.12, 0.55, 0.28]}
    assert body["draft_region"] == {"label": "核对：第 2 行", "bbox": [0.15, 0.52, 0.72, 0.64]}
    assert body["show_clean_diagram"] is True


def test_evening_plan_bedtime_pacing_sort_and_finish_auto_sync(client, helpers, monkeypatch):
    """晚间作业防熬夜编排：确定性收笔预估、先易后难排序、纯内存拍清单拆解、做完题自动勾选与隐私隔离."""
    import datetime as dt
    import routes.desk as desk_routes

    # 1. 确定性时间算法覆盖：充裕 / 略紧 / 过午夜边界 / 先易后难检测
    sample_items = [
        {"id": "h1", "title": "压轴第 24 题", "kind": "hard", "est_min": 15, "status": "pending"},
        {"id": "b1", "title": "基础卷 1-15", "kind": "base", "est_min": 25, "status": "pending"},
    ]
    p_ahead = desk_routes._compute_evening_pacing(
        "22:30", sample_items, now_dt=dt.datetime(2026, 12, 23, 21, 0)
    )
    assert p_ahead["tone"] == "ahead"
    assert p_ahead["projected_finish_time"] == "21:40"
    assert p_ahead["buffer_min"] == 50
    assert p_ahead["recommended_hard_budget_min"] == 12
    assert p_ahead["needs_easy_first_sort"] is True

    p_tight = desk_routes._compute_evening_pacing(
        "22:30",
        sample_items + [{"id": "h2", "title": "压轴第 25 题", "kind": "hard", "est_min": 15, "status": "pending"}],
        now_dt=dt.datetime(2026, 12, 23, 22, 0),
    )
    assert p_tight["tone"] == "tight"
    assert p_tight["projected_finish_time"] == "22:55"
    assert p_tight["buffer_min"] == -25
    assert p_tight["recommended_hard_budget_min"] == 8

    p_midnight = desk_routes._compute_evening_pacing(
        "22:30", sample_items[:1], now_dt=dt.datetime(2026, 12, 24, 0, 10)
    )
    assert p_midnight["tone"] == "tight"
    assert p_midnight["buffer_min"] < 0

    # 2. 完整 API 读写 + 先易后难排序 + 关联开题与收笔自动同步勾选
    stu = helpers.register_student(client, username="plan_kid")
    g0 = client.get("/api/desk/evening-plan")
    assert g0.status_code == 200
    assert g0.get_json()["plan"] is None
    assert g0.get_json()["pacing"]["tone"] == "empty"

    put_res = client.put(
        "/api/desk/evening-plan",
        json={
            "target_finish_time": "22:30",
            "items": sample_items,
            "sort_easy_first": True,
        },
    )
    assert put_res.status_code == 200
    pbody = put_res.get_json()
    assert [it["id"] for it in pbody["plan"]["items"]] == ["b1", "h1"]
    assert pbody["pacing"]["needs_easy_first_sort"] is False

    # 拍清单接口（纯内存，不落盘）
    class StubListVision:
        def configured(self):
            return True

        def parse_homework_list(self, raw):
            assert raw.startswith(b"\xff\xd8")
            return [
                {"title": "科学大本第 5 页", "kind": "base", "est_min": 20},
                {"title": "数学第 26 题动点", "kind": "hard", "est_min": 12},
            ]

    monkeypatch.setattr(desk_routes, "get_desk_vision", lambda: StubListVision())
    photo_res = client.post(
        "/api/desk/evening-plan/parse-photo",
        json={"image_b64": "data:image/jpeg;base64,/9j/4AAQSkZJRg=="},
    )
    assert photo_res.status_code == 200
    assert len(photo_res.get_json()["items"]) == 2

    # 从编排项 h1 开启伴学并在「写完了」时自动同步标记 h1=done
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    st = client.post(
        f"/api/desk/sessions/{sid}/problem",
        json={"label": "压轴第 24 题", "plan_item_id": "h1"},
    )
    assert st.status_code == 200
    assert st.get_json()["problem"]["plan_item_id"] == "h1"

    fin = client.post(
        f"/api/desk/sessions/{sid}/finish-problem",
        json={"parked": False, "save_to_mistakes": False},
    )
    assert fin.status_code == 200
    fbody = fin.get_json()
    assert fbody["evening_pacing"]["done_count"] == 1
    h1_after = [it for it in fbody["evening_plan"]["items"] if it["id"] == "h1"][0]
    assert h1_after["status"] == "done"

    # 3. 家长端禁止读取学生今晚作业编排
    helpers.logout(client)
    helpers.register_parent(client, stu["join_code"], username="plan_mom")
    assert client.get("/api/desk/evening-plan").status_code == 403


def test_parent_weekly_summary_zero_surveillance_and_photo_drill_cards(client, helpers, monkeypatch, tmp_path):
    """家长端零监控 3 句话温和周报（含跨午夜平均与提前收笔计算）+ 周末 5 分钟带原图破题卡（绝不泄题）."""
    import constants as const_mod
    import datetime as dt
    import routes.desk as desk_routes
    import routes.mistakes as mistakes_routes
    from db import db
    from PIL import Image

    monkeypatch.setattr(const_mod, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(mistakes_routes, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(desk_routes, "_run_t0_presolve_bg", lambda *a, **k: None)

    # 1. 纯算法核验跨午夜 UTC->北京时间 平均收笔与比上周提前分钟数
    # 上周平均: 23:00 CST (15:00 UTC) & 00:00 CST (16:00 UTC) => 平均 23:30
    prev_rows = [
        {"study_date": "2026-12-10", "created_at": "2026-12-10 15:00:00", "parked": 0, "hints_count": 2, "transfer_status": "pending", "stuck_reason": "aux_line"},
        {"study_date": "2026-12-11", "created_at": "2026-12-11 16:00:00", "parked": 0, "hints_count": 1, "transfer_status": "pending", "stuck_reason": "aux_line"},
    ]
    # 本周平均: 22:10 CST (14:10 UTC) & 22:30 CST (14:30 UTC) => 平均 22:20 (比上周提前 70 分钟!)
    this_rows = [
        {"study_date": "2026-12-20", "created_at": "2026-12-20 14:10:00", "parked": 1, "hints_count": 1, "transfer_status": "full_ok", "stuck_reason": "aux_line"},
        {"study_date": "2026-12-21", "created_at": "2026-12-21 14:30:00", "parked": 1, "hints_count": 0, "transfer_status": "step1_ok", "stuck_reason": "aux_line"},
    ]
    summary = desk_routes._build_parent_weekly_summary(this_rows, prev_rows)
    assert summary["avg_finish_time"] == "22:20"
    assert summary["finish_delta_min"] == 70
    assert summary["transfer_pass_rate"] == 1.0
    assert summary["smart_stop_count"] == 2
    assert len(summary["sentences"]) == 3
    assert "提前了 70 分钟" in summary["sentences"][0]

    # 2. 端到端接口：学生沉淀带原图错题 -> 周末破题卡返回 real_photo_cards 且不含答案 -> 家长端可读 3 句话周报
    stu = helpers.register_student(client, username="weekly_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第 25 题 圆切线"})

    buf = BytesIO()
    Image.new("RGB", (320, 240), color=(250, 246, 238)).save(buf, format="JPEG")
    assert (
        client.post(
            f"/api/desk/sessions/{sid}/clean-frame",
            data={"file": (BytesIO(buf.getvalue()), "clean.jpg")},
            content_type="multipart/form-data",
        ).status_code
        == 202
    )
    fin = client.post(
        f"/api/desk/sessions/{sid}/finish-problem",
        json={"parked": True, "park_note": "秘密草稿笔记绝不能给家长看", "stuck_reason": "aux_line", "save_to_mistakes": True},
    ).get_json()
    mid = fin["saved_mistake_id"]
    assert mid

    # 手动往错题写入敏感答案字段，验证周末破题卡绝不泄露答案
    with db() as conn:
        conn.execute(
            "UPDATE mistakes SET correct_answer = 'SECRET_ANS_42', solution_steps = 'SECRET_STEP' WHERE id = ?",
            (mid,),
        )

    monkeypatch.setattr(desk_routes.get_desk_solver(), "api_key", None)
    monkeypatch.setattr(desk_routes.get_desk_solver(), "fallback_api_key", "")
    drill_res = client.post("/api/desk/weekend-drill", json={"days": 14, "count": 2})
    assert drill_res.status_code == 200
    dbody = drill_res.get_json()
    assert len(dbody["real_photo_cards"]) == 1
    card = dbody["real_photo_cards"][0]
    assert card["mistake_id"] == mid
    assert card["image_url"] == f"/api/mistakes/{mid}/image"
    assert "SECRET_ANS_42" not in str(card)
    assert "SECRET_STEP" not in str(card)

    # 家长端读取零监控 3 句话周报：200 且绝不泄露任何单题标题或草稿笔记
    helpers.logout(client)
    helpers.register_parent(client, stu["join_code"], username="weekly_mom")
    p_res = client.get("/api/desk/parent-weekly-summary")
    assert p_res.status_code == 200
    pbody = p_res.get_json()
    assert len(pbody["sentences"]) == 3
    assert "秘密草稿笔记" not in str(pbody)
    assert "第 25 题" not in str(pbody)
    assert "SECRET_ANS_42" not in str(pbody)












