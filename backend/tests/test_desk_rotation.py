"""下一笔 · 摄像头画面旋转持久化、即时帧旋转与原题就地旋转测试."""
from __future__ import annotations

from io import BytesIO
from PIL import Image


def _make_rect_jpeg(width: int, height: int) -> bytes:
    """生成带明显左上红色标记的不对称矩形 JPEG，便于验证旋转方向与宽高互换."""
    img = Image.new("RGB", (width, height), color=(245, 245, 245))
    # 左上角涂一块纯红（顺时针 90° 后应落到右上角）
    for x in range(0, min(32, width)):
        for y in range(0, min(32, height)):
            img.putpixel((x, y), (240, 10, 10))
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=92)
    return buf.getvalue()


def test_camera_rotation_persists_across_new_sessions(client, helpers):
    helpers.register_student(client, username="rot_persist_kid")
    s1 = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid1 = s1["session_id"]
    assert s1["camera_settings"]["rotation"] == 0

    r = client.post(
        f"/api/desk/sessions/{sid1}/camera-settings",
        json={"rotation": 270, "zoom": 1.5, "exposure": "anti_glare", "live_view": True},
    )
    assert r.status_code == 200
    assert r.get_json()["camera_settings"]["rotation"] == 270

    # 结束旧会话并开启新会话：自动恢复上次旋转角度/变焦/曝光（但不自动开启实时流）
    assert client.post(f"/api/desk/sessions/{sid1}/end").status_code == 200
    s2 = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    assert s2["camera_settings"]["rotation"] == 270
    assert s2["camera_settings"]["zoom"] == 1.5
    assert s2["camera_settings"]["exposure"] == "anti_glare"
    assert s2["camera_settings"]["live_view"] is False


