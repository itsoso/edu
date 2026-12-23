"""Build 28 综合升级测试：6 大业界标杆能力端到端验证.

覆盖：
- P0-1 草稿防呆静默哨兵（20s 高置信度符号/抄错轻提醒胶囊 + 置信度过滤 + 开关与关闭）
- P0-2 整页试卷一键俯拍分诊 → 轻点切题自动裁 T0（跨题保留 sheet 帧，结束会话即清空）
- P0-3 真苏格拉底 5 秒微确认（防 L2 连点伪启发，不占提示次数，支持选方向与跳过逃生口）
- P1-4 SVG 动态辅助线微板书（坐标钳制 + 路径白名单 + 防泄题拦截）
- P1-5 中考数学前驱知识图谱（32+ 节点 DAG 无环验证 + 跨年级根因溯源）
- P1-6 FIRe 分层隐式间隔复习（独立做对高阶综合题自动给前驱旧题减负，昨日复盘上限 ≤3）
"""
from __future__ import annotations

import datetime as dt
import io
import os
import sys
from pathlib import Path
from unittest.mock import patch

import pytest
from PIL import Image

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ["EDU_TEST_MODE"] = "1"
os.environ["EDU_SECRET_KEY"] = "test-secret-key-for-v28"

import db as db_mod  # noqa: E402
from app import create_app  # noqa: E402
from desk_knowledge_graph import (  # noqa: E402
    NODE_BY_ID,
    ZHONGKAO_MATH_NODES,
    get_ancestors_with_weight,
    resolve_knowledge_node,
    trace_prerequisite_gaps,
)
from desk_models import build_micro_check, sanitize_micro_board  # noqa: E402
from desk_store import desk_store  # noqa: E402


def _make_jpeg_bytes(w: int = 400, h: int = 300) -> bytes:
    img = Image.new("RGB", (w, h), (240, 240, 240))
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=80)
    return buf.getvalue()


@pytest.fixture()
def client(tmp_path, monkeypatch):
    test_db = tmp_path / "edu_v28.db"
    monkeypatch.setattr(db_mod, "DB_PATH", test_db)
    desk_store._db_path = tmp_path / "desk_runtime_v28.db"
    desk_store._initialized = False
    db_mod.init_db()
    desk_store.clear_all()

    app = create_app()
    app.config["TESTING"] = True
    c = app.test_client()

    # 注册学生账号
    r = c.post(
        "/api/auth/register",
        json={
            "username": "duo_stu",
            "password": "password123",
            "display_name": "初三同学",
            "role": "student",
            "stage": "初三下",
        },
    )
    assert r.status_code in (200, 201)
    body = r.get_json() or {}
    tok = body.get("token")
    if tok:
        c.environ_base["HTTP_AUTHORIZATION"] = f"Bearer {tok}"
    yield c
    desk_store.clear_all()


def test_zhongkao_knowledge_graph_dag_integrity_and_prereq_tracing():
    assert len(ZHONGKAO_MATH_NODES) >= 30

    # 验证所有 prereq 引用有效且严格无环 (DAG)
    visiting: set[str] = set()
    visited: set[str] = set()

    def dfs(nid: str):
        assert nid not in visiting, f"Cycle detected at {nid}"
        if nid in visited:
            return
        visiting.add(nid)
        for p in NODE_BY_ID[nid].prereqs:
            assert p in NODE_BY_ID, f"Missing prereq {p} on {nid}"
            dfs(p)
        visiting.remove(nid)
        visited.add(nid)

    for node in ZHONGKAO_MATH_NODES:
        dfs(node.id)

    # 验证初三综合题能精准解析并向上溯源至初二前驱
    n_quad = resolve_knowledge_node(topic_tag="二次函数面积最值", problem_text="用铅垂高求三角形面积最大")
    assert n_quad.id == "func_quad_area"
    ancestors = get_ancestors_with_weight(n_quad.id, max_depth=2)
    assert "func_quad_form" in ancestors and ancestors["func_quad_form"] == 0.5
    assert "alg_quadratic_solve" in ancestors and ancestors["alg_quadratic_solve"] == 0.25

    # 验证跨年级前驱漏洞溯源优先暴露初二根因
    gaps = trace_prerequisite_gaps(
        [
            {"topic_tag": "圆与相似综合证明", "problem_label": "第23题", "parked": 1, "hints_count": 2, "knowledge_node_id": "circle_similarity"},
            {"topic_tag": "相似三角形", "problem_label": "第18题", "parked": 1, "hints_count": 1, "knowledge_node_id": "geo_similarity_basic"},
        ],
        limit=3,
    )
    assert len(gaps) >= 1
    assert any(g["grade"] in ("初一", "初二") for g in gaps)


