"""Build 30 综合升级测试：
1. 浙教版初三「科学（物理/化学）」20 节点 DAG 与 52 节点全量无环验证 + 跨年级溯源
2. 「写完秒核对解答（不剧透）」：correct / minor_slip / 全文防泄题拦截（含 >45 字与 first_issue_line）/ 零提示配额消耗 / 新落笔自动清旧核对
3. 「灯杆手机硬件遥测」：camera-telemetry 鉴权上报、低电量/过热回传 iPad public_state
4. 「周末错题纯净 A4 重做卷 PDF」：meta + 原始 PDF bytes + format=base64 JSON，严格排除已掌握错题且绝不包含答案/解析
"""
from __future__ import annotations

import base64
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
os.environ["EDU_SECRET_KEY"] = "test-secret-key-for-v30"

import constants as const_mod  # noqa: E402
import db as db_mod  # noqa: E402
from app import create_app  # noqa: E402
from desk_knowledge_graph import (  # noqa: E402
    NODE_BY_ID,
    ZHONGKAO_ALL_NODES,
    ZHONGKAO_MATH_NODES,
    ZHONGKAO_SCIENCE_NODES,
    get_prereq_summary,
    resolve_knowledge_node,
)
from desk_store import desk_store  # noqa: E402


def _make_jpeg_bytes(w: int = 360, h: int = 260, color=(245, 245, 245)) -> bytes:
    img = Image.new("RGB", (w, h), color)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=82)
    return buf.getvalue()


@pytest.fixture()
def app_ctx(tmp_path, monkeypatch):
    test_db = tmp_path / "edu_v30.db"
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(db_mod, "DB_PATH", test_db)
    monkeypatch.setattr(const_mod, "UPLOAD_DIR", upload_dir)
    desk_store._db_path = tmp_path / "desk_runtime_v30.db"
    desk_store._initialized = False
    db_mod.init_db()
    desk_store.clear_all()

    app = create_app()
    app.config["TESTING"] = True
    stu = app.test_client()
    r = stu.post(
        "/api/auth/register",
        json={
            "username": "v30_stu",
            "password": "password123",
            "display_name": "初三同学",
            "role": "student",
            "stage": "初三下",
        },
    )
    assert r.status_code in (200, 201)
    stu_tok = (r.get_json() or {}).get("token")
    if stu_tok:
        stu.environ_base["HTTP_AUTHORIZATION"] = f"Bearer {stu_tok}"
    join_code = ((stu.get("/api/auth/me").get_json() or {}).get("user") or {}).get("join_code")

    parent = app.test_client()
    rp = parent.post(
        "/api/auth/register",
        json={
            "username": "v30_parent",
            "password": "password123",
            "display_name": "家长",
            "role": "parent",
            "join_code": join_code,
        },
    )
    assert rp.status_code in (200, 201)
    par_tok = (rp.get_json() or {}).get("token")
    if par_tok:
        parent.environ_base["HTTP_AUTHORIZATION"] = f"Bearer {par_tok}"

    yield stu, parent, upload_dir
    desk_store.clear_all()


def test_science_knowledge_graph_52_nodes_dag_and_prereq_tracing():
    assert len(ZHONGKAO_MATH_NODES) == 32
    assert len(ZHONGKAO_SCIENCE_NODES) == 20
    assert len(ZHONGKAO_ALL_NODES) == 52
    assert len(NODE_BY_ID) == 52

    visiting: set[str] = set()
    visited: set[str] = set()

    def dfs(nid: str):
        assert nid in NODE_BY_ID, f"missing prereq node {nid}"
        assert nid not in visiting, f"cycle detected at {nid}"
        if nid in visited:
            return
        visiting.add(nid)
        for pid in NODE_BY_ID[nid].prereqs:
            dfs(pid)
        visiting.remove(nid)
        visited.add(nid)

    for node in ZHONGKAO_ALL_NODES:
        dfs(node.id)

    # 验证科学节点精准匹配与跨年级前驱溯源
    node = resolve_knowledge_node(
        topic_tag="力电热综合计算",
        problem_text="某电热水壶结合浮力液位开关与欧姆定律求电功率",
        subject="科学",
    )
    assert node.subject == "科学"
    assert node.id == "sci_energy_comprehensive"
    prereqs = get_prereq_summary(node.id)
    assert len(prereqs) >= 2
    prereq_ids = {p["id"] for p in prereqs}
    assert "sci_electric_power" in prereq_ids or "sci_work_energy" in prereq_ids

    # 酸碱盐推断应匹配初三科学化学节点，不串到数学节点
    chem = resolve_knowledge_node(
        topic_tag="酸碱盐反应与沉淀",
        problem_text="向稀盐酸与氯化铜混合溶液中滴加氢氧化钠溶液",
        subject="科学",
    )
    assert chem.subject == "科学"
    assert chem.id == "sci_acid_base_salt"