def test_camera_settings_instant_rotates_buffered_live_and_preview_frames(client, helpers):
    helpers.register_student(client, username="rot_instant_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    cam_token = client.post("/api/desk/pair", json={"code": sess["pair_code"]}).get_json()["camera_token"]

    # 开启实时画面并上传竖屏 (200x400) 实时帧与预览帧
    assert client.post(f"/api/desk/sessions/{sid}/camera-settings", json={"live_view": True}).status_code == 200
    portrait_jpg = _make_rect_jpeg(200, 400)

    r_live = client.post(
        f"/api/desk/sessions/{sid}/live-frame",
        data={"file": (BytesIO(portrait_jpg), "live.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token, "X-Desk-Frame-Rotation": "0"},
    )
    assert r_live.status_code == 200
    rev1 = r_live.get_json()["live_revision"]

    r_prev = client.post(
        f"/api/desk/sessions/{sid}/preview-frame",
        data={"file": (BytesIO(portrait_jpg), "preview.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token, "X-Desk-Frame-Rotation": "0"},
    )
    assert r_prev.status_code == 200
    prev_rev1 = r_prev.get_json()["preview_revision"]

    # 观测台顺时针旋转 90° -> 服务端立刻旋转内存中已有 live 与 preview 帧并递增版本号
    r_rot = client.post(f"/api/desk/sessions/{sid}/camera-settings", json={"rotation": 90})
    assert r_rot.status_code == 200
    st = r_rot.get_json()
    assert st["live_revision"] > rev1
    assert st["preview_revision"] > prev_rev1

    meta = client.get(f"/api/desk/sessions/{sid}/live-frame?meta=1").get_json()
    assert meta["rotation"] == 90
    assert meta["live_revision"] == st["live_revision"]

    # 验证旋转后的像素宽高互换 (400x200) 且原左上角红色落到右上角 (顺时针 90°)
    live_bytes = client.get(f"/api/desk/sessions/{sid}/live-frame").data
    with Image.open(BytesIO(live_bytes)) as live_img:
        assert live_img.size == (400, 200)
        tr_r, tr_g, tr_b = live_img.getpixel((385, 15))
        assert tr_r > 180 and tr_g < 60 and tr_b < 60

    prev_bytes = client.get(f"/api/desk/sessions/{sid}/preview-frame").data
    with Image.open(BytesIO(prev_bytes)) as prev_img:
        assert prev_img.size == (400, 200)


def test_uploaded_frame_rotation_reconciliation_prevents_flicker_and_double_rotation(client, helpers):
    helpers.register_student(client, username="rot_reconcile_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    cam_token = client.post("/api/desk/pair", json={"code": sess["pair_code"]}).get_json()["camera_token"]

    assert client.post(
        f"/api/desk/sessions/{sid}/camera-settings",
        json={"live_view": True, "rotation": 90},
    ).status_code == 200

    # 1. 在途旧帧（相机还没拉到 90°，声明 X-Desk-Frame-Rotation: 0）-> 后端自动补转 90° 成横屏 400x200
    portrait_jpg = _make_rect_jpeg(200, 400)
    r1 = client.post(
        f"/api/desk/sessions/{sid}/live-frame",
        data={"file": (BytesIO(portrait_jpg), "live.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token, "X-Desk-Frame-Rotation": "0"},
    )
    assert r1.status_code == 200
    with Image.open(BytesIO(client.get(f"/api/desk/sessions/{sid}/live-frame").data)) as img1:
        assert img1.size == (400, 200)

    # 2. 相机已按 90° 转正后上传横屏 400x200（声明 X-Desk-Frame-Rotation: 90）-> 零二次旋转，保持 400x200
    landscape_jpg = _make_rect_jpeg(400, 200)
    r2 = client.post(
        f"/api/desk/sessions/{sid}/live-frame",
        data={"file": (BytesIO(landscape_jpg), "live.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token, "X-Desk-Frame-Rotation": "90"},
    )
    assert r2.status_code == 200
    with Image.open(BytesIO(client.get(f"/api/desk/sessions/{sid}/live-frame").data)) as img2:
        assert img2.size == (400, 200)

    # 3. 兼容旧版 Build 45 客户端（不传 X-Desk-Frame-Rotation 头）-> 直接原样保留，绝不二次旋转
    r3 = client.post(
        f"/api/desk/sessions/{sid}/live-frame",
        data={"file": (BytesIO(landscape_jpg), "live.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert r3.status_code == 200
    with Image.open(BytesIO(client.get(f"/api/desk/sessions/{sid}/live-frame").data)) as img3:
        assert img3.size == (400, 200)


def test_camera_token_syncs_rotation_with_privacy_guard_and_parent_denied(client, helpers):
    stu = helpers.register_student(client, username="rot_cam_sync_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    cam_token = client.post("/api/desk/pair", json={"code": sess["pair_code"]}).get_json()["camera_token"]

    # 相机端本地点旋转，可同步 rotation/zoom/exposure，但绝不允许越权开启 live_view 或触发 preview
    cam_client = client.application.test_client()
    r_cam = cam_client.post(
        f"/api/desk/sessions/{sid}/camera-settings",
        json={"rotation": 270, "zoom": 1.5, "live_view": True, "trigger_preview": True},
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert r_cam.status_code == 200
    body = r_cam.get_json()
    assert body["camera_settings"]["rotation"] == 270
    assert body["camera_settings"]["zoom"] == 1.5
    assert body["camera_settings"]["live_view"] is False
    assert body["pending_camera_cmd"] is None

    # 家长登录态严禁调整学生伴学相机参数
    parent_client = client.application.test_client()
    helpers.register_parent(parent_client, stu["join_code"], username="rot_cam_parent")
    r_parent = parent_client.post(
        f"/api/desk/sessions/{sid}/camera-settings",
        json={"rotation": 90},
    )
    assert r_parent.status_code == 403


def test_rotate_clean_frame_in_place_and_retriggers_presolve(client, helpers, monkeypatch):
    import routes.desk as desk_routes

    presolve_calls: list[tuple[str, str, int, int]] = []

    def fake_presolve(session_id: str, problem_id: str, raw: bytes, label: str) -> None:
        with Image.open(BytesIO(raw)) as im:
            presolve_calls.append((session_id, problem_id, im.width, im.height))

    monkeypatch.setattr(desk_routes, "_run_t0_presolve_bg", fake_presolve)

    helpers.register_student(client, username="rot_clean_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    cam_token = client.post("/api/desk/pair", json={"code": sess["pair_code"]}).get_json()["camera_token"]

    portrait_jpg = _make_rect_jpeg(240, 480)
    r_up = client.post(
        f"/api/desk/sessions/{sid}/clean-frame",
        data={"file": (BytesIO(portrait_jpg), "clean.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert r_up.status_code == 202
    rev1 = r_up.get_json()["clean_revision"]

    # 非法角度拦截
    r_bad = client.post(f"/api/desk/sessions/{sid}/clean-frame/rotate", json={"degrees": 45})
    assert r_bad.status_code == 400

    # 原地顺时针旋转 90° -> 图片变为 480x240，clean_revision 递增并重跑 T0 识题
    r_rot = client.post(f"/api/desk/sessions/{sid}/clean-frame/rotate", json={"degrees": 90})
    assert r_rot.status_code == 202
    body = r_rot.get_json()
    assert body["clean_revision"] == rev1 + 1
    assert body["state"]["problem"]["clean_revision"] == rev1 + 1

    clean_bytes = client.get(f"/api/desk/sessions/{sid}/clean-frame").data
    with Image.open(BytesIO(clean_bytes)) as clean_img:
        assert clean_img.size == (480, 240)
    assert len(presolve_calls) == 2
    assert presolve_calls[-1][2:] == (480, 240)