def test_draft_slip_sentinel_fast_capsule_confidence_gate_and_toggle(client):
    sess = client.post("/api/desk/sessions", json={"slip_sentinel_enabled": True}).get_json()
    sid = sess["session_id"]
    assert sess["slip_sentinel_enabled"] is True

    prob = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第21题"}).get_json()["problem"]
    pid = prob["problem_id"]

    # 上传一帧草稿并推进活跃用时到 25 秒（远早于 120 秒旧门槛）
    import base64
    b64 = base64.b64encode(_make_jpeg_bytes()).decode("ascii")
    r_df = client.post(f"/api/desk/sessions/{sid}/draft-frame", json={"image_b64": f"data:image/jpeg;base64,{b64}"})
    assert r_df.status_code == 200
    rev = r_df.get_json()["revision"]

    with db_mod.db() as conn:
        uid = conn.execute("SELECT id FROM users WHERE username = 'duo_stu'").fetchone()["id"]
    desk_store.set_problem_elapsed_for_test(sid, uid, 25.0)

    # 低置信度 (0.5) 绝不误报
    desk_store.store_draft_preanalysis(
        sid,
        pid,
        rev,
        {
            "legible": True,
            "suspected_copy_or_sign_error": {
                "found": True,
                "confidence": 0.5,
                "line_ref": "第2行",
                "detail": "负号",
                "focus_bbox": [0.1, 0.3, 0.8, 0.4],
            },
        },
    )
    st_low = client.get(f"/api/desk/sessions/{sid}").get_json()
    assert st_low["problem"]["slip_alert"] is None

    # 高置信度 (0.88) 立即弹出轻提醒胶囊且不扣提示次数
    desk_store.store_draft_preanalysis(
        sid,
        pid,
        rev,
        {
            "legible": True,
            "suspected_copy_or_sign_error": {
                "found": True,
                "confidence": 0.88,
                "line_ref": "第3行",
                "detail": "去括号变号",
                "focus_bbox": [0.12, 0.42, 0.78, 0.52],
            },
        },
    )
    st_hi = client.get(f"/api/desk/sessions/{sid}").get_json()
    slip = st_hi["problem"]["slip_alert"]
    assert slip is not None
    assert "第3行" in slip["message"]
    assert slip["focus_bbox"] == [0.12, 0.42, 0.78, 0.52]
    assert st_hi["problem"]["hints_used"] == 0

    # 手动关闭胶囊
    st_dismiss = client.post(f"/api/desk/sessions/{sid}/dismiss-slip").get_json()
    assert st_dismiss["problem"]["slip_alert"] is None

    # 关闭哨兵偏好后，新错误不再弹出
    st_off = client.patch(
        f"/api/desk/sessions/{sid}/preferences", json={"slip_sentinel_enabled": False}
    ).get_json()
    assert st_off["slip_sentinel_enabled"] is False
    desk_store.store_draft_preanalysis(
        sid,
        pid,
        rev,
        {
            "legible": True,
            "suspected_copy_or_sign_error": {
                "found": True,
                "confidence": 0.95,
                "line_ref": "第4行",
                "detail": "抄错系数",
            },
        },
    )
    assert client.get(f"/api/desk/sessions/{sid}").get_json()["problem"]["slip_alert"] is None


