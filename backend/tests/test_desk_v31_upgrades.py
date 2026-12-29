"""Build 31 端到端升级测试：
1. 科学全链路闭环：start-from-mistake 保留科学科目 + finish-problem summary 携带 subject + yesterday-review 返回 subject + parent_weekly_summary 动态适配数学/科学
2. verify-solution 等待在途 T0 blueprint 完成并生效防泄题词表
3. evening-plan 保留科目字段 + printable-worksheet.pdf 支持 limit=10（最多 12 题）
"""
from __future__ import annotations

import base64
import datetime as dt
import io
import os
import sys
import threading
import time
from pathlib import Path
from unittest.mock import patch

import pytest
from PIL import Image

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ["EDU_TEST_MODE"] = "1"
os.environ["EDU_SECRET_KEY"] = "test-secret-key-for-v31"

import constants as const_mod  # noqa: E402
import db as db_mod  # noqa: E402
from app import create_app  # noqa: E402
from desk_store import desk_store  # noqa: E402


def _make_jpeg_bytes(w: int = 320, h: int = 240) -> bytes:
    img = Image.new("RGB", (w, h), (244, 244, 244))
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=80)
    return buf.getvalue()


@pytest.fixture()
def v31_client(tmp_path, monkeypatch):
    test_db = tmp_path / "edu_v31.db"
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(db_mod, "DB_PATH", test_db)
    monkeypatch.setattr(const_mod, "UPLOAD_DIR", upload_dir)
    desk_store._db_path = tmp_path / "desk_runtime_v31.db"
    desk_store._initialized = False
    db_mod.init_db()
    desk_store.clear_all()

    app = create_app()
    app.config["TESTING"] = True
    stu = app.test_client()
    r = stu.post(
        "/api/auth/register",
        json={
            "username": "v31_stu",
            "password": "password123",
            "display_name": "初三科学同学",
            "role": "student",
            "stage": "初三下",
        },
    )
    assert r.status_code in (200, 201)
    tok = (r.get_json() or {}).get("token")
    if tok:
        stu.environ_base["HTTP_AUTHORIZATION"] = f"Bearer {tok}"
    yield stu
    desk_store.clear_all()


def test_science_full_loop_redo_finish_yesterday_review_and_parent_weekly(v31_client):
    stu = v31_client
    with db_mod.db() as conn:
        uid = int(conn.execute("SELECT id FROM users WHERE username='v31_stu'").fetchone()["id"])
        cur = conn.execute(
            """INSERT INTO mistakes
               (owner_user_id, subject, question_text, reason, knowledge_point, mastered)
               VALUES (?, '科学', '向稀盐酸与氯化铜混合溶液中滴加氢氧化钠溶液，求沉淀质量变化。', '思路错误', '酸碱盐复分解', 0)""",
            (uid,),
        )
        mid = int(cur.lastrowid)

    # 1. 从科学错题一键上灯杆重做：必须保留 subject='科学'
    sess = stu.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    r_redo = stu.post(
        f"/api/desk/sessions/{sid}/start-from-mistake",
        json={"mistake_id": mid, "scaffold_mode": "fading_1"},
    )
    assert r_redo.status_code == 200
    st = r_redo.get_json()
    assert st["problem"]["subject"] == "科学"
    assert st["problem"]["problem_extract"]["subject"] == "科学"

    # 2. 体面止损收笔：summary 必须显式携带 subject='科学'
    r_fin = stu.post(
        f"/api/desk/sessions/{sid}/finish-problem",
        json={"parked": True, "park_note": "优先反应顺序卡壳", "stuck_reason": "concept_gap"},
    )
    assert r_fin.status_code == 200
    fin = r_fin.get_json()
    assert fin["summary"]["subject"] == "科学"

    # 3. 将该 log 日期设为昨天，验证 yesterday-review 返回 subject='科学'
    yesterday = (dt.date.today() - dt.timedelta(days=1)).isoformat()
    with db_mod.db() as conn:
        conn.execute(
            "UPDATE desk_problem_logs SET study_date = ? WHERE id = ?",
            (yesterday, fin["log_id"]),
        )
    rev = stu.get("/api/desk/yesterday-review?limit=3&days=3").get_json()
    assert len(rev["items"]) == 1
    assert rev["items"][0]["subject"] == "科学"

    # 4. 家长周报应体现科学而非硬编码数学
    # 设为白天时间（非晚间）以触发 total_problems 句式
    with db_mod.db() as conn:
        conn.execute(
            "UPDATE desk_problem_logs SET created_at = ? WHERE id = ?",
            (f"{yesterday} 02:00:00", fin["log_id"]),
        )
    wk = stu.get("/api/desk/parent-weekly-summary").get_json()
    assert "科学" in wk["sentences"][0]