def test_verify_solution_correct_minor_slip_anti_spoiler_and_zero_hint_quota(app_ctx):
    stu, _parent, _upload_dir = app_ctx

    # 1. 以科学科目开会话并开题
    r_sess = stu.post(
        "/api/desk/sessions",
        json={"experiment_mode": "B_vision", "default_subject": "科学"},
    )
    assert r_sess.status_code == 201
    sess = r_sess.get_json()
    sid = sess["session_id"]
    assert sess["default_subject"] == "科学"

    r_prob = stu.post(
        f"/api/desk/sessions/{sid}/problem",
        json={"label": "科学第 32 题", "subject": "科学"},
    )
    assert r_prob.status_code == 200
    prob = r_prob.get_json()["problem"]
    pid = prob["problem_id"]
    assert prob["subject"] == "科学"

    # 2. 注入干净原题与隐藏 T0 蓝图（含敏感答案 token "4.5" 和禁止泄露构造）
    jpeg_b64 = "data:image/jpeg;base64," + base64.b64encode(_make_jpeg_bytes()).decode("ascii")
    with patch("routes.desk._run_t0_presolve_bg"):
        r_clean = stu.post(f"/api/desk/sessions/{sid}/clean-frame", json={"image_b64": jpeg_b64})
        assert r_clean.status_code in (200, 202)

    desk_store.update_problem_extract(
        sid,
        pid,
        {
            "subject": "科学",
            "topic_tag": "浮力综合",
            "difficulty_tier": "hard",
            "problem_text": "求浸没在水中物体的浮力大小。",
            "given_conditions": ["V=4.5e-4 m^3"],
            "target_question": "求浮力大小",
            "condition_regions": [],
            "legible": True,
        },
    )
    desk_store.update_blueprint(
        sid,
        pid,
        {
            "final_answer_tokens": ["4.5", "4.5N", "F浮=4.5"],
            "forbidden_constructions": ["连结浮心与重心"],
            "key_checkpoints": ["排开水的体积 V_排"],
        },
        ok=True,
    )

    # 未上传草稿时返回 incomplete，不报错
    r_empty = stu.post(f"/api/desk/sessions/{sid}/verify-solution", json={})
    assert r_empty.status_code == 200
    assert r_empty.get_json()["verdict"] == "incomplete"

    # 3. 上传草稿并测试 correct 路径
    with patch("routes.desk._run_draft_analyze_bg"):
        r_draft = stu.post(
            f"/api/desk/sessions/{sid}/draft-frame",
            json={"image_b64": jpeg_b64, "has_new_stroke": True},
        )
        assert r_draft.status_code == 200

    fake_analysis = {
        "occluded": False,
        "legible": True,
        "confidence": 0.92,
        "student_steps": ["F_浮 = ρgV_排 = 1000×10×4.5×10^-4 = 4.5 N"],
        "suspected_copy_or_sign_error": {
            "found": True,
            "line_ref": "第2行代入",
            "focus_bbox": [0.1, 0.4, 0.8, 0.55],
        },
        "latest_step_bbox": [0.1, 0.5, 0.8, 0.65],
    }

    with (
        patch("routes.desk.get_desk_vision") as mock_vis_fn,
        patch("routes.desk.get_desk_solver") as mock_sol_fn,
    ):
        mock_vis = mock_vis_fn.return_value
        mock_vis.configured.return_value = True
        mock_vis.analyze_draft.return_value = fake_analysis

        mock_sol = mock_sol_fn.return_value
        mock_sol.configured.return_value = True
        mock_sol.verify_solution.return_value = {
            "verdict": "correct",
            "feedback": "太棒了，单位换算和阿基米德原理代入全对！",
            "first_issue_line": "",
            "highlight_draft": False,
        }

        r_ok = stu.post(f"/api/desk/sessions/{sid}/verify-solution", json={})
        assert r_ok.status_code == 200
        body_ok = r_ok.get_json()
        assert body_ok["verdict"] == "correct"
        assert "太棒了" in body_ok["feedback"]
        assert isinstance(body_ok["ts"], int)

        # 验证不消耗提示次数且写入了 problem.last_verification
        st1 = stu.get(f"/api/desk/sessions/{sid}").get_json()
        assert st1["problem"]["hints_used"] == 0
        assert st1["problem"]["last_verification"]["verdict"] == "correct"

        # 4. 测试 minor_slip + 超过 45 字尾部的答案泄露必须被全文防泄题守卫拦截！
        mock_sol.verify_solution.return_value = {
            "verdict": "minor_slip",
            "feedback": "你前面公式写得非常规范，思路完全走对了，只是最后一步单位换算漏了一个零，正确答案应是 4.5 N 哦！",
            "first_issue_line": "第2行应得 4.5",
            "highlight_draft": True,
        }
        r_slip = stu.post(f"/api/desk/sessions/{sid}/verify-solution", json={})
        assert r_slip.status_code == 200
        body_slip = r_slip.get_json()
        assert body_slip["verdict"] == "minor_slip"
        assert "4.5" not in body_slip["feedback"]
        assert "4.5" not in body_slip["first_issue_line"]
        assert body_slip["draft_region"] is not None
        assert "第2行代入" in body_slip["draft_region"]["label"]

        # 仍消耗 0 次提示配额
        st2 = stu.get(f"/api/desk/sessions/{sid}").get_json()
        assert st2["problem"]["hints_used"] == 0

    # 5. 新落笔到达时，自动清空旧核对结果
    with patch("routes.desk._run_draft_analyze_bg"):
        stu.post(
            f"/api/desk/sessions/{sid}/draft-frame",
            json={"image_b64": jpeg_b64, "has_new_stroke": True},
        )
    st3 = stu.get(f"/api/desk/sessions/{sid}").get_json()
    assert st3["problem"]["last_verification"] is None