def test_whole_page_sheet_triage_select_crop_and_persist_across_problems(client):
    sess = client.post("/api/desk/sessions", json={}).get_json()
    sid = sess["session_id"]

    # 先模拟灯杆配对并回传一张整页取景图
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"], "client": "ios-app"}).get_json()
    cam_tok = pair["camera_token"]
    sheet_jpg = _make_jpeg_bytes(800, 1000)
    r_prev = client.post(
        f"/api/desk/sessions/{sid}/preview-frame",
        headers={"X-Desk-Camera-Token": cam_tok},
        data={"file": (io.BytesIO(sheet_jpg), "preview.jpg")},
    )
    assert r_prev.status_code == 200

    class FakeVision:
        def configured(self):
            return True

        def triage_exam_sheet(self, raw: bytes):
            assert len(raw) > 100
            return [
                {
                    "label": "第24题",
                    "title": "第24题 · 二次函数面积最值",
                    "kind": "hard",
                    "est_min": 14,
                    "topic_tag": "二次函数最值",
                    "bbox": [0.05, 0.50, 0.95, 0.92],
                },
                {
                    "label": "第17题",
                    "title": "第17题 · 解一元二次方程",
                    "kind": "base",
                    "est_min": 8,
                    "topic_tag": "一元二次方程",
                    "bbox": [0.05, 0.08, 0.95, 0.42],
                },
            ]

    with patch("routes.desk.get_desk_vision", return_value=FakeVision()), patch("routes.desk.bg_submit"):
        r_scan = client.post(
            f"/api/desk/sessions/{sid}/scan-sheet",
            json={"use_preview": True, "import_to_plan": True},
        )
        assert r_scan.status_code == 200
        body = r_scan.get_json()
        assert len(body["sheet_items"]) == 2
        assert body["state"]["has_sheet_frame"] is True
        # 已按先易后难排序入今晚计划：基础题第17题排在难题第24题前面
        plan_items = body["plan"]["items"]
        assert plan_items[0]["kind"] == "base"
        assert plan_items[0]["sheet_bbox"] == [0.05, 0.08, 0.95, 0.42]

        # 点选第17题 → 自动开题并裁出 T0 干净原题
        first_item = plan_items[0]
        r_sel1 = client.post(
            f"/api/desk/sessions/{sid}/select-sheet-problem",
            json={"item_id": first_item["id"], "plan_item_id": first_item["id"]},
        )
        assert r_sel1.status_code == 200
        assert r_sel1.get_json()["state"]["problem"]["has_clean_frame"] is True
        assert client.get(f"/api/desk/sessions/{sid}/clean-frame").status_code == 200

        # 做完第17题后，sheet 原图应继续保留，可直接切到第24题无需重拍整页
        r_fin = client.post(f"/api/desk/sessions/{sid}/finish-problem", json={"parked": False})
        assert r_fin.status_code == 200

        second_item = plan_items[1]
        r_sel2 = client.post(
            f"/api/desk/sessions/{sid}/select-sheet-problem",
            json={"item_id": second_item["id"], "plan_item_id": second_item["id"]},
        )
        assert r_sel2.status_code == 200
        assert r_sel2.get_json()["state"]["problem"]["label"] == "第24题"

        # 结束整晚会话后，tmpfs sheet 帧必须彻底销毁
        assert client.post(f"/api/desk/sessions/{sid}/end").status_code == 200
        with db_mod.db() as conn:
            uid = conn.execute("SELECT id FROM users WHERE username = 'duo_stu'").fetchone()["id"]
        assert desk_store.get_sheet_frame_bytes(sid, uid) is None