def test_verify_solution_waits_for_inflight_t0_blueprint(v31_client):
    stu = v31_client
    sess = stu.post("/api/desk/sessions", json={"experiment_mode": "B_vision", "default_subject": "科学"}).get_json()
    sid = sess["session_id"]
    prob = stu.post(f"/api/desk/sessions/{sid}/problem", json={"label": "电功率第 30 题", "subject": "科学"}).get_json()["problem"]
    pid = prob["problem_id"]

    jpeg_b64 = "data:image/jpeg;base64," + base64.b64encode(_make_jpeg_bytes()).decode("ascii")
    with patch("routes.desk._run_t0_presolve_bg"):
        assert stu.post(f"/api/desk/sessions/{sid}/clean-frame", json={"image_b64": jpeg_b64}).status_code in (200, 202)
    with patch("routes.desk._run_draft_analyze_bg"):
        assert stu.post(f"/api/desk/sessions/{sid}/draft-frame", json={"image_b64": jpeg_b64, "has_new_stroke": True}).status_code == 200

    # 将蓝图设为 solving 中，并在 0.18 秒后由后台线程落盘（携带敏感答案 880W）
    desk_store.update_problem_extract(
        sid,
        pid,
        {"subject": "科学", "topic_tag": "电功率", "problem_text": "求加热档电功率", "legible": True},
    )

    def _finish_t0():
        time.sleep(0.18)
        desk_store.update_blueprint(
            sid,
            pid,
            {"final_answer_tokens": ["880", "880W"], "forbidden_constructions": []},
            ok=True,
        )

    t = threading.Thread(target=_finish_t0, daemon=True)
    t.start()

    with (
        patch("routes.desk.get_desk_vision") as mv,
        patch("routes.desk.get_desk_solver") as ms,
    ):
        mv.return_value.configured.return_value = True
        mv.return_value.analyze_draft.return_value = {
            "occluded": False,
            "legible": True,
            "confidence": 0.9,
            "student_steps": ["P = U^2/R = 440W"],
        }
        ms.return_value.configured.return_value = True
        ms.return_value.verify_solution.return_value = {
            "verdict": "minor_slip",
            "feedback": "电阻并错了，正确电功率应该是 880W 才对",
            "first_issue_line": "并联合阻算错",
            "highlight_draft": True,
        }
        r = stu.post(f"/api/desk/sessions/{sid}/verify-solution", json={})
        t.join(timeout=2.0)
        assert r.status_code == 200
        body = r.get_json()
        assert body["verdict"] == "minor_slip"
        # 等到了后台落盘的 880 词表，成功拦截答案泄露！
        assert "880" not in body["feedback"]


def test_evening_plan_subject_preservation_and_pdf_limit_10(v31_client):
    stu = v31_client
    r_plan = stu.put(
        "/api/desk/evening-plan",
        json={
            "target_finish_time": "22:30",
            "items": [
                {"id": "i1", "title": "科学电路压轴", "kind": "hard", "subject": "科学", "est_min": 12},
                {"id": "i2", "title": "数学基础卷", "kind": "base", "subject": "数学", "est_min": 20},
            ],
            "sort_easy_first": True,
        },
    )
    assert r_plan.status_code == 200
    items = r_plan.get_json()["plan"]["items"]
    assert items[0]["subject"] == "数学"
    assert items[1]["subject"] == "科学"

    # 插入 10 道未掌握错题，验证 printable-worksheet/meta?limit=10 能返回 10 题（5 页）
    with db_mod.db() as conn:
        uid = int(conn.execute("SELECT id FROM users WHERE username='v31_stu'").fetchone()["id"])
        for idx in range(10):
            conn.execute(
                """INSERT INTO mistakes (owner_user_id, subject, question_text, reason, knowledge_point, mastered)
                   VALUES (?, ?, ?, '粗心', '浮力综合', 0)""",
                (uid, "科学" if idx % 2 == 0 else "数学", f"测试错题 #{idx + 1}"),
            )
    meta = stu.get("/api/desk/printable-worksheet/meta?days=14&limit=10").get_json()
    assert meta["count"] == 10
    assert meta["pages"] == 5


def test_build64_physics_mistake_redo_maps_to_science_persona(v31_client):
    stu = v31_client
    with db_mod.db() as conn:
        uid = int(conn.execute("SELECT id FROM users WHERE username='v31_stu'").fetchone()["id"])
        cur = conn.execute(
            """INSERT INTO mistakes
               (owner_user_id, subject, question_text, reason, knowledge_point, mastered)
               VALUES (?, '物理', '求动滑轮机械效率。', '漏算额外功', '机械效率', 0)""",
            (uid,),
        )
        mid = int(cur.lastrowid)
    sess = stu.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    r_redo = stu.post(
        f"/api/desk/sessions/{sess['session_id']}/start-from-mistake",
        json={"mistake_id": mid, "scaffold_mode": "fading_1"},
    )
    assert r_redo.status_code == 200
    assert r_redo.get_json()["problem"]["subject"] == "科学"


def test_build65_mistakes_keyword_search_and_like_escape(v31_client):
    stu = v31_client
    with db_mod.db() as conn:
        uid = int(conn.execute("SELECT id FROM users WHERE username='v31_stu'").fetchone()["id"])
        conn.executemany(
            """INSERT INTO mistakes
               (owner_user_id, subject, exam_name, question_text, wrong_answer, correct_answer, reason, knowledge_point, mastered)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)""",
            [
                (uid, "物理", "期中卷", "动滑轮机械效率计算", "66.7%", "75%", "漏额外功", "机械效率"),
                (uid, "英语", "Unit 5", "Where is Tom? He ___ to the library.", "has been", "has gone", "时态混淆", "现在完成时"),
            ],
        )

    r1 = stu.get("/api/mistakes?mastered=0&q=机械效率")
    assert r1.status_code == 200
    items1 = r1.get_json()
    assert len(items1) == 1
    assert items1[0]["subject"] == "物理"
    assert r1.headers.get("X-Total-Count") == "1"

    # LIKE wildcard % must be escaped so searching "75%" matches only literal "75%"
    r2 = stu.get("/api/mistakes?mastered=0&q=75%25")
    assert r2.status_code == 200
    assert len(r2.get_json()) == 1
    assert r2.get_json()[0]["subject"] == "物理"

    r3 = stu.get("/api/mistakes?mastered=0&subject=英语&q=library")
    assert r3.status_code == 200
    assert len(r3.get_json()) == 1
    assert r3.get_json()[0]["knowledge_point"] == "现在完成时"
