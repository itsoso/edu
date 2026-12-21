"""下一笔 (Desk Copilot) 路由蓝图 — 独立于 /api/mistakes/scan-solve.

核心职责:
- 双机配对 (iPad 学生会话创建一次性配对码 -> iPhone 相机兑换临时 camera_token)
- T0 干净原题定格 -> 异步调用 Qwen 视觉提取 + Gemini 后台预解蓝图 (绝不下发答案)
- Tn 按需启发 (POST /api/desk/hint): Qwen 读草稿 + Gemini 出一句 ≤35 字问句 + 独立防泄题检查
- 端侧观察信号 (遮挡冻结、新笔迹清邀请、停滞/擦改微光邀请、22:00 睡眠守护)
- 学生确认后才写入错题本 (绝不自动把耗时久判为错题) + 两周 ABBA/BAAB 实验日志与次日迁移打卡

所有学生控制端点使用 @student_only (家长无法查看实时伴学画面或逐分钟记录).
"""
from __future__ import annotations

import base64
import datetime as dt
import json
import logging
import time
from typing import Any

from flask import Blueprint, Response, g, jsonify, request, stream_with_context

from auth import get_current_user_id, load_current_user, student_only
from background import submit as bg_submit
from db import db, rows_to_dicts
from desk_models import (
    deterministic_spoiler_check,
    get_desk_solver,
    get_desk_vision,
    pick_fallback_hint,
)
from desk_store import DeskSession, desk_store
from llm import LLMError

logger = logging.getLogger(__name__)
bp = Blueprint("desk", __name__)

MAX_FRAME_BYTES = 12 * 1024 * 1024  # 12MB 单帧上限
T0_BLUEPRINT_WAIT_SEC = 5.0         # T0 识题/预解进行中时, 求助最多短暂等待 5s 拿到完整蓝图
T0_BLUEPRINT_POLL_SEC = 0.35


def _safe_int(val: Any, default: int) -> int:
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------------------
# 鉴权辅助: 相机端点支持临时 camera_token 或学生本人登录态
# ---------------------------------------------------------------------------

def _resolve_camera_or_student_session(session_id: str) -> tuple[DeskSession | None, tuple[Any, int] | None]:
    cam_token = request.headers.get("X-Desk-Camera-Token", "").strip()
    if cam_token:
        s = desk_store.verify_camera_token(session_id, cam_token)
        if not s:
            return None, (jsonify({"error": "invalid_camera_token"}), 401)
        return s, None

    uid = get_current_user_id()
    if not uid:
        return None, (jsonify({"error": "unauthorized"}), 401)
    with db() as conn:
        user = load_current_user(conn)
    if not user:
        return None, (jsonify({"error": "unauthorized"}), 401)
    if user["role"] != "student":
        return None, (jsonify({"error": "student_only"}), 403)
    s = desk_store.get_session_for_student(session_id, user["id"])
    if not s:
        return None, (jsonify({"error": "session_not_found"}), 404)
    return s, None


def _read_uploaded_image_bytes() -> bytes | None:
    """支持 multipart/form-data file 或 JSON image_b64 (支持 data URL 前缀)."""
    if "file" in request.files:
        raw = request.files["file"].read(MAX_FRAME_BYTES + 1)
        if not raw or len(raw) > MAX_FRAME_BYTES:
            return None
        return raw
    payload = request.get_json(silent=True) or {}
    b64 = payload.get("image_b64") or ""
    if not b64 or not isinstance(b64, str):
        return None
    if "," in b64 and b64.startswith("data:"):
        b64 = b64.split(",", 1)[1]
    try:
        raw = base64.b64decode(b64, validate=False)
    except Exception:
        return None
    if not raw or len(raw) > MAX_FRAME_BYTES:
        return None
    return raw


# ---------------------------------------------------------------------------
# T0 异步任务: Qwen 识题 -> Gemini 后台预解蓝图 (纯内存, 严禁打日志泄露原题/答案)
# ---------------------------------------------------------------------------

def _run_t0_presolve_bg(session_id: str, problem_id: str, clean_bytes: bytes, problem_label: str) -> None:
    vision = get_desk_vision()
    solver = get_desk_solver()

    if not vision.configured():
        desk_store.update_blueprint(session_id, problem_id, None, ok=False)
        return

    try:
        extract = vision.extract_problem(clean_bytes, problem_label=problem_label)
    except LLMError as e:
        logger.warning("desk T0 vision extract failed: %s", e)
        desk_store.update_blueprint(session_id, problem_id, None, ok=False)
        return

    if not desk_store.update_problem_extract(session_id, problem_id, extract):
        # 学生已换题、暂停或结束会话
        return

    if not solver.configured() or not extract.get("legible", True):
        desk_store.update_blueprint(session_id, problem_id, None, ok=False)
        return

    try:
        blueprint = solver.presolve_blueprint(extract)
        desk_store.update_blueprint(session_id, problem_id, blueprint, ok=True)
    except LLMError as e:
        logger.warning("desk T0 solver presolve failed: %s", e)
        desk_store.update_blueprint(session_id, problem_id, None, ok=False)


