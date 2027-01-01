"""产品开发反馈与 reva-hub 队列端到端测试."""
from __future__ import annotations

import base64
import hashlib
import io
import json
import threading
import time

from PIL import Image
from werkzeug.security import generate_password_hash


def _make_png_b64() -> str:
    buf = io.BytesIO()
    Image.new("RGB", (32, 32), color=(17, 87, 56)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def test_feedback_redaction_route_whitelist_and_image_validation(client, helpers):
    student = helpers.register_student(client, username="fb_stu", name="小明")
    raw_secret_jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcDEF1234567890"

    # 1. 合法 PNG + 敏感信息脱敏 + 动态路由归一化
    resp = client.post(
        "/api/dev-feedback",
        json={
            "category": "ui",
            "surface": "mobile",
            "route": "/mistakes/98765?token=supersecret123#top",
            "description": (
                f"公式在横屏下裁切 Bearer secretToken123456 "
                f"jwt={raw_secret_jwt} 联系 13812345678 foo@bar.com"
            ),
            "screenshot_base64": _make_png_b64(),
            "app_diagnostics": {"appVersion": "1.0", "buildNumber": "67", "platform": "ios", "secretKey": "dropme"},
            "network_breadcrumbs": [
                {"method": "GET", "path": "/api/mistakes/999?token=abc", "status": 200, "duration_ms": 42}
            ],
            "error_breadcrumbs": [
                {"name": "RenderError", "message": "failed with Bearer abcd1234567890", "route": "/mistakes/12"}
            ],
            "extra_context": {"source_entry": "agent_chat", "draft_id": "dfb_dedupe_01", "target_mode": "antigravity"},
        },
    )
    assert resp.status_code == 201, resp.get_json()
    item = resp.get_json()
    assert item["route"] == "/mistakes/:id"
    assert "secretToken123456" not in item["description"]
    assert raw_secret_jwt not in item["description"]
    assert "13812345678" not in item["description"]
    assert "foo@bar.com" not in item["description"]
    # 非管理员自动降级 target_mode
    assert item["target_mode"] == "issue"
    assert item["image_count"] == 1
    assert item["stage"] == "queued"

    # 2. 同 draft_id 幂等去重，返回已有记录不新增
    dup = client.post(
        "/api/dev-feedback",
        json={
            "category": "ui",
            "surface": "mobile",
            "description": "重复提交尝试",
            "extra_context": {"draft_id": "dfb_dedupe_01"},
        },
    )
    assert dup.status_code == 200
    assert dup.get_json()["id"] == item["id"]

    # 3. 伪造非图片魔数应被 400 拒绝
    bad_img = client.post(
        "/api/dev-feedback",
        json={
            "category": "bug",
            "surface": "web",
            "description": "上传文本伪装图片",
            "screenshot_base64": base64.b64encode(b"<html>not an image</html>").decode("ascii"),
        },
    )
    assert bad_img.status_code == 400
    assert bad_img.get_json()["error"] == "unsupported_image_format"

    # 4. 删号时同步清理反馈截图目录
    import constants
    user_dir = constants.DEV_FEEDBACK_UPLOAD_DIR / str(student["id"])
    assert user_dir.exists() and any(user_dir.iterdir())
    del_resp = client.delete("/api/auth/me", json={"password": "alice1234"})
    assert del_resp.status_code == 200
    assert not user_dir.exists()


def test_parent_feedback_text_only_and_actor_isolation(client, helpers):
    stu = helpers.register_student(client, username="stu_p", name="学生A")
    helpers.logout(client)
    p_resp = helpers.register_parent(client, stu["join_code"], username="mom_p", name="妈妈A")
    assert p_resp.status_code == 200
    parent = p_resp.get_json()["user"]

    # 家长附图被严格拒绝 403
    blocked = client.post(
        "/api/dev-feedback",
        json={
            "category": "ui",
            "surface": "mobile",
            "description": "想附图反馈",
            "screenshot_base64": _make_png_b64(),
        },
    )
    assert blocked.status_code == 403
    assert blocked.get_json()["error"] == "parent_screenshot_not_allowed"

    # 家长纯文字反馈成功，且丢弃自动面包屑与 trace_anchors
    ok = client.post(
        "/api/dev-feedback",
        json={
            "category": "idea",
            "surface": "mobile",
            "route": "/trends",
            "description": "希望趋势页增加按学期对比切换",
            "network_breadcrumbs": [{"method": "GET", "path": "/api/exams", "status": 200}],
            "error_breadcrumbs": [{"message": "some err"}],
            "extra_context": {"trace_anchors": {"conversation_id": "99"}},
        },
    )
    assert ok.status_code == 201
    fb_id = ok.get_json()["id"]

    from db import db
    with db() as conn:
        row = conn.execute("SELECT * FROM dev_feedback_items WHERE id = ?", (fb_id,)).fetchone()
        assert row["actor_user_id"] == parent["id"]
        assert row["actor_role"] == "parent"
        assert json.loads(row["network_breadcrumbs"]) == []
        assert json.loads(row["error_breadcrumbs"]) == []
        assert "trace_anchors" not in json.loads(row["extra_context"])

    # 学生账号看不到家长提交的反馈，且无法回复
    helpers.logout(client)
    helpers.login(client, "stu_p", "alice1234")
    mine = client.get("/api/dev-feedback/mine").get_json()["items"]
    assert mine == []
    forbid = client.post(f"/api/dev-feedback/{fb_id}/reply", json={"action": "reply", "text": "越权回复"})
    assert forbid.status_code == 403


def test_hub_admin_token_contract_cocreation_and_sse(client, helpers, monkeypatch):
    raw_hub_token = "edu-hub-super-secret-token-2026-abcdef1234567890"
    tok_sha = hashlib.sha256(raw_hub_token.encode("utf-8")).hexdigest()
    monkeypatch.setenv("EDU_HUB_ADMIN_TOKEN_SHA256", tok_sha)

    stu = helpers.register_student(client, username="hub_stu", name="小华")
    monkeypatch.setenv("EDU_ADMIN_USER_IDS", str(stu["id"]))

    # 管理员本人可用 target_mode=antigravity
    create_resp = client.post(
        "/api/dev-feedback",
        json={
            "category": "idea",
            "surface": "web",
            "route": "/agent",
            "description": "给问小趋势增加快捷清空按钮",
            "screenshot_base64": _make_png_b64(),
            "target_mode": "antigravity",
            "antigravity_remote": {"slash_command": "/plan", "workspace_mode": "worktree"},
        },
    )
    assert create_resp.status_code == 201
    fid = create_resp.get_json()["id"]
    assert create_resp.get_json()["target_mode"] == "antigravity"

    # 匿名无 Token 调 admin 接口 -> 401
    anon_client = client.application.test_client()
    assert anon_client.get("/api/admin/dev-feedback").status_code == 401

    # 错误 Hub Token -> 401
    assert anon_client.get(
        "/api/admin/dev-feedback",
        headers={"Authorization": "Bearer wrong-token"},
    ).status_code == 401

    # 正确 Hub Token 拉取列表，字段与 reva-hub/backend_sync.py 100% 兼容
    hub_headers = {"Authorization": f"Bearer {raw_hub_token}"}
    listed = anon_client.get("/api/admin/dev-feedback?status=pending&limit=50&after_id=0", headers=hub_headers)
    assert listed.status_code == 200
    body = listed.get_json()
    assert body["has_more"] is False
    assert len(body["items"]) == 1
    it = body["items"][0]
    assert it["id"] == fid
    assert it["screenshot_mime"] == "image/png"
    assert isinstance(it["screenshot_base64"], str) and len(it["screenshot_base64"]) > 20
    assert it["cocreation_thread"] == []
    assert it["user_resolution"] == "none"
    assert it["extra_context"]["antigravity_remote"]["slash_command"] == "/plan"

    # Hub ack
    ack = anon_client.post(
        f"/api/admin/dev-feedback/{fid}/ack",
        json={"hub_request_id": "REQ-20261231-001"},
        headers=hub_headers,
    )
    assert ack.status_code == 200
    assert ack.get_json()["feedback_status"] == "acked"
    assert ack.get_json()["hub_request_id"] == "REQ-20261231-001"

    # Hub 回写讨论方案
    st = anon_client.post(
        f"/api/admin/dev-feedback/{fid}/status",
        json={
            "hub_status": "discussing",
            "system_reply": "方案：在顶部右侧增加「新建对话」按钮，是否确认？",
            "quick_options": ["确认方案", "放到菜单里"],
        },
        headers=hub_headers,
    )
    assert st.status_code == 200

    # 用户查询 /mine 看到方案讨论中与追问
    mine = client.get("/api/dev-feedback/mine").get_json()["items"]
    assert mine[0]["stage"] == "discussing"
    assert len(mine[0]["cocreation_thread"]) == 1
    assert mine[0]["pending_interaction"]["quick_options"] == ["确认方案", "放到菜单里"]

    # 用户点确认方案 -> feedback_status 翻回 pending 唤醒 hub，user_resolution=plan_confirmed
    rep = client.post(
        f"/api/dev-feedback/{fid}/reply",
        json={"action": "confirm_plan", "text": "同意，按顶部按钮做"},
    )
    assert rep.status_code == 200
    rep_data = rep.get_json()
    assert rep_data["feedback_status"] == "pending"
    assert rep_data["user_resolution"] == "plan_confirmed"
    assert len(rep_data["cocreation_thread"]) == 2

    # Hub 再次拉取 pending 看到最新 co-creation 线程与 plan_confirmed
    listed2 = anon_client.get("/api/admin/dev-feedback?status=pending", headers=hub_headers).get_json()
    assert len(listed2["items"]) == 1
    assert listed2["items"][0]["user_resolution"] == "plan_confirmed"
    assert len(listed2["items"][0]["cocreation_thread"]) == 2

    # 验证 SSE 流在后台新增反馈后发射严格 6 字段脱敏事件
    # 先把 fid ack 掉让基线干净
    anon_client.post(f"/api/admin/dev-feedback/{fid}/ack", json={"hub_request_id": "REQ-1"}, headers=hub_headers)

    def _submit_delayed():
        time.sleep(0.15)
        with client.application.test_client() as c2:
            c2.post("/api/auth/login", json={"username": "hub_stu", "password": "alice1234"})
            c2.post(
                "/api/dev-feedback",
                json={"category": "bug", "surface": "mobile", "route": "/desk", "description": "绝密正文不应出现在SSE里"},
            )

    t = threading.Thread(target=_submit_delayed, daemon=True)
    t.start()
    sse_resp = anon_client.get("/api/admin/dev-feedback/events?max_seconds=2", headers=hub_headers)
    assert sse_resp.status_code == 200
    raw_sse = sse_resp.get_data(as_text=True)
    t.join(timeout=3)
    assert "event: dev_feedback.created" in raw_sse
    assert "绝密正文不应出现在SSE里" not in raw_sse
    # 校验 payload 字段严格为 6 个
    for line in raw_sse.splitlines():
        if line.startswith("data: "):
            obj = json.loads(line[6:])
            if obj.get("event") == "dev_feedback.created":
                assert set(obj.keys()) == {"event", "feedback_id", "category", "surface", "route", "created_at"}
                assert obj["route"] == "/desk"


def test_review_demo_feedback_isolated_from_production_hub_queue(client, helpers, monkeypatch):
    demo = helpers.register_student(client, username="appreview_demo", name="示例学生")
    raw_hub_token = "edu-hub-token-sandbox-check-0123456789"
    monkeypatch.setenv("EDU_HUB_ADMIN_TOKEN_SHA256", hashlib.sha256(raw_hub_token.encode()).hexdigest())
    monkeypatch.setenv("EDU_REVIEW_DEMO_USERNAME", "appreview@executor.life")
    monkeypatch.setenv("EDU_REVIEW_DEMO_PASSWORD_HASH", generate_password_hash("DemoPass!2026"))
    monkeypatch.setenv("EDU_REVIEW_DEMO_USER_ID", str(demo["id"]))

    resp = client.post(
        "/api/dev-feedback",
        json={"category": "bug", "surface": "mobile", "description": "审核员测试提反馈"},
    )
    assert resp.status_code == 201
    body = resp.get_json()
    assert body["sandbox_demo"] is True
    assert body["feedback_status"] == "acked"

    # 生产 reva-hub 拉取 pending 不会拿到审核演示沙盒记录
    anon = client.application.test_client()
    listed = anon.get(
        "/api/admin/dev-feedback?status=pending",
        headers={"Authorization": f"Bearer {raw_hub_token}"},
    ).get_json()
    assert listed["items"] == []


def test_feedback_rate_limit_enforced(client, helpers):
    helpers.register_student(client, username="rl_stu", name="限流测试")
    for idx in range(5):
        r = client.post(
            "/api/dev-feedback",
            json={"category": "ux", "surface": "web", "description": f"反馈条目 {idx}"},
        )
        assert r.status_code == 201
    r6 = client.post(
        "/api/dev-feedback",
        json={"category": "ux", "surface": "web", "description": "超过限流条目"},
    )
    assert r6.status_code == 429
    assert r6.get_json()["error"] == "rate_limited"


def test_single_feedback_refresh_isolation_and_idempotent_retry_free_of_rate_limit(client, helpers):
    stu_a = helpers.register_student(client, username="ref_stu_a", name="刷新同学A")
    # 同一 draft_id 连续重传 6 次应幂等返回 200 且不触发 429 限流
    first = client.post(
        "/api/dev-feedback",
        json={
            "category": "bug",
            "surface": "web",
            "route": "/agent",
            "description": "幂等重传测试描述",
            "draft_id": "dfb_idem_free_001",
        },
    )
    assert first.status_code == 201
    fid = first.get_json()["id"]
    for _ in range(6):
        dup = client.post(
            "/api/dev-feedback",
            json={
                "category": "bug",
                "surface": "web",
                "route": "/agent",
                "description": "幂等重传测试描述",
                "draft_id": "dfb_idem_free_001",
            },
        )
        assert dup.status_code == 200
        assert dup.get_json()["id"] == fid

    # 本人可单条刷新最新状态
    got = client.get(f"/api/dev-feedback/{fid}")
    assert got.status_code == 200
    assert got.get_json()["id"] == fid
    assert client.get("/api/dev-feedback/999999").status_code == 404

    # 切到其他账号（哪怕绑定家长）禁止越权读取他人反馈单条详情（统一返回 404 防 ID 枚举）
    helpers.logout(client)
    helpers.register_parent(client, stu_a["join_code"], username="ref_mom_a", name="妈妈A")
    assert client.get(f"/api/dev-feedback/{fid}").status_code == 404

    # 验证 /reply 限流生效 (15 次后第 16 次 429)
    parent_fb = client.post(
        "/api/dev-feedback",
        json={"category": "ux", "surface": "mobile", "description": "家长本人提交的建议"},
    ).get_json()["id"]
    for i in range(15):
        r = client.post(f"/api/dev-feedback/{parent_fb}/reply", json={"action": "reply", "text": f"补充 {i}"})
        assert r.status_code == 200
    r16 = client.post(f"/api/dev-feedback/{parent_fb}/reply", json={"action": "reply", "text": "超限回复"})
    assert r16.status_code == 429
    assert r16.get_json()["error"] == "rate_limited"