def test_camera_telemetry_upload_and_public_state(app_ctx):
    stu, _parent, _upload_dir = app_ctx
    sess = stu.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    pair_code = sess["pair_code"]

    # 使用一次性配对码配对灯杆手机
    cam_client = stu.application.test_client()
    r_pair = cam_client.post("/api/desk/pair", json={"code": pair_code, "client": "ios-app"})
    assert r_pair.status_code == 200
    cam_token = r_pair.get_json()["camera_token"]

    # 非法 camera token 被拒
    r_bad = cam_client.post(
        f"/api/desk/sessions/{sid}/camera-telemetry",
        headers={"X-Desk-Camera-Token": "bad-token"},
        json={"battery_pct": 12, "charging": False, "thermal": "serious"},
    )
    assert r_bad.status_code == 401

    # 合法灯杆遥测上报成功并同步至 iPad public_state
    r_ok = cam_client.post(
        f"/api/desk/sessions/{sid}/camera-telemetry",
        headers={"X-Desk-Camera-Token": cam_token},
        json={"battery_pct": 16, "charging": False, "thermal": "serious"},
    )
    assert r_ok.status_code == 200

    st = stu.get(f"/api/desk/sessions/{sid}").get_json()
    assert st["camera_telemetry"]["battery_pct"] == 16
    assert st["camera_telemetry"]["charging"] is False
    assert st["camera_telemetry"]["thermal"] == "serious"