def _run_draft_analyze_bg(snap: dict[str, Any]) -> None:
    """后台预分析最新草稿帧: 预热缓存 (使 Tn 求助零视觉等待) + 快捕前置抄错/符号错."""
    vision = get_desk_vision()
    if not vision.configured():
        return
    try:
        analysis = vision.analyze_draft(
            clean_image_bytes=snap["clean_frame_bytes"],
            draft_images=snap["draft_frames"],
            problem_summary=snap["problem_extract"],
        )
    except LLMError as e:
        logger.warning("desk bg draft pre-analysis failed: %s", e)
        return
    desk_store.store_draft_preanalysis(
        snap["session_id"], snap["problem_id"], snap["draft_revision"], analysis
    )


# ---------------------------------------------------------------------------
# 学生端会话与控制接口 (@student_only)
# ---------------------------------------------------------------------------

@bp.get("/api/desk/config")
@student_only
def desk_config_status():
    """返回脱敏后的模型配置状态 (绝不返回任何 key)."""
    vision = get_desk_vision()
    solver = get_desk_solver()
    return jsonify(
        {
            "vision_configured": vision.configured(),
            "vision_model": vision.model,
            "solver_configured": solver.configured(),
            "solver_model": solver.model,
            "hint_model": solver.hint_model,
            "solver_protocol": solver.protocol,
        }
    )


@bp.post("/api/desk/sessions")
@student_only
def create_desk_session():
    payload = request.get_json(silent=True) or {}
    s = desk_store.create_session(
        owner_user_id=g.owner_id,
        experiment_mode=payload.get("experiment_mode", "A_timer"),
        sleep_guard_enabled=payload.get("sleep_guard_enabled", True),
        sleep_guard_hour=payload.get("sleep_guard_hour", 22),
    )
    return jsonify(s.public_state()), 201


@bp.get("/api/desk/sessions/active")
@student_only
def get_active_desk_session():
    """恢复学生当前活跃伴学会话 (iPad 刷新/切页免重新扫码)."""
    s = desk_store.get_active_session_for_student(g.owner_id)
    return jsonify({"session": s.public_state() if s else None})


@bp.get("/api/desk/sessions/<session_id>")
@student_only
def get_desk_session(session_id: str):
    s = desk_store.get_session_for_student(session_id, g.owner_id)
    if not s:
        return jsonify({"error": "session_not_found"}), 404
    return jsonify(s.public_state())


@bp.post("/api/desk/sessions/<session_id>/camera-command")
@student_only
def issue_camera_command(session_id: str):
    """由 iPad 远程触发头顶 iPhone 拍照 (capture_clean / capture_draft / capture_preview), 避免起身晃动灯杆."""
    payload = request.get_json(silent=True) or {}
    action = str(payload.get("action", "")).strip()
    if action not in ("capture_clean", "capture_draft", "capture_preview"):
        return jsonify({"error": "invalid_camera_action"}), 400
    cmd = desk_store.issue_camera_command(session_id, g.owner_id, action)
    if not cmd:
        return jsonify({"error": "session_not_active"}), 409
    return jsonify({"ok": True, "command": cmd})


@bp.post("/api/desk/sessions/<session_id>/camera-settings")
@student_only
def update_camera_settings(session_id: str):
    """从 iPad 远程调整头顶 iPhone 裁切变焦、画面旋转与低亮省电罩 (因为俯拍时手机屏朝向天花板)."""
    payload = request.get_json(silent=True) or {}
    s = desk_store.update_camera_settings(
        session_id=session_id,
        owner_user_id=g.owner_id,
        zoom=payload.get("zoom"),
        rotation=payload.get("rotation"),
        dim_screen=payload.get("dim_screen"),
        trigger_preview=bool(payload.get("trigger_preview", False)),
    )
    if not s:
        return jsonify({"error": "session_not_found"}), 404
    return jsonify(s.public_state())


@bp.get("/api/desk/sessions/<session_id>/preview-frame")
@student_only
def get_preview_frame(session_id: str):
    """仅限学生本人获取内存中的单张机位校准预览图 (不触发任何模型调用)."""
    raw = desk_store.get_preview_frame_bytes(session_id, g.owner_id)
    if not raw:
        return jsonify({"error": "no_preview_frame"}), 404
    return Response(raw, mimetype="image/jpeg", headers={"Cache-Control": "no-store"})


@bp.post("/api/desk/sessions/<session_id>/pair-code")
@student_only
def refresh_pair_code(session_id: str):
    s = desk_store.refresh_pair_code(session_id, g.owner_id)
    if not s:
        return jsonify({"error": "session_not_found"}), 404
    return jsonify(s.public_state())


