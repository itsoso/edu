"""Build 32 tests: real-time live-frame channel, MJPEG stream, exposure settings, Science drills,
and standalone hardware camera edge bridge (desk_cam_bridge.py)."""
from __future__ import annotations

import json
import os
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageDraw

from desk_cam_bridge import DeskCameraBridgeClient, DeskFrameProcessor
from routes.desk import _infer_stuck_reason


def _make_jpeg(color: tuple[int, int, int] = (240, 240, 240), size: tuple[int, int] = (320, 240)) -> bytes:
    img = Image.new("RGB", size, color)
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=80)
    return buf.getvalue()


def test_live_frame_channel_meta_etag_and_privacy_wipes(client, helpers):
    student = helpers.register_student(client, username="live_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"], "client": "android-app"}).get_json()
    cam_token = pair["camera_token"]

    # Default live_view is False, exposure is standard
    assert pair["camera_settings"]["live_view"] is False
    assert pair["camera_settings"]["exposure"] == "standard"

    # Toggle live_view on + anti_glare exposure
    r_cfg = client.post(
        f"/api/desk/sessions/{sid}/camera-settings",
        json={"live_view": True, "exposure": "anti_glare", "zoom": 1.5},
    )
    assert r_cfg.status_code == 200
    body = r_cfg.get_json()
    assert body["camera_settings"]["live_view"] is True
    assert body["camera_settings"]["exposure"] == "anti_glare"

    # Invalid exposure value is ignored safely
    r_bad = client.post(
        f"/api/desk/sessions/{sid}/camera-settings",
        json={"exposure": "super_overdrive"},
    )
    assert r_bad.get_json()["camera_settings"]["exposure"] == "anti_glare"

    # Before first frame -> meta says has_live_frame=False, GET image returns 404
    meta0 = client.get(f"/api/desk/sessions/{sid}/live-frame?meta=1")
    assert meta0.status_code == 200
    assert meta0.get_json()["has_live_frame"] is False
    assert meta0.get_json()["live_view"] is True
    assert client.get(f"/api/desk/sessions/{sid}/live-frame").status_code == 404

    # Camera uploads live frame #1 -> state_version bumps once, subsequent frames do NOT spam state_version
    sv_before = client.get(f"/api/desk/sessions/{sid}").get_json()["state_version"]
    jpg1 = _make_jpeg((220, 230, 225))
    up1 = client.post(
        f"/api/desk/sessions/{sid}/live-frame",
        data={"file": (BytesIO(jpg1), "live.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert up1.status_code == 200
    assert up1.get_json()["live_revision"] == 1
    sv_after1 = client.get(f"/api/desk/sessions/{sid}").get_json()["state_version"]
    assert sv_after1 == sv_before + 1

    jpg2 = _make_jpeg((200, 210, 205))
    up2 = client.post(
        f"/api/desk/sessions/{sid}/live-frame",
        data={"file": (BytesIO(jpg2), "live.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert up2.status_code == 200
    assert up2.get_json()["live_revision"] == 2
    sv_after2 = client.get(f"/api/desk/sessions/{sid}").get_json()["state_version"]
    assert sv_after2 == sv_after1  # zero SSE/ETag churn on subsequent frames!

    # Lightweight meta + ETag 304 on live-frame
    meta2 = client.get(f"/api/desk/sessions/{sid}/live-frame?meta=1").get_json()
    assert meta2["has_live_frame"] is True
    assert meta2["live_revision"] == 2

    img_resp = client.get(f"/api/desk/sessions/{sid}/live-frame")
    assert img_resp.status_code == 200
    assert img_resp.data == jpg2
    assert img_resp.headers["X-Desk-Live-Revision"] == "2"
    etag = img_resp.headers["ETag"]
    assert client.get(f"/api/desk/sessions/{sid}/live-frame", headers={"If-None-Match": etag}).status_code == 304

    # Turning off live_view immediately wipes live frame from /dev/shm
    client.post(f"/api/desk/sessions/{sid}/camera-settings", json={"live_view": False})
    assert client.get(f"/api/desk/sessions/{sid}/live-frame").status_code == 404
    assert client.get(f"/api/desk/sessions/{sid}/live-frame?meta=1").get_json()["has_live_frame"] is False

    # Re-enable live_view and upload again, then verify pause wipes live frame AND blocks further uploads
    client.post(f"/api/desk/sessions/{sid}/camera-settings", json={"live_view": True})
    assert client.post(
        f"/api/desk/sessions/{sid}/live-frame",
        data={"file": (BytesIO(jpg1), "live.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    ).status_code == 200
    client.post(f"/api/desk/sessions/{sid}/pause", json={"paused": True})
    assert client.get(f"/api/desk/sessions/{sid}/live-frame").status_code == 404
    assert client.post(
        f"/api/desk/sessions/{sid}/live-frame",
        data={"file": (BytesIO(jpg1), "live.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    ).status_code == 409

    # Parent is strictly blocked from live-frame & live-stream (403 student_only)
    client.post("/api/auth/logout")
    helpers.register_parent(client, username="live_parent", join_code=student["join_code"])
    assert client.get(f"/api/desk/sessions/{sid}/live-frame").status_code == 403
    assert client.get(f"/api/desk/sessions/{sid}/live-frame?meta=1").status_code == 403
    assert client.get(f"/api/desk/sessions/{sid}/live-stream").status_code == 403


def test_live_stream_mjpeg_emits_frame_and_terminates_cleanly(client, helpers):
    helpers.register_student(client, username="mjpeg_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"]}).get_json()
    cam_token = pair["camera_token"]

    jpg = _make_jpeg((190, 220, 210))
    # Upload frame while live_view=False: stream emits frame then exits cleanly once it sees live_view is False
    # Actually set live_view=True, upload frame, then verify first chunk from generator
    client.post(f"/api/desk/sessions/{sid}/camera-settings", json={"live_view": True})
    client.post(
        f"/api/desk/sessions/{sid}/live-frame",
        data={"file": (BytesIO(jpg), "live.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    resp = client.get(f"/api/desk/sessions/{sid}/live-stream", buffered=False)
    assert resp.status_code == 200
    assert "multipart/x-mixed-replace" in resp.content_type
    first_chunk = next(resp.response)
    assert b"--frame\r\n" in first_chunk
    assert b"Content-Type: image/jpeg" in first_chunk
    assert jpg in first_chunk
    resp.close()

    # Paused session returns 409 immediately
    client.post(f"/api/desk/sessions/{sid}/pause", json={"paused": True})
    assert client.get(f"/api/desk/sessions/{sid}/live-stream").status_code == 409


def test_science_stuck_reason_and_weekend_drill_fallback(client, helpers, monkeypatch):
    assert _infer_stuck_reason("", "受力分析漏了摩擦力", "浮力计算", []) == "aux_line"
    assert _infer_stuck_reason("", "单位cm³没换算成m³", "密度", []) == "algebra_slip"
    assert _infer_stuck_reason("", "过量反应后滤渣成分漏讨论", "酸碱盐", []) == "case_split"
    assert _infer_stuck_reason("", "没看清图像坐标轴", "电路图像", []) == "read_miss"

    helpers.register_student(client, username="sci_drill_kid")
    # Force fallback path (unconfigured solver) to verify Zhejiang Science drill templates
    from desk_models import get_desk_solver

    solver = get_desk_solver()
    monkeypatch.setattr(solver, "configured", lambda: False)

    resp = client.post(
        "/api/desk/weekend-drill",
        json={"subject": "科学", "count": 2, "focus_reason": "aux_line"},
    )
    assert resp.status_code == 200
    data = resp.get_json()
    assert data["subject"] == "科学"
    assert len(data["drills"]) == 2
    assert all(d["subject"] == "科学" for d in data["drills"])


def test_hardware_camera_bridge_processor_and_client(client, helpers, tmp_path: Path):
    # 1. Test DeskFrameProcessor: rotation, zoom, exposure, settled stroke & occlusion & repeated erase
    proc = DeskFrameProcessor(motion_threshold=5.0, settle_sec=2.0, occlusion_ratio=0.4)
    base_img = Image.new("RGB", (400, 300), (245, 245, 245))
    rot_img = proc.apply_camera_settings(base_img, zoom=2.0, rotation=90, exposure="anti_glare", max_edge=300)
    assert rot_img.size == (150, 200)  # 400x300 -> rotated 300x400 -> 2x zoom 150x200

    # Motion state machine: initial frame -> stroke -> 2.1s stillness -> settled_stroke
    r0 = proc.analyze_motion(base_img, now_ts=10.0)
    assert r0.events == [] and not r0.settled_stroke

    stroke_img = base_img.copy()
    draw = ImageDraw.Draw(stroke_img)
    draw.rectangle((40, 40, 120, 120), fill=(30, 30, 30))
    r1 = proc.analyze_motion(stroke_img, now_ts=11.0)
    assert "new_stroke" in r1.events
    assert not r1.settled_stroke

    r2 = proc.analyze_motion(stroke_img, now_ts=13.2)
    assert r2.settled_stroke is True

    # Big hand occlusion (>40% dark)
    occluded_img = Image.new("RGB", (400, 300), (20, 20, 20))
    r_occ = proc.analyze_motion(occluded_img, now_ts=15.0)
    assert r_occ.hand_occluded is True
    assert "hand_occluded" in r_occ.events

    # Repeated erase on same cell (>=4 hits within 45s)
    proc.reset_motion()
    proc.analyze_motion(base_img, now_ts=100.0)
    got_repeat = False
    for i in range(6):
        cur = stroke_img if i % 2 == 0 else base_img
        res = proc.analyze_motion(cur, now_ts=101.0 + i * 2.0)
        if "repeated_erase" in res.events:
            got_repeat = True
    assert got_repeat is True

    # 2. Test DeskCameraBridgeClient against real Flask test client (zero network mocks!)
    helpers.register_student(client, username="bridge_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]

    def _flask_http(method: str, url: str, *, headers=None, body=None, timeout=12.0):
        path = url.replace("http://test.local", "")
        rv = client.open(path, method=method, headers=headers or {}, data=body)
        return rv.status_code, {k.lower(): v for k, v in rv.headers.items()}, rv.data

    state_file = tmp_path / "bridge_state.json"
    bridge = DeskCameraBridgeClient(
        "http://test.local",
        device_name="书桌4K高拍仪",
        client_kind="usb-bridge",
        state_path=state_file,
        http_request=_flask_http,
    )
    assert bridge.pair_with_code(sess["pair_code"], remember_device=True) is True
    assert bridge.session_id == sid
    assert state_file.is_file()
    saved = json.loads(state_file.read_text(encoding="utf-8"))
    assert saved["device_token"] == bridge.device_token
    if os.name == "posix":
        assert (state_file.stat().st_mode & 0o777) == 0o600

    # Live view is off initially -> push_live_frame_if_enabled does NOT push
    assert bridge.push_live_frame_if_enabled(base_img) is None

    # Observatory enables live_view + issues capture_preview command
    client.post(
        f"/api/desk/sessions/{sid}/camera-settings",
        json={"live_view": True, "exposure": "bright", "trigger_preview": True},
    )
    cmd = bridge.poll_status()
    assert cmd is not None and cmd["action"] == "capture_preview"
    assert bridge.camera_settings["live_view"] is True
    assert bridge.camera_settings["exposure"] == "bright"

    # Bridge executes command & pushes live frame -> Observatory can fetch both!
    assert bridge.execute_command(cmd, base_img) is True
    assert client.get(f"/api/desk/sessions/{sid}/preview-frame").status_code == 200
    jpg_live = bridge.push_live_frame_if_enabled(base_img)
    assert jpg_live is not None and len(jpg_live) > 100
    assert client.get(f"/api/desk/sessions/{sid}/live-frame").status_code == 200

    # Next poll acks command cleanly (no duplicate execution)
    assert bridge.poll_status() is None

    # New instance loads saved trusted device_token and auto-connects without pair_code!
    bridge2 = DeskCameraBridgeClient(
        "http://test.local",
        state_path=state_file,
        http_request=_flask_http,
    )
    assert bridge2.auto_connect() is True
    assert bridge2.session_id == sid


def test_raw_jpeg_live_upload_and_bridge_sharpness_gate(client, helpers):
    helpers.register_student(client, username="raw_live_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"]}).get_json()
    cam_token = pair["camera_token"]

    jpg = _make_jpeg((180, 210, 195))
    r_raw = client.post(
        f"/api/desk/sessions/{sid}/live-frame",
        data=jpg,
        content_type="image/jpeg",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert r_raw.status_code == 200
    assert r_raw.get_json()["live_revision"] == 1
    assert client.get(f"/api/desk/sessions/{sid}/live-frame").data == jpg

    # Oversized raw live frame (>2MB) is rejected cleanly with 400
    r_big = client.post(
        f"/api/desk/sessions/{sid}/live-frame",
        data=b"x" * (2 * 1024 * 1024 + 16),
        content_type="image/jpeg",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert r_big.status_code == 400

    # Sharpness gate: crisp high-contrast lines beat flat blurry frame
    flat = Image.new("RGB", (320, 240), (200, 200, 200))
    crisp = Image.new("RGB", (320, 240), (245, 245, 245))
    d = ImageDraw.Draw(crisp)
    for y in range(20, 220, 16):
        d.line((20, y, 300, y), fill=(20, 20, 20), width=2)
    assert DeskFrameProcessor.compute_sharpness_score(crisp) > DeskFrameProcessor.compute_sharpness_score(flat) + 10.0
    assert DeskFrameProcessor.pick_sharpest_frame([flat, crisp, flat]) is crisp


def test_capture_clean_with_crop_region_and_lan_url_validation(client, helpers, monkeypatch):
    helpers.register_student(client, username="crop_lan_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    pair = client.post("/api/desk/pair", json={"code": sess["pair_code"]}).get_json()
    cam_token = pair["camera_token"]

    # Disable real T0 background LLM calls during image crop test
    from desk_models import get_desk_vision

    monkeypatch.setattr(get_desk_vision(), "configured", lambda: False)

    # 1. Valid RFC1918 LAN preview URL is accepted; external/loopback/privileged ports are rejected
    good_lan = "http://192.168.1.88:8765/frame.jpg?token=Abc_123-xyz"
    r_ok = client.post(
        f"/api/desk/sessions/{sid}/camera-telemetry",
        json={"thermal": "nominal", "charging": True, "lan_preview_url": good_lan},
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert r_ok.status_code == 200
    st1 = client.get(f"/api/desk/sessions/{sid}").get_json()
    assert st1["camera_telemetry"]["lan_preview_url"] == good_lan

    for bad_url in (
        "http://8.8.8.8:8765/frame.jpg?token=abc",
        "http://127.0.0.1:8765/frame.jpg?token=abc",
        "http://169.254.169.254:8765/frame.jpg?token=abc",
        "http://192.168.1.88:80/frame.jpg?token=abc",
        "http://192.168.1.88:8765/admin?token=abc",
        "https://evil.example.com:8765/frame.jpg?token=abc",
    ):
        client.post(
            f"/api/desk/sessions/{sid}/camera-telemetry",
            json={"thermal": "nominal", "lan_preview_url": bad_url},
            headers={"X-Desk-Camera-Token": cam_token},
        )
        st_chk = client.get(f"/api/desk/sessions/{sid}").get_json()
        assert "lan_preview_url" not in (st_chk.get("camera_telemetry") or {})

    # 2. Issue capture_clean with crop_region -> clean-frame is cropped automatically in /dev/shm
    r_cmd = client.post(
        f"/api/desk/sessions/{sid}/camera-command",
        json={"action": "capture_clean", "crop_region": {"x1": 0.1, "y1": 0.1, "x2": 0.5, "y2": 0.5}},
    )
    assert r_cmd.status_code == 200

    big_jpg = _make_jpeg((235, 235, 235), size=(1000, 1000))
    r_up = client.post(
        f"/api/desk/sessions/{sid}/clean-frame",
        data={"file": (BytesIO(big_jpg), "clean.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert r_up.status_code == 202
    cropped_bytes = client.get(f"/api/desk/sessions/{sid}/clean-frame").data
    with Image.open(BytesIO(cropped_bytes)) as cropped_img:
        # 0.4 + 2*0.03 pad = 0.46 -> ~460x460, much smaller than 1000x1000
        assert cropped_img.width < 600 and cropped_img.height < 600

    # Second upload without crop_region stays full 1000x1000 (pending_clean_crop was consumed once)
    r_up2 = client.post(
        f"/api/desk/sessions/{sid}/clean-frame",
        data={"file": (BytesIO(big_jpg), "clean2.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert r_up2.status_code == 202
    full_bytes = client.get(f"/api/desk/sessions/{sid}/clean-frame").data
    with Image.open(BytesIO(full_bytes)) as full_img:
        assert full_img.width == 1000 and full_img.height == 1000


def test_v35_clean_frame_auto_problem_inherits_default_subject(client, helpers, monkeypatch):
    """Build 35: 科学模式下直接从实时画面定格原题，自动建出的题目应继承 default_subject='科学'."""
    import routes.desk as desk_routes

    monkeypatch.setattr(desk_routes, "_run_t0_presolve_bg", lambda *a, **k: None)
    helpers.register_student(client, username="sci_live_kid")

    r_sess = client.post(
        "/api/desk/sessions",
        json={"experiment_mode": "B_vision", "default_subject": "科学"},
    )
    assert r_sess.status_code == 201
    sess = r_sess.get_json()
    sid = sess["session_id"]
    pair_code = sess["pair_code"]

    r_pair = client.post("/api/desk/pair", json={"code": pair_code, "client": "usb-bridge"})
    cam_token = r_pair.get_json()["camera_token"]

    jpg = _make_jpeg((240, 240, 240), size=(640, 480))
    r_up = client.post(
        f"/api/desk/sessions/{sid}/clean-frame",
        data={"file": (BytesIO(jpg), "clean.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert r_up.status_code == 202
    st = client.get(f"/api/desk/sessions/{sid}").get_json()
    assert st["problem"] is not None
    assert st["problem"]["subject"] == "科学"


def test_v35_bridge_network_error_resilience_and_cli_flags(monkeypatch):
    """Build 35: 桥接器 _default_http_request 遇到网络抖动/超时优雅返回 0 不崩，支持 RTSP TCP 与新参数."""
    import os
    import urllib.error
    import urllib.request
    import desk_cam_bridge as dcb

    def _boom(*_a, **_k):
        raise urllib.error.URLError("wifi hiccup")

    monkeypatch.setattr(urllib.request, "urlopen", _boom)
    status, hdrs, body = dcb.DeskCameraBridgeClient._default_http_request(
        "GET", "https://edu.executor.life/api/health"
    )
    assert status == 0 and hdrs == {} and body == b""

    monkeypatch.delenv("OPENCV_FFMPEG_CAPTURE_OPTIONS", raising=False)
    opts = dcb._configure_rtsp_capture_options()
    assert "rtsp_transport;tcp" in opts
    assert os.environ.get("OPENCV_FFMPEG_CAPTURE_OPTIONS") == opts

    args = dcb.build_arg_parser().parse_args(
        ["--lan-port", "8765", "--lan-only-live", "--list-cameras"]
    )
    assert args.lan_only_live is True
    assert args.list_cameras is True


def test_v36_vision_retry_array_coercion_fast_draft_and_science_fallback(monkeypatch):
    """Build 36: 视觉客户端兼容单元素数组 JSON、5xx 瞬态自动重试、草稿极速无思考与科学兜底问句."""
    import httpx
    from desk_models import DeskVisionClient, pick_fallback_hint

    # 1. 科学学科兜底问句区分于数学
    sci_h1 = pick_fallback_hint(1, [], subject="科学")
    math_h1 = pick_fallback_hint(1, [], subject="数学")
    assert sci_h1 != math_h1
    assert any(k in sci_h1 for k in ("单位", "化学", "定律", "物理"))

    # 2. 视觉客户端遇 503 自动退避重试 1 次，且兼容单元素数组 [{...}] 返回
    monkeypatch.setenv("DESK_VISION_API_KEY", "sk-test-v36")
    monkeypatch.setenv("DESK_VISION_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1")
    monkeypatch.setenv("DESK_VISION_MODEL", "qwen3.6-plus")
    monkeypatch.setenv("DESK_VISION_DRAFT_FAST", "1")
    vc = DeskVisionClient()
    vc._retry_delay_sec = 0.0

    calls = []

    class _FakeResp:
        def __init__(self, status_code: int, payload: dict):
            self.status_code = status_code
            self._payload = payload

        def raise_for_status(self):
            if self.status_code >= 400:
                req = httpx.Request("POST", "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions")
                raise httpx.HTTPStatusError("err", request=req, response=httpx.Response(self.status_code, request=req))

        def json(self):
            return self._payload

    class _FakeClient:
        def post(self, url, json=None, headers=None, timeout=None):
            calls.append(json)
            if len(calls) == 1:
                return _FakeResp(503, {})
            return _FakeResp(
                200,
                {
                    "choices": [
                        {
                            "message": {
                                "content": '[{"legible": true, "occluded": false, "confidence": 0.95, "written_steps": ["F=ma"], "latest_step": "F=ma", "progress_state": "progressing"}]'
                            }
                        }
                    ]
                },
            )

    monkeypatch.setattr(vc, "_get_http_client", lambda: _FakeClient())
    jpg = _make_jpeg((240, 240, 240), size=(320, 240))
    res = vc.analyze_draft(None, [jpg], {"topic_tag": "浮力与压强"})
    assert len(calls) == 2
    assert calls[0].get("enable_thinking") is False
    assert "response_format" not in calls[0]
    assert res["legible"] is True
    assert res["latest_step"] == "F=ma"


def test_v36_retry_presolve_reuses_shm_clean_frame_without_retake(client, helpers, monkeypatch):
    """Build 36: POST /retry-presolve 直接复用内存干净原题图原地重跑 T0 识题，并防并发重复提交."""
    import routes.desk as desk_routes

    bg_calls = []
    monkeypatch.setattr(desk_routes, "bg_submit", lambda fn, *a, **k: bg_calls.append((fn, a)))
    helpers.register_student(client, username="retry_t0_kid")

    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    cam_tok = client.post("/api/desk/pair", json={"code": sess["pair_code"], "client": "ios-app"}).get_json()["camera_token"]

    # 无题目 / 无原图时返回 404
    assert client.post(f"/api/desk/sessions/{sid}/retry-presolve").status_code == 404

    jpg = _make_jpeg((235, 235, 235), size=(640, 480))
    r_up = client.post(
        f"/api/desk/sessions/{sid}/clean-frame",
        data={"file": (BytesIO(jpg), "clean.jpg")},
        content_type="multipart/form-data",
        headers={"X-Desk-Camera-Token": cam_tok},
    )
    assert r_up.status_code == 202
    pid = r_up.get_json()["problem_id"]
    assert len(bg_calls) == 1

    # 正在 extracting 中时拒绝重复并发触发 (409)
    r_dup = client.post(f"/api/desk/sessions/{sid}/retry-presolve")
    assert r_dup.status_code == 409
    assert r_dup.get_json()["error"] == "presolve_in_progress"

    # 模拟后台 T0 识题失败 -> 客户端一键原地重试成功 (202)
    desk_routes.desk_store.update_blueprint(sid, pid, None, ok=False)
    r_retry = client.post(f"/api/desk/sessions/{sid}/retry-presolve")
    assert r_retry.status_code == 202
    body = r_retry.get_json()
    assert body["ok"] is True
    assert body["state"]["problem"]["blueprint_status"] == "extracting"
    assert len(bg_calls) == 2

    # 已就绪 (ready) 时拒绝重复重跑 (409)
    desk_routes.desk_store.update_blueprint(sid, pid, {"solvable": True}, ok=True)
    r_ready = client.post(f"/api/desk/sessions/{sid}/retry-presolve")
    assert r_ready.status_code == 409
    assert r_ready.get_json()["error"] == "presolve_already_ready"

    # 暂停态拒绝重试 (409)
    desk_routes.desk_store.update_blueprint(sid, pid, None, ok=False)
    client.post(f"/api/desk/sessions/{sid}/pause", json={"paused": True})
    assert client.post(f"/api/desk/sessions/{sid}/retry-presolve").status_code == 409


def test_v38_printable_worksheet_latex_formatting_and_pdf():
    """Build 38: A4 错题重做卷将初三数学与科学 LaTeX 转为清晰 Unicode 印刷体，并生成合法 PDF."""
    from desk_worksheet_pdf import build_printable_worksheet_pdf, format_latex_for_print

    math_out = format_latex_for_print(
        r"在 $\triangle ABC$ 中，$\angle C = 90^\circ$，求 $x^2 - \frac{1}{2}x \le \sqrt{3}$。"
    )
    assert "△" in math_out and "∠" in math_out and "90°" in math_out
    assert "x²" in math_out and "(1)/(2)" in math_out and "≤" in math_out and "√(3)" in math_out
    assert "$" not in math_out and "\\" not in math_out

    sci_out = format_latex_for_print(
        r"$\text{CaCO}_3 + 2\text{HCl} \rightarrow \text{CaCl}_2 + \text{H}_2\text{O} + \text{CO}_2\uparrow$，电阻 $R=10\Omega$。"
    )
    assert "CaCO₃" in sci_out and "H₂O" in sci_out and "CO₂↑" in sci_out and "→" in sci_out and "10Ω" in sci_out
    assert "$" not in sci_out and "\\" not in sci_out

    pdf_bytes = build_printable_worksheet_pdf(
        [
            {
                "subject": "科学",
                "knowledge_point": "酸碱盐反应",
                "question_text": r"写出 $\text{CaCO}_3$ 与稀盐酸反应的化学方程式并求 $\text{CO}_2\uparrow$ 质量。",
            }
        ]
    )
    assert pdf_bytes.startswith(b"%PDF-") and len(pdf_bytes) > 1000


def test_parent_weekly_summary_includes_recent_nights_and_prereq_gaps_without_leaking_problems(client, helpers):
    """Build 40: 家长零监控周报返回近晚轻复盘与前置根基缺口，但绝不泄露题号/原题/草稿."""
    import datetime as dt
    from db import db

    student = helpers.register_student(client, username="recap_kid")
    today_s = dt.date.today().isoformat()
    yest_s = (dt.date.today() - dt.timedelta(days=1)).isoformat()
    with db() as conn:
        conn.execute(
            """INSERT INTO desk_problem_logs
               (owner_user_id, study_date, subject, experiment_mode, problem_label, topic_tag,
                duration_sec, hints_count, misread_count, parked, stuck_reason, transfer_status, created_at)
               VALUES (?, ?, '数学', 'B_vision', '秘密第23题压轴', '二次函数', 720, 1, 0, 1, 'algebra_slip', 'pending', ?)""",
            (student["id"], today_s, f"{today_s} 14:15:00"),
        )
        conn.execute(
            """INSERT INTO desk_problem_logs
               (owner_user_id, study_date, subject, experiment_mode, problem_label, topic_tag,
                duration_sec, hints_count, misread_count, parked, stuck_reason, transfer_status, created_at)
               VALUES (?, ?, '数学', 'B_vision', '秘密第19题', '二次函数', 480, 0, 0, 0, '', 'full_ok', ?)""",
            (student["id"], yest_s, f"{yest_s} 13:30:00"),
        )
        conn.commit()

    r = client.get("/api/desk/parent-weekly-summary")
    assert r.status_code == 200
    data = r.get_json()
    raw_dump = json.dumps(data, ensure_ascii=False)
    assert "秘密第23题压轴" not in raw_dump
    assert "秘密第19题" not in raw_dump

    nights = data.get("recent_nights")
    assert isinstance(nights, list) and len(nights) == 2
    assert nights[0]["study_date"] == today_s
    assert nights[0]["finish_time"] == "22:15"
    assert nights[0]["longest_min"] == 12
    assert nights[0]["smart_stop_count"] == 1
    assert nights[0]["sleep_guard_hit"] is True
    assert nights[1]["study_date"] == yest_s
    assert nights[1]["sleep_guard_hit"] is False

    gaps = data.get("top_prereq_gaps")
    assert isinstance(gaps, list)


def test_launchd_plist_xml_valid_and_omits_pair_code():
    """Build 40: macOS LaunchAgent plist XML 合法且绝不写入一次性配对码."""
    import plistlib
    from desk_cam_bridge import LAUNCHD_LABEL, build_arg_parser, build_launchd_plist_xml

    args = build_arg_parser().parse_args(
        [
            "--server",
            "https://edu.executor.life",
            "--source",
            "usb:0",
            "--code",
            "SECRET9",
            "--device-name",
            "立言书桌 & A4",
            "--lan-host",
            "0.0.0.0",
            "--lan-port",
            "0",
            "--lan-only-live",
        ]
    )
    xml_text = build_launchd_plist_xml("/usr/bin/python3", "/opt/edu/backend/desk_cam_bridge.py", args)
    assert "SECRET9" not in xml_text
    assert "--code" not in xml_text
    parsed = plistlib.loads(xml_text.encode("utf-8"))
    assert parsed["Label"] == LAUNCHD_LABEL
    assert parsed["RunAtLoad"] is True
    assert parsed["KeepAlive"] is True
    prog = parsed["ProgramArguments"]
    assert "8765" in prog
    assert "--lan-only-live" in prog
    assert "立言书桌 & A4" in prog


def test_lan_server_setup_status_and_pair_routes():
    """Build 40: 本地 /setup 配置台、/status.json 与 POST /setup/pair 需 token 校验且防 XSS."""
    import urllib.error
    import urllib.request
    from desk_cam_bridge import _LanMjpegServer

    paired_codes: list[str] = []

    srv = _LanMjpegServer(
        "127.0.0.1",
        0,
        "tok_setup_test",
        status_provider=lambda: {
            "connected": False,
            "device_name": "<script>alert(1)</script>",
            "source": "usb:0",
            "server": "https://edu.executor.life",
            "session_id": "",
            "has_trusted_device": False,
        },
        pair_handler=lambda code: (paired_codes.append(code) or True, f"paired:{code}"),
        cameras_provider=lambda: [{"source": "usb:0", "width": 1920, "height": 1080, "fps": 30}],
    )
    srv.start()
    try:
        port = srv._httpd.server_address[1]
        base = f"http://127.0.0.1:{port}"

        # Unauthorized rejected
        try:
            urllib.request.urlopen(f"{base}/setup", timeout=3)
            raise AssertionError("expected 401")
        except urllib.error.HTTPError as e:
            assert e.code == 401

        # /setup HTML escapes dynamic device name
        with urllib.request.urlopen(f"{base}/setup?token=tok_setup_test", timeout=3) as resp:
            assert resp.status == 200
            html_body = resp.read().decode("utf-8")
            assert "<script>alert(1)</script>" not in html_body
            assert "&lt;script&gt;alert(1)&lt;/script&gt;" in html_body

        # /status.json returns live status + diagnostics
        with urllib.request.urlopen(f"{base}/status.json?token=tok_setup_test", timeout=3) as resp:
            st = json.loads(resp.read().decode("utf-8"))
            assert st["connected"] is False
            assert st["live_active"] is False

        # /cameras.json returns camera probe list
        with urllib.request.urlopen(f"{base}/cameras.json?token=tok_setup_test", timeout=3) as resp:
            cams = json.loads(resp.read().decode("utf-8"))
            assert len(cams) == 1 and cams[0]["source"] == "usb:0"

        # POST /setup/pair invokes pair_handler
        req = urllib.request.Request(
            f"{base}/setup/pair?token=tok_setup_test",
            data=json.dumps({"code": "ab12cd"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=3) as resp:
            res = json.loads(resp.read().decode("utf-8"))
            assert res["ok"] is True
            assert paired_codes == ["AB12CD"]
    finally:
        srv.stop()


def test_format_latex_for_print_chem_ce_and_delta_distinction():
    """Build 41: A4 PDF 格式化支持 \\ce{...} 化学方程式、离子、\\dfrac 与 \\Delta vs \\triangle 区分."""
    from desk_worksheet_pdf import format_latex_for_print

    eq1 = format_latex_for_print(r"加热反应：$\ce{CaCO3 ->[\Delta] CaO + CO2 ^}$")
    assert "CaCO₃" in eq1 and "→(Δ)" in eq1 and "CO₂↑" in eq1 and "\\" not in eq1

    eq2 = format_latex_for_print(r"\ce{CuSO4 + 2NaOH -> Cu(OH)2 v + Na2SO4}，紧凑 \ce{H2O+CO2->H2CO3}")
    assert "Cu(OH)₂" in eq2 and "↓" in eq2 and "Na₂SO₄" in eq2 and "H₂O + CO₂ → H₂CO₃" in eq2

    ions = format_latex_for_print(r"\ce{Fe^3+ + SO4^2-}")
    assert "Fe³⁺" in ions and "SO₄²⁻" in ions

    mixed = format_latex_for_print(r"在 $\triangle ABC$ 中求 $\Delta T$ 与 $\dfrac{1}{2}mv^2$")
    assert "△ABC" in mixed and "ΔT" in mixed and "(1)/(2)mv²" in mixed


def test_systemd_unit_text_valid_and_omits_pair_code():
    """Build 41: Linux / 树莓派 systemd user unit 合法、安全转义且绝不写入一次性 --code."""
    from desk_cam_bridge import build_arg_parser, build_systemd_unit_text

    args = build_arg_parser().parse_args(
        [
            "--server",
            "https://edu.executor.life",
            "--source",
            "usb:0",
            "--code",
            "ONETIME8",
            "--device-name",
            "书房 Raspberry Pi",
            "--lan-host",
            "0.0.0.0",
            "--lan-port",
            "0",
            "--lan-only-live",
        ]
    )
    unit = build_systemd_unit_text("/usr/bin/python3", "/opt/edu/backend/desk_cam_bridge.py", args)
    assert "ONETIME8" not in unit
    assert "--code" not in unit
    assert "Restart=on-failure" in unit
    assert "WantedBy=default.target" in unit
    assert "8765" in unit
    assert "--lan-only-live" in unit
    assert "'书房 Raspberry Pi'" in unit

    evil_args = build_arg_parser().parse_args(
        ["--device-name", "cam\nExecStartPre=/bin/echo 100%"]
    )
    evil_unit = build_systemd_unit_text("/usr/bin/python3", "/opt/edu/backend/desk_cam_bridge.py", evil_args)
    assert "\nExecStartPre=" not in evil_unit
    assert "100%%" in evil_unit


def test_v42_prompts_have_latex_guidance_and_valid_format_placeholders():
    """Build 42: 4 个核心 Prompt 含 LaTeX 格式规范且所有 .format() 占位符合法."""
    from desk_models import (
        SOLVER_GENERATE_HINT_PROMPT,
        SOLVER_PRESOLVE_PROMPT,
        SOLVER_VERIFY_SOLUTION_PROMPT,
        VISION_EXTRACT_PROBLEM_PROMPT,
    )

    for p in (
        VISION_EXTRACT_PROBLEM_PROMPT,
        SOLVER_PRESOLVE_PROMPT,
        SOLVER_GENERATE_HINT_PROMPT,
        SOLVER_VERIFY_SOLUTION_PROMPT,
    ):
        assert "LaTeX" in p
        assert "\\ce{" in p

    presolve = SOLVER_PRESOLVE_PROMPT.format(problem_json="{}")
    assert "$\\ce{...}$" in presolve

    hint = SOLVER_GENERATE_HINT_PROMPT.format(
        problem_json="{}",
        blueprint_json="{}",
        draft_json="{}",
        hint_level=1,
        previous_hints_json="[]",
        student_note="",
        micro_check_choice="",
    )
    assert "$\\frac{1}{2}$" in hint
    assert "$\\ce{H2O}$" in hint

    verify = SOLVER_VERIFY_SOLUTION_PROMPT.format(
        problem_json="{}",
        blueprint_json="{}",
        draft_json="{}",
        student_note="",
    )
    assert "$\\ce{...}$" in verify


def test_cleanup_leader_lock_is_mutually_exclusive(tmp_path):
    """Build 43: cleanup 多 worker 进程领导者锁互斥，防止 5 worker 并发跑 profile_builder 冲突."""
    from cleanup import try_acquire_cleanup_leader_lock

    lock_file = tmp_path / ".cleanup.lock"
    first = try_acquire_cleanup_leader_lock(lock_file)
    assert first is not None and first is not True
    try:
        second = try_acquire_cleanup_leader_lock(lock_file)
        assert second is None
    finally:
        first.close()

    # 释放后新 worker 可立即接管
    third = try_acquire_cleanup_leader_lock(lock_file)
    assert third is not None
    if hasattr(third, "close"):
        third.close()


def test_live_frame_supports_etag_and_304_not_modified(client, helpers):
    """live-frame 返回 ETag 且支持 If-None-Match 304，未更新帧零字节重传."""
    helpers.register_student(client, username="etag_kid")
    sess = client.post("/api/desk/sessions", json={"experiment_mode": "B_vision"}).get_json()
    sid = sess["session_id"]
    cam_token = client.post("/api/desk/pair", json={"code": sess["pair_code"]}).get_json()["camera_token"]

    jpg = _make_jpeg((230, 230, 230), size=(320, 240))
    up = client.post(
        f"/api/desk/sessions/{sid}/live-frame",
        data=jpg,
        content_type="image/jpeg",
        headers={"X-Desk-Camera-Token": cam_token},
    )
    assert up.status_code == 200
    rev = up.get_json()["live_revision"]

    first = client.get(f"/api/desk/sessions/{sid}/live-frame")
    assert first.status_code == 200
    assert first.headers.get("ETag") == f'"live-{rev}"'
    assert first.headers.get("X-Desk-Live-Revision") == str(rev)

    cached = client.get(
        f"/api/desk/sessions/{sid}/live-frame",
        headers={"If-None-Match": f'"live-{rev}"'},
    )
    assert cached.status_code == 304
    assert cached.data == b""
    assert cached.headers.get("ETag") == f'"live-{rev}"'