def test_printable_worksheet_pdf_and_base64_zero_answer_leak(app_ctx):
    stu, parent, upload_dir = app_ctx

    # 准备 1 张真实原题 PNG + 2 道未掌握错题（含敏感答案与解析）+ 1 道已掌握错题（应排除）
    rel_img = "desk_clean_v30_test.jpg"
    (upload_dir / rel_img).write_bytes(_make_jpeg_bytes(640, 320, (250, 250, 250)))

    with db_mod.db() as conn:
        stu_row = conn.execute("SELECT id FROM users WHERE username = 'v30_stu'").fetchone()
        uid = int(stu_row["id"])
        conn.execute(
            """INSERT INTO mistakes
               (owner_user_id, subject, question_text, wrong_answer, correct_answer, solution_steps,
                reason, knowledge_point, image_path, mastered)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)""",
            (
                uid,
                "数学",
                "如图，在 Rt△ABC 中求斜边上的高。",
                "3",
                "SECRET_ANS_9981",
                "SECRET_SOLUTION_STEP_XYZ",
                "思路错误",
                "相似三角形判定",
                rel_img,
            ),
        )
        conn.execute(
            """INSERT INTO mistakes
               (owner_user_id, subject, question_text, wrong_answer, correct_answer, solution_steps,
                reason, knowledge_point, mastered)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)""",
            (
                uid,
                "科学",
                "把质量为 200g 的金属块浸没在水中，求所受浮力。",
                "1N",
                "SECRET_SCI_ANS_7742",
                "SECRET_SCI_STEPS",
                "概念不清",
                "浮力综合",
            ),
        )
        conn.execute(
            """INSERT INTO mistakes
               (owner_user_id, subject, question_text, correct_answer, reason, knowledge_point, mastered)
               VALUES (?, ?, ?, ?, ?, ?, 1)""",
            (uid, "数学", "已掌握的题不应出现在重做卷", "42", "粗心", "一元二次方程"),
        )

    # 家长访问重做卷应被 student_only 拒绝
    assert parent.get("/api/desk/printable-worksheet/meta").status_code == 403
    assert parent.get("/api/desk/printable-worksheet.pdf").status_code == 403

    # 学生拉取 meta：共 2 题、1 页（排除已掌握题）
    r_meta = stu.get("/api/desk/printable-worksheet/meta?days=14")
    assert r_meta.status_code == 200
    meta = r_meta.get_json()
    assert meta["count"] == 2
    assert meta["pages"] == 1
    assert any(it["has_image"] for it in meta["items"])
    assert any(it["subject"] == "科学" for it in meta["items"])

    # 仅筛选科学科目：1 题
    r_sci = stu.get("/api/desk/printable-worksheet/meta?days=14&subject=%E7%A7%91%E5%AD%A6")
    assert r_sci.status_code == 200
    assert r_sci.get_json()["count"] == 1

    # 直接下载 A4 PDF 字节流，确认传入渲染器的条目绝不带 correct_answer / solution_steps
    captured_items: list[dict] = []
    import routes.desk as desk_route_mod

    orig_builder = desk_route_mod.build_printable_worksheet_pdf

    def _spy_builder(items, **kwargs):
        captured_items.extend(items)
        return orig_builder(items, **kwargs)

    with patch.object(desk_route_mod, "build_printable_worksheet_pdf", side_effect=_spy_builder):
        r_pdf = stu.get("/api/desk/printable-worksheet.pdf?days=14")
        assert r_pdf.status_code == 200
        assert r_pdf.mimetype == "application/pdf"
        assert r_pdf.data.startswith(b"%PDF-")
        assert len(r_pdf.data) > 1000

    assert len(captured_items) == 2
    for it in captured_items:
        assert "correct_answer" not in it
        assert "solution_steps" not in it
        assert "SECRET_ANS_9981" not in str(it)
        assert "SECRET_SCI_ANS_7742" not in str(it)

    # base64 JSON 模式（供 iOS 原生 AirPrint / Share Sheet 导出）
    r_b64 = stu.get("/api/desk/printable-worksheet.pdf?days=14&format=base64")
    assert r_b64.status_code == 200
    j = r_b64.get_json()
    assert j["ok"] is True
    assert j["count"] == 2
    assert j["pages"] == 1
    assert j["filename"].endswith(".pdf")
    raw_pdf = base64.b64decode(j["pdf_base64"])
    assert raw_pdf.startswith(b"%PDF-")