@bp.post("/api/desk/sessions/<session_id>/end")
@student_only
def end_desk_session(session_id: str):
    ok = desk_store.end_session(session_id, g.owner_id)
    if not ok:
        return jsonify({"error": "session_not_found"}), 404
    return jsonify({"ok": True})


@bp.post("/api/desk/sessions/<session_id>/problem")
@student_only
def start_desk_problem(session_id: str):
    payload = request.get_json(silent=True) or {}
    s = desk_store.start_problem(
        session_id=session_id,
        owner_user_id=g.owner_id,
        label=payload.get("label", ""),
        preset=payload.get("preset", "standard"),
        early_min=payload.get("early_min"),
        late_min=payload.get("late_min"),
    )
    if not s:
        return jsonify({"error": "session_not_found"}), 404
    return jsonify(s.public_state())


@bp.post("/api/desk/sessions/<session_id>/pause")
@student_only
def pause_desk_session(session_id: str):
    payload = request.get_json(silent=True) or {}
    paused = bool(payload.get("paused", True))
    s = desk_store.set_paused(session_id, g.owner_id, paused)
    if not s:
        return jsonify({"error": "session_not_found"}), 404
    return jsonify(s.public_state())


@bp.post("/api/desk/sessions/<session_id>/dismiss-invite")
@student_only
def dismiss_invite(session_id: str):
    s = desk_store.dismiss_invite(session_id, g.owner_id)
    if not s:
        return jsonify({"error": "session_not_found"}), 404
    return jsonify(s.public_state())


@bp.post("/api/desk/sessions/<session_id>/misread")
@student_only
def report_misread(session_id: str):
    s = desk_store.withdraw_last_hint(session_id, g.owner_id)
    if not s:
        return jsonify({"error": "session_not_found"}), 404
    return jsonify(s.public_state())


@bp.get("/api/desk/sessions/<session_id>/clean-frame")
@student_only
def get_clean_frame(session_id: str):
    """仅限学生本人获取内存中的干净原题帧 (用于线索 2 高亮遗漏条件)."""
    raw = desk_store.get_clean_frame_bytes(session_id, g.owner_id)
    if not raw:
        return jsonify({"error": "no_clean_frame"}), 404
    return Response(raw, mimetype="image/jpeg", headers={"Cache-Control": "no-store"})


@bp.get("/api/desk/sessions/<session_id>/draft-frame")
@student_only
def get_draft_frame(session_id: str):
    """仅限学生本人获取内存中的最新草稿帧 (用于点“看错了”后局部框选重点行)."""
    raw = desk_store.get_latest_draft_frame_bytes(session_id, g.owner_id)
    if not raw:
        return jsonify({"error": "no_draft_frame"}), 404
    return Response(raw, mimetype="image/jpeg", headers={"Cache-Control": "no-store"})