def test_socratic_micro_check_and_svg_micro_board_sanitization(client):
    blueprint = {
        "final_answer_tokens": ["16", "x=4"],
        "forbidden_constructions": ["连接OC"],
        "socratic_checkpoints": [
            {
                "stage": "破题",
                "check_question": "图里哪两个角对着同一段弧？",
                "micro_check": {
                    "prompt": "先选一下你的切入方向：",
                    "options": ["先找同弧圆周角", "先看直角边比例"],
                },
            }
        ],
    }
    mc = build_micro_check({"topic_tag": "圆的切线"}, blueprint)
    assert mc["options"] == ["先找同弧圆周角", "先看直角边比例"]

    # 合法 SVG 微板书放行，含泄题答案或恶意 path 的微板书拦截
    safe_board = sanitize_micro_board(
        {
            "title": "圆周角视角",
            "steps": [
                {
                    "caption": "先标出已知直径两端点",
                    "elements": [
                        {"type": "circle", "cx": 120, "cy": 80, "r": 50, "tone": "base"},
                        {"type": "line", "x1": 70, "y1": 80, "x2": 170, "y2": 80, "dashed": True, "tone": "focus"},
                        {"type": "point", "cx": 70, "cy": 80, "label": "A", "tone": "focus"},
                    ],
                }
            ],
        },
        previous_hints=[],
        blueprint=blueprint,
    )
    assert safe_board is not None
    assert len(safe_board["steps"]) == 1
    assert safe_board["steps"][0]["elements"][1]["dashed"] is True

    leaky_board = sanitize_micro_board(
        {
            "title": "答案提示",
            "steps": [
                {
                    "caption": "连接OC即可算出面积是16",
                    "elements": [{"type": "line", "x1": 0, "y1": 0, "x2": 100, "y2": 100}],
                }
            ],
        },
        previous_hints=[],
        blueprint=blueprint,
    )
    assert leaky_board is None

    # 端到端 /api/desk/hint：L1 返回 micro_board，L2 启用微确认不消耗提示次数，选完方向后给定制 L2
    sess = client.post("/api/desk/sessions", json={}).get_json()
    sid = sess["session_id"]
    pid = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第23题"}).get_json()["problem"]["problem_id"]
    desk_store.update_problem_extract(sid, pid, {"topic_tag": "圆的切线", "problem_text": "如图，AB为直径"})
    desk_store.update_blueprint(sid, pid, blueprint, ok=True)

    captured_choices: list[str] = []

    class FakeSolver:
        last_call_used_fallback = False

        def configured(self):
            return True

        def generate_hint(self, **kwargs):
            captured_choices.append(kwargs.get("micro_check_choice", ""))
            lvl = kwargs["hint_level"]
            if lvl == 1:
                return {
                    "action": "ask_question",
                    "question": "题目里的直径条件对应哪个特殊角？",
                    "reason_tag": "check_condition",
                    "micro_board": {
                        "title": "直径与圆周角",
                        "steps": [
                            {
                                "caption": "先看直径所对的圆周角位置",
                                "elements": [
                                    {"type": "circle", "cx": 120, "cy": 80, "r": 48, "tone": "base"},
                                    {"type": "line", "x1": 72, "y1": 80, "x2": 168, "y2": 80, "tone": "focus"},
                                ],
                            }
                        ],
                    },
                }
            return {
                "action": "ask_question",
                "question": "顺着同弧圆周角，能配出哪对等角？",
                "reason_tag": "switch_representation",
            }

        def check_spoiler_llm(self, *args, **kwargs):
            return True, "ok"

    with patch("routes.desk.get_desk_solver", return_value=FakeSolver()):
        r1 = client.post(
            "/api/desk/hint",
            json={"session_id": sid, "problem_id": pid, "hint_level": 1, "request_seq": 1},
        )
        assert r1.status_code == 200
        d1 = r1.get_json()
        assert d1["action"] == "ask_question"
        assert d1["hints_used"] == 1
        assert d1["micro_board"] is not None

        # L2 开启 enable_micro_check → 先返回 5 秒二选一，不扣提示次数
        r_mc = client.post(
            "/api/desk/hint",
            json={
                "session_id": sid,
                "problem_id": pid,
                "hint_level": 2,
                "request_seq": 2,
                "enable_micro_check": True,
            },
        )
        assert r_mc.status_code == 200
        dmc = r_mc.get_json()
        assert dmc["action"] == "micro_check"
        assert dmc["hints_used"] == 1
        assert len(dmc["micro_check"]["options"]) == 2

        # 学生点选方向后拿到定制 L2 提示
        r2 = client.post(
            "/api/desk/hint",
            json={
                "session_id": sid,
                "problem_id": pid,
                "hint_level": 2,
                "request_seq": 3,
                "micro_check_choice": "先找同弧圆周角",
            },
        )
        assert r2.status_code == 200
        d2 = r2.get_json()
        assert d2["action"] == "ask_question"
        assert d2["hints_used"] == 2
        assert captured_choices[-1] == "先找同弧圆周角"


def test_fire_implicit_repetition_compresses_prereq_review_queue(client):
    yesterday = (dt.date.today() - dt.timedelta(days=1)).isoformat()
    with db_mod.db() as conn:
        uid = conn.execute("SELECT id FROM users WHERE username = 'duo_stu'").fetchone()["id"]
        # 昨晚卡壳的底层前驱题：相似三角形 (geo_similarity_basic)
        conn.execute(
            """INSERT INTO desk_problem_logs
               (owner_user_id, study_date, experiment_mode, problem_label, topic_tag,
                duration_sec, hints_count, parked, stuck_reason, transfer_prompt,
                transfer_status, knowledge_node_id)
               VALUES (?, ?, 'B_vision', '昨晚第18题', '相似三角形', 620, 2, 1, 'aux_line',
                       '先找 A 字型对应边', 'pending', 'geo_similarity_basic')""",
            (uid, yesterday),
        )
        # 预置该节点已有 0.6 熟练度，本次高阶题隐式 +0.5 -> 1.1 -> 间隔升至 3 天触发压缩
        conn.execute(
            """INSERT INTO desk_fire_mastery
               (owner_user_id, node_id, rep_strength, interval_days, next_review_date, implicit_credits)
               VALUES (?, 'geo_similarity_basic', 0.6, 1.0, ?, 0)""",
            (uid, dt.date.today().isoformat()),
        )

    # 压缩前：昨晚第18题在待复盘队列中
    rev_before = client.get("/api/desk/yesterday-review?limit=3&days=3").get_json()
    assert rev_before["total_pending"] == 1
    assert rev_before["fire_compressed_count"] == 0

    # 今晚学生 0 提示独立做出高阶综合题「圆与相似综合证明」(circle_similarity -> 前驱含 geo_similarity_basic)
    sess = client.post("/api/desk/sessions", json={}).get_json()
    sid = sess["session_id"]
    pid = client.post(f"/api/desk/sessions/{sid}/problem", json={"label": "第25题"}).get_json()["problem"]["problem_id"]
    desk_store.update_problem_extract(
        sid, pid, {"topic_tag": "圆与相似综合证明", "problem_text": "求证切线与相似比例线段"}
    )

    fin = client.post(f"/api/desk/sessions/{sid}/finish-problem", json={"parked": False}).get_json()
    assert fin["knowledge_node"]["id"] == "circle_similarity"
    fire = fin["fire_outcome"]
    assert any(c["id"] == "geo_similarity_basic" for c in fire["credited_prereqs"])
    assert fire["compressed_review_count"] == 1

    # 压缩后：昨晚旧相似题被 FIRe 自动延后减负，昨日待复盘变为 0，且返回压缩计数
    rev_after = client.get("/api/desk/yesterday-review?limit=3&days=3").get_json()
    assert rev_after["total_pending"] == 0
    assert rev_after["fire_compressed_count"] == 1