@bp.get("/api/desk/sessions/<session_id>/stream")
@student_only
def stream_desk_events(session_id: str):
    """跨 Gunicorn 多 Worker 安全的有界 SSE 实时流 (单连接 40s 自动收口，避开 Nginx/Gunicorn 60s 超时)."""
    owner_id = g.owner_id
    initial = desk_store.get_state_version(session_id, owner_id)
    if initial is None:
        return jsonify({"error": "session_not_found"}), 404

    def _gen():
        last_ver, _ev, state = initial
        yield f"data: {json.dumps({'type': 'connected', 'state': state}, ensure_ascii=False)}\n\n"
        if state.get("ended"):
            return
        started = time.monotonic()
        last_hb = started
        # 40s 上限确保远低于 Nginx proxy_read_timeout(60s) 与 Gunicorn timeout(60s); 浏览器 EventSource 自动无缝续连
        while (time.monotonic() - started) < 40.0:
            time.sleep(0.5)
            cur = desk_store.get_state_version(session_id, owner_id)
            if cur is None:
                break
            ver, ev_type, cur_state = cur
            if ver != last_ver:
                last_ver = ver
                last_hb = time.monotonic()
                yield f"data: {json.dumps({'type': ev_type, 'state': cur_state}, ensure_ascii=False)}\n\n"
                if cur_state.get("ended"):
                    break
            elif (time.monotonic() - last_hb) >= 15.0:
                last_hb = time.monotonic()
                yield ": heartbeat\n\n"

    return Response(
        stream_with_context(_gen()),
        mimetype="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


# ---------------------------------------------------------------------------
# 相机端配对与推帧接口 (一次性配对码 -> 临时 camera_token)
# ---------------------------------------------------------------------------

def _client_ip() -> str:
    real_ip = (request.headers.get("X-Real-IP") or "").strip()
    if real_ip:
        return real_ip
    fwd = (request.headers.get("X-Forwarded-For") or "").split(",")[0].strip()
    if fwd:
        return fwd
    return request.remote_addr or "unknown"


@bp.post("/api/desk/pair")
def pair_camera():
    """iPhone 采集端消费一次性 6 位配对码, 换取本会话专属的临时 camera_token (原子防暴力猜码频控)."""
    ip = _client_ip()
    payload = request.get_json(silent=True) or {}
    code = payload.get("code", "")
    client_kind = payload.get("client", "web")
    paired, err = desk_store.pair_camera_atomic(code, client_kind=client_kind, client_ip=ip)
    if err == "too_many_pair_attempts":
        return jsonify({"error": "too_many_pair_attempts"}), 429
    if not paired:
        return jsonify({"error": "invalid_or_expired_pair_code"}), 404
    return jsonify(paired)


@bp.get("/api/desk/sessions/<session_id>/camera-status")
def camera_status(session_id: str):
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    ack_id = (request.args.get("ack_cmd_id") or "").strip() or None
    pending_cmd = desk_store.get_pending_camera_command(s.session_id, ack_cmd_id=ack_id)
    return jsonify(
        {
            "session_id": s.session_id,
            "paused": s.paused,
            "ended": s.ended,
            "experiment_mode": s.experiment_mode,
            "problem": s.public_problem_view(),
            "camera_settings": dict(s.camera_settings),
            "pending_command": pending_cmd,
        }
    )


@bp.post("/api/desk/sessions/<session_id>/preview-frame")
def upload_preview_frame(session_id: str):
    """上传单张机位校准预览帧 (零 AI 模型开销，纯 /dev/shm 内存，便于 iPad 端查看俯拍构图)."""
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    raw = _read_uploaded_image_bytes()
    if not raw:
        return jsonify({"error": "invalid_image"}), 400
    rev = desk_store.set_preview_frame(s, raw)
    if rev is None:
        return jsonify({"error": "session_paused_or_ended"}), 409
    return jsonify({"ok": True, "preview_revision": rev})


@bp.post("/api/desk/sessions/<session_id>/clean-frame")
def upload_clean_frame(session_id: str):
    """T0 定格干净原题图 -> 后台异步触发 Qwen 读题 + Gemini 预解蓝图."""
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    raw = _read_uploaded_image_bytes()
    if not raw:
        return jsonify({"error": "invalid_image"}), 400
    res = desk_store.set_clean_frame(s, raw)
    if not res:
        return jsonify({"error": "session_paused_or_ended"}), 409
    problem_id, revision = res
    fresh = desk_store.get_session_for_student(s.session_id, s.owner_user_id)
    problem_label = fresh.problem.label if (fresh and fresh.problem) else ""
    bg_submit(_run_t0_presolve_bg, s.session_id, problem_id, raw, problem_label)
    return jsonify(
        {
            "ok": True,
            "problem_id": problem_id,
            "revision": revision,
            "blueprint_status": "extracting",
        }
    ), 202


@bp.post("/api/desk/sessions/<session_id>/draft-frame")
def upload_draft_frame(session_id: str):
    """上传最新草稿局部帧 (仅驻留内存最多 3 张)."""
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    raw = _read_uploaded_image_bytes()
    if not raw:
        return jsonify({"error": "invalid_image"}), 400
    has_new_stroke_raw = request.form.get("has_new_stroke")
    if has_new_stroke_raw is None:
        payload = request.get_json(silent=True) or {}
        has_new_stroke = bool(payload.get("has_new_stroke", True))
    else:
        has_new_stroke = has_new_stroke_raw not in ("0", "false", "False")
    rev = desk_store.push_draft_frame(s, raw, has_new_stroke=has_new_stroke)
    if rev is None:
        return jsonify({"error": "no_active_problem_or_paused"}), 409
    preanalyze_queued = False
    if get_desk_vision().configured():
        snap = desk_store.claim_draft_preanalyze(s)
        if snap is not None:
            bg_submit(_run_draft_analyze_bg, snap)
            preanalyze_queued = True
    return jsonify({"ok": True, "revision": rev, "preanalyze_queued": preanalyze_queued})


@bp.post("/api/desk/sessions/<session_id>/observe")
def post_observation(session_id: str):
    """接收 iPhone 端侧 Vision 状态事件 (hand_occluded / visible / new_stroke / repeated_erase / idle_tick)."""
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    payload = request.get_json(silent=True) or {}
    event = str(payload.get("event", "idle_tick")).strip()
    if event not in ("hand_occluded", "paper_moved", "visible", "new_stroke", "repeated_erase", "idle_tick"):
        return jsonify({"error": "invalid_event"}), 400
    outcome = desk_store.record_observation(s, event)
    fresh = desk_store.get_session_for_student(s.session_id, s.owner_user_id) or s
    return jsonify({"outcome": outcome, "state": fresh.public_state()})


# ---------------------------------------------------------------------------
# 核心启发接口: POST /api/desk/hint (Qwen 读草稿 + Gemini 启发 + 独立防泄题审查)
# ---------------------------------------------------------------------------

def _resolve_region_bbox(problem_extract: dict[str, Any], highlight_label: str | None) -> dict[str, Any] | None:
    if not highlight_label:
        return None
    for reg in problem_extract.get("condition_regions") or []:
        if not isinstance(reg, dict):
            continue
        label = str(reg.get("label", ""))
        bbox = reg.get("bbox")
        if label and isinstance(bbox, list) and len(bbox) == 4 and (
            highlight_label in label or label in highlight_label
        ):
            return {"label": label, "bbox": bbox}
    return None


@bp.post("/api/desk/hint")
@student_only
def request_desk_hint():
    """仅学生本人可调用的伴学启发接口.

    响应严格限定在 {action, question, region, show_clean_diagram, hint_level, hints_used, max_hints, revision, source}.
    绝不返回完整答案、解析或蓝图.
    """
    payload = request.get_json(silent=True) or {}
    session_id = str(payload.get("session_id", "")).strip()
    problem_id = payload.get("problem_id")
    request_seq = max(0, _safe_int(payload.get("request_seq"), 0))
    student_note = str(payload.get("student_note") or "")[:120]
    focus_region = payload.get("focus_region") if isinstance(payload.get("focus_region"), dict) else None

    # 允许前端单机模式直接随请求附带一张草稿图 (可选)
    inline_draft_b64 = payload.get("draft_image_b64")
    inline_draft_bytes: bytes | None = None
    if isinstance(inline_draft_b64, str) and inline_draft_b64.strip():
        raw_b64 = inline_draft_b64.split(",", 1)[1] if ("," in inline_draft_b64 and inline_draft_b64.startswith("data:")) else inline_draft_b64
        try:
            decoded = base64.b64decode(raw_b64, validate=False)
            if 0 < len(decoded) <= MAX_FRAME_BYTES:
                inline_draft_bytes = decoded
        except Exception:
            inline_draft_bytes = None

    snap, err = desk_store.snapshot_for_hint(session_id, g.owner_id, problem_id, request_seq)
    if err:
        code = 404 if err in ("session_not_found", "no_active_problem") else 409
        return jsonify({"error": err}), code
    assert snap is not None

    requested_level = _safe_int(payload.get("hint_level"), snap["next_level"])
    hint_level = 1 if requested_level <= 1 else 2
    previous_hints: list[str] = snap["previous_hints"]
    draft_frames: list[bytes] = list(snap["draft_frames"])
    if inline_draft_bytes:
        draft_frames.append(inline_draft_bytes)

    vision = get_desk_vision()
    solver = get_desk_solver()

    # 未配置模型时直接返回预审通用提示, 保证系统始终可用
    if not solver.configured():
        result = {
            "action": "ask_question",
            "question": pick_fallback_hint(hint_level, previous_hints),
            "region": None,
            "show_clean_diagram": False,
            "hint_level": hint_level,
            "reason_tag": "generic_fallback",
            "source": "fallback_unconfigured",
        }
        fresh, committed = desk_store.commit_hint_if_fresh(
            session_id, g.owner_id, snap["problem_id"], snap["draft_revision"], result
        )
        return jsonify(committed), (200 if fresh else 409)

    t_req_start = time.perf_counter()
    # 若后台 T0 识题/预解正在进行中，最多短暂等待几秒以拿到完整蓝图与防泄题词表
    if snap.get("blueprint_status") in ("extracting", "solving") and T0_BLUEPRINT_WAIT_SEC > 0:
        wait_deadline = time.monotonic() + T0_BLUEPRINT_WAIT_SEC
        while time.monotonic() < wait_deadline:
            time.sleep(T0_BLUEPRINT_POLL_SEC)
            bp_status, latest_ext, latest_bp = desk_store.get_problem_presolve_state(
                session_id, g.owner_id, snap["problem_id"]
            )
            if latest_ext:
                snap["problem_extract"] = latest_ext
            if latest_bp:
                snap["blueprint"] = latest_bp
            snap["blueprint_status"] = bp_status
            if bp_status not in ("extracting", "solving"):
                break

    # Step 1: 优先复用当前版本的后台预分析缓存 (0.0s 视觉等待!); 否则由 Qwen 实时读取草稿
    draft_analysis: dict[str, Any] = {
        "legible": True,
        "occluded": False,
        "confidence": 1.0,
        "clarification_question": None,
        "written_steps": [],
        "latest_step": student_note or "（未提供草稿图像）",
        "diagram_markings": [],
        "repeated_pattern": None,
        "suspected_copy_or_sign_error": {"found": False, "line_ref": "", "detail": ""},
        "progress_state": "stalled",
    }
    vision_cache_hit = False

    if (
        snap.get("cached_draft_analysis")
        and not inline_draft_bytes
        and not focus_region
    ):
        draft_analysis = snap["cached_draft_analysis"]
        vision_cache_hit = True
    elif draft_frames and vision.configured():
        try:
            draft_analysis = vision.analyze_draft(
                clean_image_bytes=snap["clean_frame_bytes"],
                draft_images=draft_frames,
                problem_summary=snap["problem_extract"],
                focus_region=focus_region,
            )
        except LLMError as e:
            logger.warning("desk Tn vision analyze failed: %s", e)
            # 视觉读草稿失败时退回通用安全问题, 绝不瞎编
            result = {
                "action": "ask_question",
                "question": pick_fallback_hint(hint_level, previous_hints),
                "region": None,
                "show_clean_diagram": False,
                "hint_level": hint_level,
                "reason_tag": "vision_fallback",
                "source": "fallback_vision_error",
                "vision_cache_hit": False,
                "latency_ms": int((time.perf_counter() - t_req_start) * 1000),
            }
            fresh, committed = desk_store.commit_hint_if_fresh(
                session_id, g.owner_id, snap["problem_id"], snap["draft_revision"], result
            )
            return jsonify(committed), (200 if fresh else 409)

    # 看不清 / 手挡住 -> 先温和确认笔迹, 不消耗提示次数 (注意: 若学生已补充 student_note 则跳过重复澄清)
    if (
        not student_note
        and (
            draft_analysis.get("occluded")
            or not draft_analysis.get("legible", True)
            or float(draft_analysis.get("confidence", 1.0)) < 0.45
        )
    ):
        clarify_q = str(draft_analysis.get("clarification_question") or "").strip()
        if not clarify_q or len(clarify_q) > 40:
            clarify_q = "这一行有些看不清或被手挡住了，能指一下或移开手吗？"
        result = {
            "action": "clarify_reading",
            "question": clarify_q,
            "region": None,
            "show_clean_diagram": False,
            "hint_level": hint_level,
            "reason_tag": "clarify",
            "source": "qwen_vision",
            "vision_cache_hit": vision_cache_hit,
            "latency_ms": int((time.perf_counter() - t_req_start) * 1000),
        }
        fresh, committed = desk_store.commit_hint_if_fresh(
            session_id, g.owner_id, snap["problem_id"], snap["draft_revision"], result
        )
        return jsonify(committed), (200 if fresh else 409)

    # Step 2: 若已接近完成只剩最后算术, 直接 hold 把最后一步留给她
    if draft_analysis.get("progress_state") == "near_done":
        result = {
            "action": "hold",
            "question": "",
            "region": None,
            "show_clean_diagram": False,
            "hint_level": hint_level,
            "reason_tag": "near_done",
            "source": "rule_hold",
        }
        fresh, committed = desk_store.commit_hint_if_fresh(
            session_id, g.owner_id, snap["problem_id"], snap["draft_revision"], result
        )
        return jsonify(committed), (200 if fresh else 409)

    # Step 3: Gemini 生成唯一 ≤35 字问句
    try:
        hint_raw = solver.generate_hint(
            problem_extract=snap["problem_extract"],
            blueprint=snap["blueprint"],
            draft_analysis=draft_analysis,
            hint_level=hint_level,
            previous_hints=previous_hints,
            student_note=student_note,
        )
    except LLMError as e:
        logger.warning("desk Tn solver generate_hint failed: %s", e)
        result = {
            "action": "ask_question",
            "question": pick_fallback_hint(hint_level, previous_hints),
            "region": None,
            "show_clean_diagram": False,
            "hint_level": hint_level,
            "reason_tag": "solver_fallback",
            "source": "fallback_solver_error",
        }
        fresh, committed = desk_store.commit_hint_if_fresh(
            session_id, g.owner_id, snap["problem_id"], snap["draft_revision"], result
        )
        return jsonify(committed), (200 if fresh else 409)

    action = str(hint_raw.get("action") or "ask_question")
    if action not in ("ask_question", "clarify_reading", "hold"):
        action = "ask_question"
    question = str(hint_raw.get("question") or "").strip()
    reason_tag = str(hint_raw.get("reason_tag") or "")[:32]
    region = _resolve_region_bbox(snap["problem_extract"], hint_raw.get("highlight_label")) if hint_level == 2 else None
    show_clean = bool(hint_raw.get("show_clean_diagram", False)) and hint_level == 2 and snap["clean_frame_bytes"] is not None
    source = "gemini_solver"

    # Step 4: 双层防泄题审查 (Layer A 规则 + Layer B 独立模型审查); 未通过时先做 1 次定向纠偏重写
    safe_a, reason_a = deterministic_spoiler_check(question, previous_hints, snap["blueprint"], action=action)
    safe_b, reason_b = (True, "skipped")
    if safe_a and action == "ask_question":
        safe_b, reason_b = solver.check_spoiler_llm(question, previous_hints, snap["blueprint"])

    if not (safe_a and safe_b):
        fail_reason = reason_a if not safe_a else (reason_b or "llm_spoiler_flagged")
        logger.info("desk anti-spoiler guard triggered (rule=%s, llm=%s, reason=%s)", reason_a, safe_b, fail_reason)
        retried_ok = False
        # 若因 Layer B 模型不可用/超时触发 fail-closed，直接降级安全模板，不再浪费额外重试耗时
        if fail_reason != "guard_unavailable":
            try:
                retry_raw = solver.generate_hint(
                    problem_extract=snap["problem_extract"],
                    blueprint=snap["blueprint"],
                    draft_analysis=draft_analysis,
                    hint_level=hint_level,
                    previous_hints=previous_hints,
                    student_note=student_note,
                    spoiler_retry_feedback=fail_reason,
                )
                r_action = str(retry_raw.get("action") or "ask_question")
                if r_action not in ("ask_question", "clarify_reading", "hold"):
                    r_action = "ask_question"
                r_question = str(retry_raw.get("question") or "").strip()
                r_safe_a, _ = deterministic_spoiler_check(r_question, previous_hints, snap["blueprint"], action=r_action)
                r_safe_b = True
                if r_safe_a and r_action == "ask_question":
                    r_safe_b, _ = solver.check_spoiler_llm(r_question, previous_hints, snap["blueprint"])
                if r_safe_a and r_safe_b:
                    action = r_action
                    question = r_question
                    reason_tag = str(retry_raw.get("reason_tag") or reason_tag)[:32]
                    region = (
                        _resolve_region_bbox(snap["problem_extract"], retry_raw.get("highlight_label"))
                        if hint_level == 2
                        else None
                    )
                    show_clean = (
                        bool(retry_raw.get("show_clean_diagram", False))
                        and hint_level == 2
                        and snap["clean_frame_bytes"] is not None
                    )
                    source = "gemini_solver_retried"
                    retried_ok = True
            except Exception as e:
                logger.info("desk anti-spoiler retry skipped/failed: %s", e)

        if not retried_ok:
            action = "ask_question"
            question = pick_fallback_hint(hint_level, previous_hints)
            region = None
            show_clean = False
            reason_tag = "spoiler_guard_fallback"
            source = "fallback_guard"

    result = {
        "action": action,
        "question": question if action != "hold" else "",
        "region": region,
        "show_clean_diagram": show_clean,
        "hint_level": hint_level,
        "reason_tag": reason_tag,
        "source": source,
        "vision_cache_hit": vision_cache_hit,
        "latency_ms": int((time.perf_counter() - t_req_start) * 1000),
    }
    fresh, committed = desk_store.commit_hint_if_fresh(
        session_id, g.owner_id, snap["problem_id"], snap["draft_revision"], result
    )
    return jsonify(committed), (200 if fresh else 409)


# ---------------------------------------------------------------------------
# 结束本题 / 显式转存错题本 / 两周实验与次日迁移日志
# ---------------------------------------------------------------------------

@bp.post("/api/desk/sessions/<session_id>/finish-problem")
@student_only
def finish_desk_problem(session_id: str):
    """结束当前题并记录轻量日志; 仅当 save_to_mistakes=true 时才写入错题本 (且绝不塞入答案)."""
    payload = request.get_json(silent=True) or {}
    parked = bool(payload.get("parked", False))
    park_note = str(payload.get("park_note") or "").strip()[:240]
    save_to_mistakes = bool(payload.get("save_to_mistakes", False))

    snap = desk_store.finish_problem_snapshot(session_id, g.owner_id)
    if not snap:
        return jsonify({"error": "no_active_problem"}), 404

    today_str = dt.date.today().isoformat()
    saved_mistake_id: int | None = None

    with db() as conn:
        if save_to_mistakes:
            q_text = (snap["problem_text"] or snap["problem_label"] or "")[:4000]
            cur_m = conn.execute(
                """INSERT INTO mistakes
                   (owner_user_id, subject, exam_name, question_text, wrong_answer,
                    correct_answer, reason, knowledge_point, solution_steps)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    g.owner_id,
                    "数学",
                    f"下一笔陪练 · {today_str}",
                    q_text,
                    park_note or "（留待次日独立重写第一步）",
                    "",  # 不自动泄露答案, 次日独立做完后再核对
                    "卡壳待复盘" if parked else "需要巩固",
                    snap["topic_tag"] or "初三数学",
                    "",
                ),
            )
            saved_mistake_id = cur_m.lastrowid

        cur_l = conn.execute(
            """INSERT INTO desk_problem_logs
               (owner_user_id, study_date, experiment_mode, problem_label, topic_tag,
                duration_sec, hints_count, misread_count, parked, park_note,
                transfer_prompt, saved_mistake_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                g.owner_id,
                today_str,
                snap["experiment_mode"],
                snap["problem_label"],
                snap["topic_tag"],
                snap["duration_sec"],
                snap["hints_count"],
                snap["misread_count"],
                1 if parked else 0,
                park_note,
                snap["transfer_prompt"],
                saved_mistake_id,
            ),
        )
        log_id = cur_l.lastrowid

    return jsonify(
        {
            "ok": True,
            "log_id": log_id,
            "saved_mistake_id": saved_mistake_id,
            "summary": {
                "problem_label": snap["problem_label"],
                "topic_tag": snap["topic_tag"],
                "duration_sec": snap["duration_sec"],
                "hints_count": snap["hints_count"],
                "misread_count": snap["misread_count"],
                "parked": parked,
                "park_note": park_note,
                "transfer_prompt": snap["transfer_prompt"],
            },
        }
    )


@bp.get("/api/desk/logs")
@student_only
def list_desk_logs():
    """学生查看最近两周陪练与 ABBA/BAAB 实验统计."""
    days = max(1, min(30, _safe_int(request.args.get("days"), 14)))
    cutoff = (dt.date.today() - dt.timedelta(days=days - 1)).isoformat()
    with db() as conn:
        rows = conn.execute(
            """SELECT * FROM desk_problem_logs
               WHERE owner_user_id = ? AND study_date >= ?
               ORDER BY id DESC LIMIT 100""",
            (g.owner_id, cutoff),
        ).fetchall()
    return jsonify(rows_to_dicts(rows))


@bp.get("/api/desk/stats")
@student_only
def desk_experiment_stats():
    """按 A_timer / B_vision 分组汇总近 N 天家庭对照实验指标."""
    days = max(1, min(60, _safe_int(request.args.get("days"), 14)))
    cutoff = (dt.date.today() - dt.timedelta(days=days - 1)).isoformat()
    with db() as conn:
        rows = conn.execute(
            """SELECT experiment_mode, duration_sec, hints_count, misread_count, parked, transfer_status
               FROM desk_problem_logs
               WHERE owner_user_id = ? AND study_date >= ?""",
            (g.owner_id, cutoff),
        ).fetchall()

    def _agg(subset: list) -> dict[str, Any]:
        n = len(subset)
        if n == 0:
            return {
                "count": 0,
                "avg_duration_sec": 0,
                "max_duration_sec": 0,
                "avg_hints": 0.0,
                "misread_total": 0,
                "parked_count": 0,
                "transfer_checked": 0,
                "transfer_pass_rate": None,
            }
        durations = [int(r["duration_sec"] or 0) for r in subset]
        checked = [r for r in subset if r["transfer_status"] in ("step1_ok", "full_ok", "skipped")]
        passed = [r for r in checked if r["transfer_status"] in ("step1_ok", "full_ok")]
        return {
            "count": n,
            "avg_duration_sec": round(sum(durations) / n),
            "max_duration_sec": max(durations),
            "avg_hints": round(sum(int(r["hints_count"] or 0) for r in subset) / n, 2),
            "misread_total": sum(int(r["misread_count"] or 0) for r in subset),
            "parked_count": sum(1 for r in subset if int(r["parked"] or 0) == 1),
            "transfer_checked": len(checked),
            "transfer_pass_rate": round(len(passed) / len(checked), 2) if checked else None,
        }

    all_rows = list(rows)
    return jsonify(
        {
            "days": days,
            "overall": _agg(all_rows),
            "A_timer": _agg([r for r in all_rows if r["experiment_mode"] == "A_timer"]),
            "B_vision": _agg([r for r in all_rows if r["experiment_mode"] == "B_vision"]),
        }
    )


@bp.patch("/api/desk/logs/<int:log_id>/transfer")
@student_only
def update_transfer_check(log_id: int):
    """次日迁移检验打卡: 盖住旧稿, 记录独立写出第一步 (step1_ok) 或完整做对 (full_ok)."""
    payload = request.get_json(silent=True) or {}
    status = str(payload.get("transfer_status", "")).strip()
    if status not in ("pending", "step1_ok", "full_ok", "skipped"):
        return jsonify({"error": "invalid_transfer_status"}), 400
    with db() as conn:
        row = conn.execute(
            "SELECT owner_user_id FROM desk_problem_logs WHERE id = ?", (log_id,)
        ).fetchone()
        if not row or row["owner_user_id"] != g.owner_id:
            return jsonify({"error": "not_found"}), 404
        conn.execute(
            "UPDATE desk_problem_logs SET transfer_status = ? WHERE id = ?",
            (status, log_id),
        )
    return jsonify({"ok": True, "id": log_id, "transfer_status": status})