def test_high_res_capture_sheet_upload_get_etag_and_status_sync(client):
    sess = client.post("/api/desk/sessions", json={}).get_json()
    sid = sess["session_id"]
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"], "client": "ios-app"}).get_json()
    cam_tok = pair["camera_token"]

    # 1. iPad 下发专用 2200px 高清整页快门 capture_sheet
    r_cmd = client.post(f"/api/desk/sessions/{sid}/camera-command", json={"action": "capture_sheet"})
    assert r_cmd.status_code == 200
    assert r_cmd.get_json()["command"]["action"] == "capture_sheet"

    # 2. 灯杆相机上传高清拉直整页底图到 /sheet-frame（清除 pending command，递增 sheet_revision）
    raw_sheet = _make_jpeg_bytes(1200, 1600)
    r_up = client.post(
        f"/api/desk/sessions/{sid}/sheet-frame",
        headers={"X-Desk-Camera-Token": cam_tok},
        data={"file": (io.BytesIO(raw_sheet), "sheet.jpg")},
    )
    assert r_up.status_code == 200
    assert r_up.get_json()["sheet_revision"] == 1

    st_after_up = client.get(f"/api/desk/sessions/{sid}").get_json()
    assert st_after_up["has_sheet_frame"] is True
    assert st_after_up["pending_camera_cmd"] is None

    # 3. GET /sheet-frame 返回私有 JPEG 且支持 ETag/304
    r_img = client.get(f"/api/desk/sessions/{sid}/sheet-frame")
    assert r_img.status_code == 200
    etag = r_img.headers.get("ETag")
    assert etag
    r_304 = client.get(f"/api/desk/sessions/{sid}/sheet-frame", headers={"If-None-Match": etag})
    assert r_304.status_code == 304

    # 4. scan-sheet 直接复用服务端 2200px sheet-frame 分诊，完成后同步回写 sheet_items 状态
    class FakeVisionSheet:
        def configured(self):
            return True

        def triage_exam_sheet(self, raw: bytes):
            assert len(raw) == len(raw_sheet)
            return [
                {
                    "label": "第22题",
                    "title": "第22题 · 圆的切线",
                    "kind": "hard",
                    "est_min": 12,
                    "topic_tag": "圆的切线",
                    "bbox": [0.06, 0.2, 0.94, 0.65],
                }
            ]

    with patch("routes.desk.get_desk_vision", return_value=FakeVisionSheet()), patch("routes.desk.bg_submit"):
        r_scan = client.post(
            f"/api/desk/sessions/{sid}/scan-sheet",
            json={"use_sheet_frame": True, "import_to_plan": True},
        )
        assert r_scan.status_code == 200
        sh_item = r_scan.get_json()["sheet_items"][0]

        r_sel = client.post(
            f"/api/desk/sessions/{sid}/select-sheet-problem",
            json={"item_id": sh_item["id"], "plan_item_id": sh_item["id"]},
        )
        assert r_sel.status_code == 200

        r_fin = client.post(f"/api/desk/sessions/{sid}/finish-problem", json={"parked": False})
        assert r_fin.status_code == 200

        st_done = client.get(f"/api/desk/sessions/{sid}").get_json()
        assert st_done["sheet_items"][0]["status"] == "done"

        # 结束会话后 GET /sheet-frame 必须 404
        assert client.post(f"/api/desk/sessions/{sid}/end").status_code == 200
        assert client.get(f"/api/desk/sessions/{sid}/sheet-frame").status_code == 404

