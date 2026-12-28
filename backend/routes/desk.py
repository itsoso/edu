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
import csv
import datetime as dt
import hashlib
import io
import json
import logging
import secrets
import time
from typing import Any

from flask import Blueprint, Response, g, jsonify, request, stream_with_context

from auth import get_current_user_id, load_current_user, login_required, student_only
from background import submit as bg_submit
from db import db, rows_to_dicts
from http_utils import json_body
from desk_knowledge_graph import (
    NODE_BY_ID,
    apply_fire_outcome,
    get_prereq_summary,
    resolve_knowledge_node,
    serialize_prereq_ids,
    trace_prerequisite_gaps,
)
from desk_models import (
    build_micro_check,
    compute_frame_fingerprint,
    crop_clean_problem_region,
    deterministic_spoiler_check,
    get_desk_solver,
    get_desk_vision,
    make_jpeg_thumbnail,
    pick_best_fallback_hint,
    pick_fallback_hint,
    rotate_jpeg_bytes,
    sanitize_micro_board,
)
from desk_store import DeskSession, desk_store
from desk_worksheet_pdf import build_printable_worksheet_pdf
from llm import LLMError

logger = logging.getLogger(__name__)
bp = Blueprint("desk", __name__)

MAX_FRAME_BYTES = 12 * 1024 * 1024  # 12MB 单帧上限
T0_BLUEPRINT_WAIT_SEC = 5.0         # T0 识题/预解进行中时, 求助最多短暂等待 5s 拿到完整蓝图
T0_BLUEPRINT_POLL_SEC = 0.35

STUCK_REASON_LABELS: dict[str, str] = {
    "read_miss": "读题漏条件",
    "aux_line": "辅助线/模型卡壳",
    "algebra_slip": "代数变形/计算卡壳",
    "case_split": "分类讨论漏解",
    "concept_gap": "思路无从下手",
}


def _hash_device_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _create_trusted_camera(
    owner_user_id: int, device_name: str = "灯杆观察眼", client_type: str = "ios-app"
) -> dict[str, Any]:
    raw_token = f"dcam_{secrets.token_urlsafe(32)}"
    tok_hash = _hash_device_token(raw_token)
    clean_name = (device_name or "灯杆观察眼").strip()[:40] or "灯杆观察眼"
    clean_client = (client_type or "ios-app").strip()[:24] or "ios-app"
    now_iso = dt.datetime.now(dt.timezone.utc).isoformat()
    with db() as conn:
        # 同一学生最多保留 3 台有效常驻灯杆机位，避免历史无用记录堆积
        cur = conn.execute(
            """INSERT INTO desk_trusted_cameras
               (owner_user_id, device_name, client_type, token_hash, last_seen_at)
               VALUES (?, ?, ?, ?, ?)""",
            (owner_user_id, clean_name, clean_client, tok_hash, now_iso),
        )
        device_id = cur.lastrowid
    return {
        "device_id": device_id,
        "device_token": raw_token,
        "device_name": clean_name,
        "client_type": clean_client,
    }


def _infer_stuck_reason(
    explicit: str, park_note: str, topic_tag: str, hint_reason_tags: list[str]
) -> str:
    norm = (explicit or "").strip()
    if norm in STUCK_REASON_LABELS:
        return norm
    hay = f"{park_note} {topic_tag} {' '.join(hint_reason_tags)}".lower()
    if any(
        k in hay
        for k in ("抄错", "漏看", "条件", "读题", "没看清", "看漏", "copy_slip", "坐标轴", "实验现象", "单一变量", "试剂")
    ):
        return "read_miss"
    if any(
        k in hay
        for k in ("分类", "讨论", "漏解", "取值范围", "两种情况", "多种情况", "多档位", "过量", "滤渣", "滤液", "临界", "漂浮", "沉底")
    ):
        return "case_split"
    if any(
        k in hay
        for k in ("辅助线", "相似", "全等", "圆", "几何", "中点", "垂线", "模型", "旋转", "受力", "电路", "等效", "光路", "装置", "杠杆", "滑轮", "浮力")
    ):
        return "aux_line"
    if any(
        k in hay
        for k in ("算错", "符号", "配方", "因式", "化简", "方程", "变形", "计算", "移项", "单位", "换算", "配平", "密度", "功率", "压强", "质量分数", "欧姆", "化学式")
    ):
        return "algebra_slip"
    return "concept_gap"


def _safe_int(val: Any, default: int) -> int:
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------------------
# 鉴权辅助: 相机端点支持临时 camera_token 或学生本人登录态
# ---------------------------------------------------------------------------

# 所有允许携带 X-Desk-Camera-Token 进行写操作的 desk 端点（由 app.py SSO CSRF 守卫统一引用）
DESK_CAMERA_TOKEN_WRITE_ENDPOINTS = frozenset({
    "desk.upload_clean_frame",
    "desk.upload_draft_frame",
    "desk.upload_preview_frame",
    "desk.upload_live_frame",
    "desk.upload_sheet_frame",
    "desk.post_observation",
    "desk.post_camera_telemetry",
    "desk.bind_trusted_camera",
    "desk.update_camera_settings",
    "desk.post_rtc_signal",
})


def _load_saved_camera_prefs(owner_user_id: int) -> dict[str, Any]:
    """加载学生上次保存的灯杆构图偏好（变焦/旋转角度/曝光/熄屏），跨会话免每晚重新旋转."""
    try:
        with db() as conn:
            row = conn.execute(
                "SELECT zoom, rotation, exposure, dim_screen FROM desk_camera_prefs WHERE owner_user_id = ?",
                (owner_user_id,),
            ).fetchone()
        if not row:
            return {}
        return {
            "zoom": float(row["zoom"]),
            "rotation": int(row["rotation"]),
            "exposure": str(row["exposure"] or "standard"),
            "dim_screen": bool(row["dim_screen"]),
        }
    except Exception:
        return {}


def _save_camera_prefs(owner_user_id: int, camera_settings: dict[str, Any]) -> None:
    """持久化学生灯杆构图偏好（仅存数值参数，绝不落盘任何图像）."""
    if not isinstance(camera_settings, dict):
        return
    try:
        zoom = float(camera_settings.get("zoom", 1) or 1)
        rot = int(camera_settings.get("rotation", 0) or 0) % 360
        rot = rot if rot in (0, 90, 180, 270) else 0
        exp = str(camera_settings.get("exposure") or "standard").strip()
        if exp not in ("anti_glare", "standard", "bright"):
            exp = "standard"
        dim = 1 if camera_settings.get("dim_screen") else 0
        with db() as conn:
            conn.execute(
                """INSERT INTO desk_camera_prefs (owner_user_id, zoom, rotation, exposure, dim_screen, updated_at)
                   VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                   ON CONFLICT(owner_user_id) DO UPDATE SET
                       zoom = excluded.zoom,
                       rotation = excluded.rotation,
                       exposure = excluded.exposure,
                       dim_screen = excluded.dim_screen,
                       updated_at = CURRENT_TIMESTAMP""",
                (owner_user_id, zoom, rot, exp, dim),
            )
    except Exception:
        logger.debug("save desk_camera_prefs skipped", exc_info=True)


def _read_uploaded_frame_rotation() -> int | None:
    """读取客户端声明的已应用旋转角（X-Desk-Frame-Rotation 或表单/JSON frame_rotation），缺省返回 None 兼容旧版客户端."""
    raw_val = request.headers.get("X-Desk-Frame-Rotation")
    if raw_val is None or raw_val == "":
        raw_val = request.form.get("frame_rotation")
    if raw_val is None or raw_val == "":
        raw_val = request.args.get("frame_rotation")
    if raw_val is None or raw_val == "":
        return None
    try:
        deg = int(str(raw_val).strip()) % 360
    except (TypeError, ValueError):
        return None
    return deg if deg in (0, 90, 180, 270) else None


def _reconcile_uploaded_frame_rotation(
    raw: bytes,
    session: DeskSession,
    applied_rotation: int | None,
    quality: int = 86,
) -> bytes:
    """若上传帧携带了客户端旋转角且滞后于最新 camera_settings.rotation，则按差值自动顺时针纠偏，杜绝切换瞬间的回跳闪烁."""
    if applied_rotation is None:
        return raw
    target_rot = int((session.camera_settings or {}).get("rotation", 0) or 0) % 360
    delta = (target_rot - applied_rotation) % 360
    if delta not in (90, 180, 270):
        return raw
    fixed = rotate_jpeg_bytes(raw, delta, quality=quality)
    return fixed or raw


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


def _read_uploaded_image_bytes(max_bytes: int = MAX_FRAME_BYTES) -> bytes | None:
    """支持裸二进制 image/jpeg、multipart/form-data file 或 JSON image_b64 (支持 data URL 前缀)."""
    if "file" in request.files:
        raw = request.files["file"].read(max_bytes + 1)
        if not raw or len(raw) > max_bytes:
            return None
        return raw
    ctype = (request.content_type or "").split(";", 1)[0].strip().lower()
    if ctype in ("image/jpeg", "image/jpg", "application/octet-stream"):
        if request.content_length and request.content_length > max_bytes:
            return None
        raw = request.stream.read(max_bytes + 1)
        if not raw or len(raw) > max_bytes:
            return None
        return raw
    payload = json_body()
    b64 = payload.get("image_b64") or ""
    if not b64 or not isinstance(b64, str):
        return None
    if "," in b64 and b64.startswith("data:"):
        b64 = b64.split(",", 1)[1]
    try:
        raw = base64.b64decode(b64, validate=False)
    except Exception:
        return None
    if not raw or len(raw) > max_bytes:
        return None
    return raw


# ---------------------------------------------------------------------------
# T0 异步任务: Qwen 识题 -> Gemini 后台预解蓝图 (纯内存, 严禁打日志泄露原题/答案)
# ---------------------------------------------------------------------------

def _run_t0_presolve_bg(session_id: str, problem_id: str, clean_bytes: bytes, problem_label: str) -> None:
    t0 = time.perf_counter()
    try:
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

        legible = bool(extract.get("legible", True))
        conf = extract.get("confidence")
        if not desk_store.update_problem_extract(session_id, problem_id, extract):
            # 学生已换题、暂停或结束会话
            logger.info(
                "desk T0 extract discarded (problem changed) sid=%s pid=%s legible=%s conf=%s ms=%d",
                session_id, problem_id, legible, conf, int((time.perf_counter() - t0) * 1000),
            )
            return

        if not solver.configured() or not legible:
            logger.info(
                "desk T0 presolve stopped sid=%s pid=%s solver_ok=%s legible=%s conf=%s ms=%d",
                session_id, problem_id, solver.configured(), legible, conf,
                int((time.perf_counter() - t0) * 1000),
            )
            desk_store.update_blueprint(session_id, problem_id, None, ok=False)
            return

        try:
            blueprint = solver.presolve_blueprint(extract)
            desk_store.update_blueprint(session_id, problem_id, blueprint, ok=True)
            logger.info(
                "desk T0 presolve ready sid=%s pid=%s legible=%s conf=%s ms=%d",
                session_id, problem_id, legible, conf, int((time.perf_counter() - t0) * 1000),
            )
        except LLMError as e:
            logger.warning("desk T0 solver presolve failed: %s", e)
            desk_store.update_blueprint(session_id, problem_id, None, ok=False)
    except Exception:
        logger.exception("desk T0 presolve unexpected error")
        desk_store.update_blueprint(session_id, problem_id, None, ok=False)


def _run_text_blueprint_bg(session_id: str, problem_id: str, extract: dict[str, Any]) -> None:
    """无原图旧错题重做时，直接基于文字题干后台预解苏格拉底蓝图（零视觉等待，不阻塞开题）."""
    t0 = time.perf_counter()
    try:
        solver = get_desk_solver()
        if not solver.configured():
            desk_store.update_blueprint(session_id, problem_id, None, ok=False)
            return
        try:
            blueprint = solver.presolve_blueprint(extract)
            desk_store.update_blueprint(session_id, problem_id, blueprint, ok=True)
            logger.info(
                "desk text blueprint ready sid=%s pid=%s ms=%d",
                session_id, problem_id, int((time.perf_counter() - t0) * 1000),
            )
        except LLMError as e:
            logger.warning("desk text blueprint presolve failed: %s", e)
            desk_store.update_blueprint(session_id, problem_id, None, ok=False)
    except Exception:
        logger.exception("desk text blueprint unexpected error")
        desk_store.update_blueprint(session_id, problem_id, None, ok=False)


def _run_draft_analyze_bg(snap: dict[str, Any]) -> None:
    """后台预分析最新草稿帧: 预热缓存 (使 Tn 求助零视觉等待) + 快捕前置抄错/符号错."""
    vision = get_desk_vision()
    if not vision.configured():
        return
    t0 = time.perf_counter()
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
    slip = analysis.get("suspected_copy_or_sign_error") or {}
    logger.info(
        "desk draft preanalyze sid=%s pid=%s rev=%s state=%s legible=%s slip=%s ms=%d",
        snap["session_id"], snap["problem_id"], snap["draft_revision"],
        analysis.get("progress_state"), bool(analysis.get("legible", True)),
        bool(slip.get("found")), int((time.perf_counter() - t0) * 1000),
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
    fb_ok = bool(getattr(solver, "fallback_configured", lambda: False)())
    return jsonify(
        {
            "vision_configured": vision.configured(),
            "vision_model": vision.model,
            "solver_configured": solver.configured(),
            "solver_model": solver.model,
            "hint_model": solver.hint_model,
            "solver_protocol": solver.protocol,
            "solver_fallback_configured": fb_ok,
            "solver_fallback_model": getattr(solver, "fallback_model", "") if fb_ok else "",
        }
    )


@bp.post("/api/desk/sessions")
@student_only
def create_desk_session():
    payload = json_body()
    saved_cam_prefs = _load_saved_camera_prefs(g.owner_id)
    s = desk_store.create_session(
        owner_user_id=g.owner_id,
        experiment_mode=payload.get("experiment_mode", "A_timer"),
        sleep_guard_enabled=payload.get("sleep_guard_enabled", True),
        sleep_guard_hour=payload.get("sleep_guard_hour", 22),
        slip_sentinel_enabled=payload.get("slip_sentinel_enabled", True),
        default_subject=payload.get("default_subject", "数学"),
        initial_camera_settings=saved_cam_prefs,
    )
    return jsonify(s.public_state()), 201


@bp.post("/api/desk/sessions/<session_id>/camera-telemetry")
def post_camera_telemetry(session_id: str):
    """接收灯杆手机电量与过热温控状态，供 iPad 顶栏异常提醒（免抬头看手机屏）."""
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    payload = json_body()
    ok = desk_store.update_camera_telemetry(
        s,
        battery_pct=payload.get("battery_pct"),
        charging=bool(payload.get("charging", False)),
        thermal=str(payload.get("thermal") or "nominal").strip().lower(),
        lan_preview_url=payload.get("lan_preview_url"),
    )
    if not ok:
        return jsonify({"error": "session_not_found"}), 404
    return jsonify({"ok": True})


@bp.patch("/api/desk/sessions/<session_id>/preferences")
@student_only
def update_desk_preferences(session_id: str):
    """实时切换会话级偏好（如草稿防呆静默哨兵开关）."""
    payload = json_body()
    s = desk_store.update_preferences(
        session_id=session_id,
        owner_user_id=g.owner_id,
        slip_sentinel_enabled=payload.get("slip_sentinel_enabled"),
    )
    if not s:
        return jsonify({"error": "session_not_found"}), 404
    return jsonify(s.public_state())


@bp.post("/api/desk/sessions/<session_id>/dismiss-slip")
@student_only
def dismiss_slip_alert(session_id: str):
    """关闭顶部草稿算错/符号轻提醒胶囊（绝不消耗提示次数）."""
    s = desk_store.dismiss_slip_alert(session_id, g.owner_id)
    if not s:
        return jsonify({"error": "session_not_found"}), 404
    return jsonify(s.public_state())


@bp.post("/api/desk/sessions/<session_id>/sheet-frame")
def upload_sheet_frame(session_id: str):
    """接收头顶相机回传的高清四点拉直整页试卷底图 (仅存 /dev/shm，绝不落盘)."""
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    raw = _read_uploaded_image_bytes()
    if not raw:
        return jsonify({"error": "invalid_image"}), 400
    raw = _reconcile_uploaded_frame_rotation(raw, s, _read_uploaded_frame_rotation(), quality=88)
    rev = desk_store.set_raw_sheet_frame(s, raw)
    if rev is None:
        return jsonify({"error": "session_not_active_or_paused"}), 409
    return jsonify({"ok": True, "sheet_revision": rev})


@bp.get("/api/desk/sessions/<session_id>/sheet-frame")
@student_only
def get_sheet_frame(session_id: str):
    """仅限学生本人获取内存中的整页试卷底图（供 iPad 可视题框地图点图切题，结束会话即 404）."""
    raw = desk_store.get_sheet_frame_bytes(session_id, g.owner_id)
    if not raw:
        return jsonify({"error": "no_sheet_frame"}), 404
    return _jpeg_frame_response(raw)


@bp.post("/api/desk/sessions/<session_id>/scan-sheet")
@student_only
def scan_desk_sheet(session_id: str):
    """整页试卷一键俯拍分诊：切出全部题框并自动导入今晚防熬夜清单，点击题号即可自动裁 T0."""
    s = desk_store.get_session_for_student(session_id, g.owner_id)
    if not s or s.ended:
        return jsonify({"error": "session_not_found"}), 404

    payload = json_body()
    use_sheet_frame = bool(payload.get("use_sheet_frame", False))
    use_preview = bool(payload.get("use_preview", False))
    import_to_plan = bool(payload.get("import_to_plan", True))

    raw = _read_uploaded_image_bytes()
    if not raw and use_sheet_frame:
        raw = desk_store.get_sheet_frame_bytes(session_id, g.owner_id)
    if not raw and use_preview:
        raw = desk_store.get_preview_frame_bytes(session_id, g.owner_id)
    if not raw:
        return jsonify({"error": "no_sheet_image"}), 400

    vision = get_desk_vision()
    if not vision.configured():
        return jsonify({"error": "vision_not_configured"}), 503

    try:
        raw_items = vision.triage_exam_sheet(raw)
    except LLMError as e:
        logger.warning("triage_exam_sheet failed: %s", e)
        return jsonify({"error": "sheet_triage_failed"}), 502

    sheet_items: list[dict[str, Any]] = []
    for idx, it in enumerate(raw_items[:10]):
        if not isinstance(it, dict):
            continue
        bbox = _sanitize_bbox(it.get("bbox"))
        label = str(it.get("label") or f"第 {idx + 1} 题").strip()[:24]
        title = str(it.get("title") or label).strip()[:48]
        kind = str(it.get("kind") or "hard").strip()
        if kind not in ("base", "hard", "redo"):
            kind = "hard"
        est_min = max(3, min(45, _safe_int(it.get("est_min"), 12 if kind == "hard" else 15)))
        topic_tag = str(it.get("topic_tag") or "").strip()[:24]
        raw_sub = str(it.get("subject") or s.default_subject or "数学").strip()
        item_subject = "科学" if raw_sub == "科学" else "数学"
        sheet_items.append(
            {
                "id": f"sh_{secrets.token_hex(4)}",
                "label": label,
                "title": title,
                "subject": item_subject,
                "kind": kind,
                "est_min": est_min,
                "topic_tag": topic_tag,
                "sheet_bbox": bbox,
                "status": "pending",
            }
        )

    updated = desk_store.set_sheet_frame(session_id, g.owner_id, raw, sheet_items)
    if not updated:
        return jsonify({"error": "session_not_found"}), 404

    plan_out: dict[str, Any] | None = None
    pacing_out: dict[str, Any] | None = None
    if import_to_plan and sheet_items:
        today_str = dt.date.today().isoformat()
        with db() as conn:
            row = conn.execute(
                """SELECT target_finish_time, items_json
                   FROM desk_evening_plans
                   WHERE owner_user_id = ? AND study_date = ?""",
                (g.owner_id, today_str),
            ).fetchone()
            target_time = _sanitize_target_time(row["target_finish_time"]) if row else "22:30"
            try:
                existing_items = (
                    _sanitize_evening_items(json.loads(row["items_json"] or "[]")) if row else []
                )
            except Exception:
                existing_items = []
            merged = _sort_evening_items_easy_first(
                _sanitize_evening_items(existing_items + sheet_items)
            )
            conn.execute(
                """INSERT INTO desk_evening_plans
                   (owner_user_id, study_date, target_finish_time, items_json, updated_at)
                   VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
                   ON CONFLICT(owner_user_id, study_date) DO UPDATE SET
                       target_finish_time = excluded.target_finish_time,
                       items_json = excluded.items_json,
                       updated_at = CURRENT_TIMESTAMP""",
                (g.owner_id, today_str, target_time, json.dumps(merged, ensure_ascii=False)),
            )
        plan_out = {"study_date": today_str, "target_finish_time": target_time, "items": merged}
        pacing_out = _compute_evening_pacing(target_time, merged)

    return jsonify(
        {
            "ok": True,
            "sheet_items": sheet_items,
            "plan": plan_out,
            "pacing": pacing_out,
            "state": updated.public_state(),
        }
    )


@bp.post("/api/desk/sessions/<session_id>/select-sheet-problem")
@student_only
def select_desk_sheet_problem(session_id: str):
    """从整页试卷俯拍中点选一道题，自动开题 + 服务端精确裁剪 T0 干净原题 + 异步预解."""
    s = desk_store.get_session_for_student(session_id, g.owner_id)
    if not s or s.ended:
        return jsonify({"error": "session_not_found"}), 404
    sheet_bytes = desk_store.get_sheet_frame_bytes(session_id, g.owner_id)
    if not sheet_bytes:
        return jsonify({"error": "no_sheet_frame"}), 404

    payload = json_body()
    item_id = str(payload.get("item_id") or "").strip()
    matched = next((it for it in (s.sheet_items or []) if it.get("id") == item_id), None)

    label = str(payload.get("label") or (matched or {}).get("label") or (matched or {}).get("title") or "").strip()[:24]
    raw_bbox = payload.get("bbox") or (matched or {}).get("sheet_bbox")
    bbox = _sanitize_bbox(raw_bbox)
    kind = str(payload.get("kind") or (matched or {}).get("kind") or "hard").strip()
    preset = str(payload.get("preset") or ("challenge" if kind == "hard" else "standard"))
    plan_item_id = str(payload.get("plan_item_id") or item_id or "").strip() or None

    started = desk_store.start_problem(
        session_id=session_id,
        owner_user_id=g.owner_id,
        label=label,
        preset=preset,
        early_min=payload.get("early_min"),
        late_min=payload.get("late_min"),
        plan_item_id=plan_item_id,
        subject=payload.get("subject") or (matched or {}).get("subject"),
    )
    if not started or not started.problem:
        return jsonify({"error": "start_problem_failed"}), 409

    crop_bytes = sheet_bytes
    if bbox:
        box_dict = {"x1": bbox[0], "y1": bbox[1], "x2": bbox[2], "y2": bbox[3]}
        cropped = crop_clean_problem_region(sheet_bytes, box_dict)
        if cropped:
            crop_bytes = cropped

    res = desk_store.set_clean_frame(started, crop_bytes, expected_problem_id=started.problem.problem_id)
    if not res:
        return jsonify({"error": "set_clean_failed"}), 409
    prob_id, rev = res

    if get_desk_vision().configured():
        bg_submit(_run_t0_presolve_bg, session_id, prob_id, crop_bytes, started.problem.label)
    else:
        desk_store.update_blueprint(session_id, prob_id, None, ok=False)

    fresh = desk_store.get_session_for_student(session_id, g.owner_id) or started
    return jsonify({"ok": True, "problem_id": prob_id, "revision": rev, "state": fresh.public_state()})


@bp.get("/api/desk/sessions/active")
@student_only
def get_active_desk_session():
    """恢复学生当前活跃伴学会话 (iPad 刷新/切页免重新扫码)."""
    s = desk_store.get_active_session_for_student(g.owner_id)
    return jsonify({"session": s.public_state() if s else None})


def _etag_matches(etag: str) -> bool:
    inm = (request.headers.get("If-None-Match") or "").strip()
    if not inm:
        return False
    tokens = [t.strip() for t in inm.split(",")]
    return inm == "*" or any(t == "*" or t == etag or t == f"W/{etag}" for t in tokens)


def _conditional_json_response(
    etag: str,
    payload_fn,
    vary: str = "Authorization, Cookie",
    skip_304: bool = False,
) -> Response:
    """支持 If-None-Match / 304 Not Modified 的私有 JSON 状态响应（304 时跳过 JSON 序列化）."""
    headers = {
        "Cache-Control": "private, no-cache",
        "ETag": etag,
        "Vary": vary,
    }
    if not skip_304 and _etag_matches(etag):
        return Response(status=304, headers=headers)
    resp = jsonify(payload_fn())
    for k, v in headers.items():
        resp.headers[k] = v
    return resp


@bp.get("/api/desk/sessions/<session_id>")
@student_only
def get_desk_session(session_id: str):
    s = desk_store.get_session_for_student(session_id, g.owner_id)
    if not s:
        return jsonify({"error": "session_not_found"}), 404
    now_ts = time.time()
    cam_stale = bool(
        s.camera_connected and s.camera_last_seen > 0 and (now_ts - s.camera_last_seen) > 45.0
    )
    from desk_store import CAMERA_CMD_TTL_SEC, _is_sleep_guard_time

    sleep_active = _is_sleep_guard_time(None, s.sleep_guard_enabled, s.sleep_guard_hour)
    pair_active = bool(s.pair_code and now_ts < s.pair_code_expires_at)
    cmd = s.pending_camera_cmd
    cmd_active = bool(cmd and (now_ts - float(cmd.get("ts", 0))) <= CAMERA_CMD_TTL_SEC)
    etag = f'"sv-{s.state_version}-{int(cam_stale)}-{int(sleep_active)}-{int(pair_active)}-{int(cmd_active)}"'
    return _conditional_json_response(etag, lambda: s.public_state(now_ts=now_ts))


@bp.post("/api/desk/sessions/<session_id>/camera-command")
@student_only
def issue_camera_command(session_id: str):
    """由观测台远程触发摄像头拍照 (capture_clean / capture_draft / capture_preview / capture_sheet)，支持实时画面单题选区直裁."""
    payload = json_body()
    action = str(payload.get("action", "")).strip()
    if action not in ("capture_clean", "capture_draft", "capture_preview", "capture_sheet"):
        return jsonify({"error": "invalid_camera_action"}), 400
    cmd = desk_store.issue_camera_command(
        session_id,
        g.owner_id,
        action,
        crop_region=payload.get("crop_region"),
    )
    if not cmd:
        return jsonify({"error": "session_not_active"}), 409
    return jsonify({"ok": True, "command": cmd})


@bp.post("/api/desk/sessions/<session_id>/camera-settings")
def update_camera_settings(session_id: str):
    """从观测台远程调整或由已配对相机端同步变焦、画面旋转、抗反光曝光与低亮省电罩（相机端不可擅自开关实时流）."""
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    assert s is not None
    payload = json_body()
    is_camera_caller = bool(request.headers.get("X-Desk-Camera-Token", "").strip())
    updated = desk_store.update_camera_settings(
        session_id=session_id,
        owner_user_id=s.owner_user_id,
        zoom=payload.get("zoom"),
        rotation=payload.get("rotation"),
        dim_screen=payload.get("dim_screen"),
        exposure=payload.get("exposure"),
        live_view=None if is_camera_caller else payload.get("live_view"),
        trigger_preview=False if is_camera_caller else bool(payload.get("trigger_preview", False)),
    )
    if not updated:
        return jsonify({"error": "session_not_found"}), 404
    _save_camera_prefs(updated.owner_user_id, updated.camera_settings)
    return jsonify(updated.public_state())


def _jpeg_frame_response(raw: bytes, extra_headers: dict[str, str] | None = None) -> Response:
    """返回私有 JPEG 帧并支持 ETag/304 条件校验（不改变暂停/结束即 404 的隐私边界）."""
    etag = f'"{hashlib.sha256(raw).hexdigest()[:16]}"'
    headers = {
        "Cache-Control": "private, no-cache",
        "ETag": etag,
        "Vary": "Authorization, Cookie",
    }
    if extra_headers:
        headers.update(extra_headers)
    if _etag_matches(etag):
        return Response(status=304, headers=headers)
    return Response(raw, mimetype="image/jpeg", headers=headers)


@bp.get("/api/desk/sessions/<session_id>/preview-frame")
@student_only
def get_preview_frame(session_id: str):
    """仅限学生本人获取内存中的单张机位校准预览图 (不触发任何模型调用)."""
    raw = desk_store.get_preview_frame_bytes(session_id, g.owner_id)
    if not raw:
        return jsonify({"error": "no_preview_frame"}), 404
    return _jpeg_frame_response(raw)


@bp.get("/api/desk/sessions/<session_id>/live-frame")
@student_only
def get_live_frame(session_id: str):
    """仅限学生本人获取内存中的实时摄像头画面帧 (?meta=1 返回轻量修订号 JSON，暂停/结束即 404)."""
    if request.args.get("meta") in ("1", "true", "True"):
        meta = desk_store.get_live_frame_meta(session_id, g.owner_id)
        if meta is None:
            return jsonify({"error": "session_not_found"}), 404
        resp = jsonify(meta)
        resp.headers["Cache-Control"] = "private, no-store"
        return resp
    rev, raw, _live_on = desk_store.get_live_frame_with_revision(session_id, g.owner_id)
    if not raw:
        return jsonify({"error": "no_live_frame"}), 404
    etag = f'"live-{rev}"'
    inm = (request.headers.get("If-None-Match") or "").strip()
    if inm == etag or inm == f"W/{etag}":
        resp = Response(status=304)
        resp.headers["Cache-Control"] = "private, no-store"
        resp.headers["ETag"] = etag
        resp.headers["X-Desk-Live-Revision"] = str(rev)
        return resp
    return _jpeg_frame_response(raw, extra_headers={"ETag": etag, "X-Desk-Live-Revision": str(rev)})


@bp.get("/api/desk/sessions/<session_id>/live-stream")
@student_only
def stream_live_frames(session_id: str):
    """仅限学生本人的有界 MJPEG 实时预览流 (40s 自动收口, 暂停/结束/关隐屏即秒断开, 绝不落盘)."""
    owner_id = g.owner_id
    meta = desk_store.get_live_frame_meta(session_id, owner_id)
    if meta is None:
        return jsonify({"error": "session_not_found"}), 404
    if meta["ended"] or meta["paused"]:
        return jsonify({"error": "session_paused_or_ended"}), 409

    def _mjpeg_gen():
        last_rev = -1
        started = time.monotonic()
        while (time.monotonic() - started) < 40.0:
            rev, raw, live_on = desk_store.get_live_frame_with_revision(session_id, owner_id)
            if not live_on and raw is None:
                cur_meta = desk_store.get_live_frame_meta(session_id, owner_id)
                if cur_meta is None or cur_meta["ended"] or cur_meta["paused"] or not cur_meta["live_view"]:
                    break
            if raw and rev != last_rev:
                last_rev = rev
                header = (
                    f"--frame\r\n"
                    f"Content-Type: image/jpeg\r\n"
                    f"Content-Length: {len(raw)}\r\n"
                    f"X-Desk-Live-Revision: {rev}\r\n\r\n"
                ).encode("ascii")
                yield header + raw + b"\r\n"
            time.sleep(0.35)

    return Response(
        stream_with_context(_mjpeg_gen()),
        mimetype="multipart/x-mixed-replace; boundary=frame",
        headers={
            "Cache-Control": "private, no-store",
            "X-Accel-Buffering": "no",
        },
    )


@bp.post("/api/desk/sessions/<session_id>/rtc/signal")
def post_rtc_signal(session_id: str):
    """WebRTC 局域网 P2P 极速直连信令（纯内存 SDP/ICE 交换，仅同会话观测台与配对摄像头可访问）."""
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    assert s is not None
    payload = json_body()
    is_camera_token = bool(request.headers.get("X-Desk-Camera-Token", "").strip())
    req_role = str(payload.get("role") or ("camera" if is_camera_token else "viewer")).strip()
    if is_camera_token and req_role != "camera":
        return jsonify({"error": "forbidden_rtc_role"}), 403
    msg_type = str(payload.get("type") or "").strip()
    if msg_type not in ("viewer_ready", "offer", "answer", "ice", "reset"):
        return jsonify({"error": "invalid_rtc_signal_type"}), 400
    epoch_raw = payload.get("epoch")
    epoch = _safe_int(epoch_raw, 0) if epoch_raw is not None else None
    res = desk_store.post_rtc_signal(
        s,
        req_role,
        msg_type,
        epoch=epoch if (epoch is not None and epoch > 0) else None,
        sdp=payload.get("sdp"),
        candidate=payload.get("candidate"),
        mode=payload.get("mode"),
    )
    if res is None:
        return jsonify({"error": "rtc_signal_rejected"}), 409
    return jsonify(res)


@bp.get("/api/desk/sessions/<session_id>/rtc/signal")
def get_rtc_signal(session_id: str):
    """轮询本会话 WebRTC 信令与增量 ICE 候选（暂停/隐屏/结束即返回空信令）."""
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    assert s is not None
    is_camera_token = bool(request.headers.get("X-Desk-Camera-Token", "").strip())
    req_role = str(request.args.get("role") or ("camera" if is_camera_token else "viewer")).strip()
    if is_camera_token and req_role != "camera":
        return jsonify({"error": "forbidden_rtc_role"}), 403
    since_ice = max(0, _safe_int(request.args.get("since_ice"), 0))
    res = desk_store.get_rtc_signal(s, req_role, since_ice=since_ice)
    if res is None:
        return jsonify({"error": "session_not_found"}), 404
    resp = jsonify(res)
    resp.headers["Cache-Control"] = "private, no-store"
    return resp


def _parse_translate_request_params() -> tuple[str, dict[str, float] | None, bool, str, str]:
    """解析实时翻译端点参数（兼容 JSON body 与 multipart/form-data）。"""
    if request.is_json:
        body = json_body()
        mode = str(body.get("mode") or "auto").strip().lower()
        crop_raw = body.get("crop_region")
        auto_mode = bool(body.get("auto", False))
        source = str(body.get("source") or "live").strip().lower()
        text = str(body.get("text") or "").strip()
    else:
        mode = str(request.form.get("mode") or request.args.get("mode") or "auto").strip().lower()
        crop_str = request.form.get("crop_region") or request.args.get("crop_region") or ""
        crop_raw = None
        if crop_str:
            try:
                crop_raw = json.loads(crop_str)
            except ValueError:
                crop_raw = None
        auto_val = str(request.form.get("auto") or request.args.get("auto") or "").strip().lower()
        auto_mode = auto_val in ("1", "true", "yes")
        source = str(request.form.get("source") or request.args.get("source") or "live").strip().lower()
        text = str(request.form.get("text") or "").strip()

    if mode not in ("auto", "paper", "exam"):
        mode = "auto"
    if source not in ("live", "preview", "clean"):
        source = "live"
    crop_region = desk_store._sanitize_crop_region(crop_raw)
    return mode, crop_region, auto_mode, source, text


@bp.post("/api/desk/sessions/<session_id>/translate")
@student_only
def translate_desk_session(session_id: str):
    """桌面实时翻译（英文论文精读 / 英语阅读与题目伴读）：支持直传当前帧、点图局部裁段、高清预览帧、翻页自动防抖与贴文本."""
    s = desk_store.get_session_for_student(session_id, g.owner_id)
    if not s or s.ended:
        return jsonify({"error": "session_not_found"}), 404
    if s.paused:
        return jsonify({"error": "session_paused"}), 409

    vision = get_desk_vision()
    if not vision.configured():
        return jsonify({"error": "desk_vision_not_configured"}), 503

    mode, crop_region, auto_mode, source, text = _parse_translate_request_params()
    started = time.monotonic()

    # 1. 纯文本直译路径
    if text:
        try:
            translation = vision.translate_text(text, mode=mode)
        except LLMError as e:
            return jsonify({"error": str(e) or "translate_failed"}), 502
        desk_store.save_translation_snapshot(session_id, g.owner_id, None, translation, None)
        return jsonify(
            {
                "status": "ok",
                "mode": mode,
                "latency_ms": int((time.monotonic() - started) * 1000),
                "translation": translation,
            }
        )

    # 2. 图像实时翻译路径：优先使用客户端直传的最新帧（LAN MJPEG / WebRTC 零陈旧），否则回退内存 live/preview/clean 帧
    raw = _read_uploaded_image_bytes(max_bytes=MAX_FRAME_BYTES)
    if raw is None:
        if source == "preview":
            raw = desk_store.get_preview_frame_bytes(session_id, g.owner_id)
        elif source == "clean" and s.problem and s.problem.has_clean_frame:
            raw = desk_store.get_clean_frame_bytes(session_id, g.owner_id)
        if raw is None:
            _rev, live_raw, _live_on = desk_store.get_live_frame_with_revision(session_id, g.owner_id)
            raw = live_raw or desk_store.get_preview_frame_bytes(session_id, g.owner_id)
            if raw is None and s.problem and s.problem.has_clean_frame:
                raw = desk_store.get_clean_frame_bytes(session_id, g.owner_id)

    if not raw:
        return jsonify({"error": "no_frame_available"}), 404

    cropped = False
    target_bytes = raw
    if crop_region:
        cut = crop_clean_problem_region(raw, crop_region, pad=0.03, max_edge=1600)
        if cut:
            target_bytes = cut
            cropped = True

    fp = compute_frame_fingerprint(target_bytes)
    motion_state = desk_store.probe_translate_motion(
        session_id,
        g.owner_id,
        fp,
        force=(not auto_mode or cropped),
    )
    if motion_state is None:
        return jsonify({"error": "session_not_active"}), 409
    if auto_mode and motion_state in ("moving", "unchanged"):
        return jsonify({"status": motion_state, "skipped": True})

    try:
        translation = vision.translate_image(target_bytes, mode=mode, cropped=cropped)
    except LLMError as e:
        return jsonify({"error": str(e) or "translate_failed"}), 502

    desk_store.save_translation_snapshot(session_id, g.owner_id, fp, translation, target_bytes)
    return jsonify(
        {
            "status": "ok",
            "mode": mode,
            "cropped": cropped,
            "latency_ms": int((time.monotonic() - started) * 1000),
            "translation": translation,
        }
    )


@bp.post("/api/desk/sessions/<session_id>/translate/ask")
@student_only
def ask_desk_translation(session_id: str):
    """针对当前翻译页/段落的低延迟追问（指代、语法、长难句、公式含义等）."""
    s = desk_store.get_session_for_student(session_id, g.owner_id)
    if not s or s.ended:
        return jsonify({"error": "session_not_found"}), 404
    if s.paused:
        return jsonify({"error": "session_paused"}), 409

    vision = get_desk_vision()
    if not vision.configured():
        return jsonify({"error": "desk_vision_not_configured"}), 503

    payload = json_body()
    question = str(payload.get("question") or "").strip()
    if not question:
        return jsonify({"error": "question_required"}), 400
    mode = str(payload.get("mode") or "auto").strip().lower()
    if mode not in ("auto", "paper", "exam"):
        mode = "auto"

    prev_ctx, frame_bytes = desk_store.get_translation_context(session_id, g.owner_id)
    if not prev_ctx and isinstance(payload.get("context"), dict):
        prev_ctx = payload["context"]
    if not prev_ctx:
        return jsonify({"error": "no_translation_context"}), 409

    started = time.monotonic()
    try:
        ans = vision.answer_translation_followup(
            question,
            prev_ctx,
            image_bytes=frame_bytes,
            mode=mode,
        )
    except LLMError as e:
        return jsonify({"error": str(e) or "translate_ask_failed"}), 502

    return jsonify(
        {
            "ok": True,
            "answer": ans.get("answer", ""),
            "highlight_quote": ans.get("highlight_quote", ""),
            "latency_ms": int((time.monotonic() - started) * 1000),
        }
    )


@bp.post("/api/desk/translate")
@login_required
def translate_desk_standalone():
    """免会话实时翻译（未配对相机或家长/学生单机查论文/拍英文题也立即可用，纯内存不落盘）."""
    vision = get_desk_vision()
    if not vision.configured():
        return jsonify({"error": "desk_vision_not_configured"}), 503

    mode, crop_region, _auto_mode, _source, text = _parse_translate_request_params()
    started = time.monotonic()
    if text:
        try:
            translation = vision.translate_text(text, mode=mode)
        except LLMError as e:
            return jsonify({"error": str(e) or "translate_failed"}), 502
        return jsonify(
            {
                "status": "ok",
                "mode": mode,
                "latency_ms": int((time.monotonic() - started) * 1000),
                "translation": translation,
            }
        )

    raw = _read_uploaded_image_bytes(max_bytes=MAX_FRAME_BYTES)
    if not raw:
        return jsonify({"error": "image_or_text_required"}), 400

    cropped = False
    target_bytes = raw
    if crop_region:
        cut = crop_clean_problem_region(raw, crop_region, pad=0.03, max_edge=1600)
        if cut:
            target_bytes = cut
            cropped = True

    try:
        translation = vision.translate_image(target_bytes, mode=mode, cropped=cropped)
    except LLMError as e:
        return jsonify({"error": str(e) or "translate_failed"}), 502

    return jsonify(
        {
            "status": "ok",
            "mode": mode,
            "cropped": cropped,
            "latency_ms": int((time.monotonic() - started) * 1000),
            "translation": translation,
        }
    )


@bp.post("/api/desk/translate/ask")
@login_required
def ask_desk_translation_standalone():
    """免会话翻译结果追问."""
    vision = get_desk_vision()
    if not vision.configured():
        return jsonify({"error": "desk_vision_not_configured"}), 503
    payload = json_body()
    question = str(payload.get("question") or "").strip()
    ctx = payload.get("context")
    if not question:
        return jsonify({"error": "question_required"}), 400
    if not isinstance(ctx, dict):
        return jsonify({"error": "no_translation_context"}), 400
    mode = str(payload.get("mode") or "auto").strip().lower()
    if mode not in ("auto", "paper", "exam"):
        mode = "auto"
    started = time.monotonic()
    try:
        ans = vision.answer_translation_followup(question, ctx, image_bytes=None, mode=mode)
    except LLMError as e:
        return jsonify({"error": str(e) or "translate_ask_failed"}), 502
    return jsonify(
        {
            "ok": True,
            "answer": ans.get("answer", ""),
            "highlight_quote": ans.get("highlight_quote", ""),
            "latency_ms": int((time.monotonic() - started) * 1000),
        }
    )


def _parse_check_work_params() -> tuple[dict[str, float] | None, str, str, bool]:
    if request.is_json:
        body = json_body()
        crop_raw = body.get("crop_region")
        student_note = str(body.get("student_note") or "").strip()[:300]
        source = str(body.get("source") or "live").strip().lower()
        auto_mode = bool(body.get("auto", False))
    else:
        crop_str = request.form.get("crop_region") or request.args.get("crop_region") or ""
        crop_raw = None
        if crop_str:
            try:
                crop_raw = json.loads(crop_str)
            except ValueError:
                crop_raw = None
        student_note = str(request.form.get("student_note") or "").strip()[:300]
        source = str(request.form.get("source") or request.args.get("source") or "live").strip().lower()
        auto_raw = str(request.form.get("auto") or request.args.get("auto") or "").strip().lower()
        auto_mode = auto_raw in ("1", "true", "yes")
    if source not in ("live", "preview", "clean", "draft"):
        source = "live"
    return desk_store._sanitize_crop_region(crop_raw), student_note, source, auto_mode


@bp.post("/api/desk/sessions/<session_id>/check-work")
@student_only
def check_desk_work(session_id: str):
    """桌面实时作业核对（全科支持，免开题即可一键校验手写选项如 B / 填空 / 推导步骤，并支持写完自动检与折叠解析）."""
    s = desk_store.get_session_for_student(session_id, g.owner_id)
    if not s or s.ended:
        return jsonify({"error": "session_not_found"}), 404
    if s.paused:
        return jsonify({"error": "session_paused"}), 409

    vision = get_desk_vision()
    if not vision.configured():
        return jsonify({"error": "desk_vision_not_configured"}), 503

    crop_region, student_note, source, auto_mode = _parse_check_work_params()
    started = time.monotonic()

    raw = _read_uploaded_image_bytes(max_bytes=MAX_FRAME_BYTES)
    if raw is None:
        if source == "preview":
            raw = desk_store.get_preview_frame_bytes(session_id, g.owner_id)
        elif source == "draft":
            raw = desk_store.get_latest_draft_frame_bytes(session_id, g.owner_id)
        elif source == "clean":
            raw = desk_store.get_clean_frame_bytes(session_id, g.owner_id)
        if raw is None:
            _rev, live_raw, _live_on = desk_store.get_live_frame_with_revision(session_id, g.owner_id)
            raw = (
                live_raw
                or desk_store.get_latest_draft_frame_bytes(session_id, g.owner_id)
                or desk_store.get_preview_frame_bytes(session_id, g.owner_id)
                or desk_store.get_clean_frame_bytes(session_id, g.owner_id)
            )
    if not raw:
        return jsonify({"error": "no_frame_available"}), 404

    cropped = False
    target_bytes = raw
    if crop_region:
        cut = crop_clean_problem_region(raw, crop_region, pad=0.03, max_edge=1600)
        if cut:
            target_bytes = cut
            cropped = True

    fp = compute_frame_fingerprint(target_bytes)
    gate = desk_store.probe_check_motion(session_id, g.owner_id, fp, force=(not auto_mode))
    if gate is None:
        return jsonify({"error": "session_paused"}), 409
    if auto_mode and gate in ("writing", "unchanged"):
        return jsonify(
            {
                "ok": True,
                "status": gate,
                "latency_ms": int((time.monotonic() - started) * 1000),
            }
        )

    try:
        check_res = vision.check_homework_image(
            target_bytes,
            student_note=student_note,
            cropped=cropped,
        )
    except LLMError as e:
        return jsonify({"error": str(e) or "check_work_failed"}), 502

    # 同步保存一份紧凑上下文与核对基线指纹，方便紧接着「💬 追问本页」或「⚡ 写完自动检」去重
    compact_ctx = {
        "title": f"作业核对 · {check_res.get('subject') or '综合'}",
        "summary": check_res.get("overall_summary") or "",
        "paragraphs": [
            {
                "en": f"{it.get('question_ref', '')}: {it.get('question_summary', '')} (作答: {it.get('detected_answer', '')})",
                "zh": f"{it.get('feedback', '')} {it.get('hint', '')}".strip(),
            }
            for it in (check_res.get("items") or [])
        ],
        "key_sentence": None,
    }
    desk_store.save_translation_snapshot(
        session_id,
        g.owner_id,
        None,
        compact_ctx,
        target_bytes,
        check_fp=fp,
    )
    return jsonify(
        {
            "ok": True,
            "status": "ok",
            "cropped": cropped,
            "latency_ms": int((time.monotonic() - started) * 1000),
            "check": check_res,
        }
    )


def _insert_check_work_mistake(
    owner_user_id: int,
    payload: dict[str, Any],
    frame_bytes: bytes | None,
):
    raw_subject = str(payload.get("subject") or "综合").strip()[:16]
    subject = raw_subject if raw_subject in ("数学", "科学", "英语", "语文", "社会", "物理", "化学", "生物", "综合") else "综合"
    q_ref = str(payload.get("question_ref") or "").strip()[:32]
    q_summary = str(payload.get("question_summary") or "").strip()[:2000]
    detected_answer = str(payload.get("detected_answer") or "").strip()[:600]
    feedback = str(payload.get("feedback") or "").strip()[:1200]
    hint = str(payload.get("hint") or "").strip()[:600]
    explanation = str(payload.get("correct_explanation") or "").strip()[:2400]
    raw_inc = payload.get("include_image", True)
    if isinstance(raw_inc, str):
        include_image = raw_inc.strip().lower() in ("1", "true", "yes", "on")
    else:
        include_image = bool(raw_inc)

    if not q_summary and not feedback:
        return None, "mistake_content_required"

    question_text = f"{q_ref}：{q_summary}".strip("：") if q_ref else q_summary
    if not question_text:
        question_text = feedback[:120]
    wrong_answer = detected_answer or "（实时核对发现作答有误）"
    reason = feedback[:120] if feedback else "作业核对有误 · 待复盘"
    steps_parts = []
    if feedback:
        steps_parts.append(f"**核对反馈**：{feedback}")
    if hint:
        steps_parts.append(f"**自查线索**：{hint}")
    if explanation:
        steps_parts.append(f"**解析**：{explanation}")
    solution_steps = "\n\n".join(steps_parts)[:4000]

    today_str = dt.date.today().isoformat()
    exam_name = f"桌面实时核对 · {today_str}"
    clean_q_text = question_text[:4000]
    with db() as conn:
        existing = conn.execute(
            """SELECT id, image_path FROM mistakes
               WHERE owner_user_id = ? AND subject = ? AND exam_name = ? AND question_text = ?
               ORDER BY id DESC LIMIT 1""",
            (owner_user_id, subject, exam_name, clean_q_text),
        ).fetchone()
        if existing:
            ex_id = int(existing["id"])
            ex_img = str(existing["image_path"] or "")
            if not ex_img and include_image and frame_bytes:
                saved_image_path = _save_mistake_clean_image(frame_bytes)
                if saved_image_path:
                    conn.execute(
                        "UPDATE mistakes SET image_path = ? WHERE id = ? AND owner_user_id = ?",
                        (saved_image_path, ex_id, owner_user_id),
                    )
                    ex_img = saved_image_path
            return {
                "ok": True,
                "existed": True,
                "mistake_id": ex_id,
                "has_image": bool(ex_img),
            }, None

        saved_image_path = _save_mistake_clean_image(frame_bytes) if (include_image and frame_bytes) else None
        cur = conn.execute(
            """INSERT INTO mistakes
               (owner_user_id, subject, exam_name, question_text, wrong_answer,
                correct_answer, reason, knowledge_point, solution_steps, image_path)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                owner_user_id,
                subject,
                exam_name,
                clean_q_text,
                wrong_answer[:1000],
                explanation[:500] if explanation else "",
                reason[:500],
                q_ref or f"{subject}实时核对",
                solution_steps,
                saved_image_path,
            ),
        )
        mistake_id = int(cur.lastrowid)
    return {"ok": True, "existed": False, "mistake_id": mistake_id, "has_image": bool(saved_image_path)}, None


@bp.post("/api/desk/sessions/<session_id>/check-work/save-mistake")
@student_only
def save_desk_check_mistake(session_id: str):
    """一键将实时作业核对发现的错题收入错题本（自动附带刚核对的题目/裁切照片，当天同题自动去重）."""
    s = desk_store.get_session_for_student(session_id, g.owner_id)
    if not s or s.ended:
        return jsonify({"error": "session_not_found"}), 404
    payload = json_body()
    _ctx, frame_bytes = desk_store.get_translation_context(session_id, g.owner_id)
    if not frame_bytes:
        _rev, live_raw, _live_on = desk_store.get_live_frame_with_revision(session_id, g.owner_id)
        frame_bytes = live_raw
    result, err = _insert_check_work_mistake(g.owner_id, payload, frame_bytes)
    if err:
        return jsonify({"error": err}), 400
    return jsonify(result), (200 if result.get("existed") else 201)


@bp.post("/api/desk/check-work/save-mistake")
@login_required
def save_desk_check_mistake_standalone():
    """免会话实时作业核对一键收入错题本（可选附带单机拍照/粘贴的题目图片，当天同题自动去重）."""
    payload = json_body() if request.is_json else dict(request.form)
    frame_bytes = _read_uploaded_image_bytes(max_bytes=MAX_FRAME_BYTES)
    result, err = _insert_check_work_mistake(g.owner_id, payload, frame_bytes)
    if err:
        return jsonify({"error": err}), 400
    return jsonify(result), (200 if result.get("existed") else 201)


def _safe_csv_cell(val: Any) -> str:
    s = str(val if val is not None else "")
    if s and s[0] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + s
    return s


def _serialize_vocab_row(row, today_iso: str | None = None) -> dict[str, Any]:
    today = today_iso or dt.date.today().isoformat()
    mastered = bool(row["mastered"])
    raw_iv = row["interval_days"] if "interval_days" in row.keys() else 1.0
    try:
        interval_days = float(raw_iv if raw_iv is not None else 1.0)
    except (TypeError, ValueError):
        interval_days = 1.0
    next_rev = str((row["next_review_date"] if "next_review_date" in row.keys() else "") or "")
    review_cnt = int((row["review_count"] if "review_count" in row.keys() else 0) or 0)
    is_due = (not mastered) and (not next_rev or next_rev <= today)
    return {
        "id": int(row["id"]),
        "word": str(row["word"] or ""),
        "phonetic": str(row["phonetic"] or ""),
        "meaning": str(row["meaning"] or ""),
        "note": str(row["note"] or ""),
        "context_en": str(row["context_en"] or ""),
        "source_title": str(row["source_title"] or ""),
        "mode": str(row["mode"] or "auto"),
        "seen_count": int(row["seen_count"] or 1),
        "mastered": mastered,
        "interval_days": interval_days,
        "next_review_date": next_rev,
        "review_count": review_cnt,
        "is_due": is_due,
        "created_at": str(row["created_at"] or ""),
        "updated_at": str(row["updated_at"] or ""),
    }


@bp.get("/api/desk/vocab")
@login_required
def list_desk_vocab():
    """获取当前用户的桌面伴读生词本/学术术语本（支持 due/active/mastered/all 筛选、关键词检索与 SRS 到期计数）."""
    status = str(request.args.get("status") or "active").strip().lower()
    if status not in ("due", "active", "mastered", "all"):
        status = "active"
    q_raw = str(request.args.get("q") or "").strip()[:80]
    try:
        limit = max(1, min(120, int(request.args.get("limit", 60))))
    except (TypeError, ValueError):
        limit = 60

    today_iso = dt.date.today().isoformat()
    where_clauses = ["owner_user_id = ?"]
    params: list[Any] = [g.owner_id]
    if status == "due":
        where_clauses.append("mastered = 0 AND (next_review_date IS NULL OR next_review_date = '' OR next_review_date <= ?)")
        params.append(today_iso)
    elif status == "active":
        where_clauses.append("mastered = 0")
    elif status == "mastered":
        where_clauses.append("mastered = 1")
    if q_raw:
        escaped = q_raw.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        like_pat = f"%{escaped}%"
        where_clauses.append(
            "(LOWER(word) LIKE LOWER(?) ESCAPE '\\' OR LOWER(meaning) LIKE LOWER(?) ESCAPE '\\' "
            "OR LOWER(note) LIKE LOWER(?) ESCAPE '\\' OR LOWER(source_title) LIKE LOWER(?) ESCAPE '\\')"
        )
        params.extend([like_pat, like_pat, like_pat, like_pat])

    order_sql = (
        "mastered ASC, updated_at DESC, id DESC"
        if status == "all"
        else "COALESCE(NULLIF(next_review_date, ''), '0000-01-01') ASC, updated_at DESC, id DESC"
        if status == "due"
        else "updated_at DESC, id DESC"
    )
    where_sql = " AND ".join(where_clauses)
    params.append(limit)

    with db() as conn:
        counts = conn.execute(
            """SELECT
                 SUM(CASE WHEN mastered = 0 THEN 1 ELSE 0 END) AS active_count,
                 SUM(CASE WHEN mastered = 1 THEN 1 ELSE 0 END) AS mastered_count,
                 SUM(CASE WHEN mastered = 0 AND (next_review_date IS NULL OR next_review_date = '' OR next_review_date <= ?) THEN 1 ELSE 0 END) AS due_count
               FROM desk_vocab
               WHERE owner_user_id = ?""",
            (today_iso, g.owner_id),
        ).fetchone()
        rows = conn.execute(
            f"""SELECT * FROM desk_vocab
                WHERE {where_sql}
                ORDER BY {order_sql} LIMIT ?""",
            tuple(params),
        ).fetchall()

    return jsonify(
        {
            "due_count": int((counts["due_count"] if counts else 0) or 0),
            "active_count": int((counts["active_count"] if counts else 0) or 0),
            "mastered_count": int((counts["mastered_count"] if counts else 0) or 0),
            "items": [_serialize_vocab_row(r, today_iso) for r in rows],
        }
    )


@bp.get("/api/desk/vocab/export")
@login_required
def export_desk_vocab_csv():
    """导出个人伴读生词本为 UTF-8 BOM CSV（兼容 Excel 与 Anki 一键导入）."""
    status = str(request.args.get("status") or "all").strip().lower()
    if status not in ("due", "active", "mastered", "all"):
        status = "all"
    today_iso = dt.date.today().isoformat()
    where_clauses = ["owner_user_id = ?"]
    params: list[Any] = [g.owner_id]
    if status == "due":
        where_clauses.append("mastered = 0 AND (next_review_date IS NULL OR next_review_date = '' OR next_review_date <= ?)")
        params.append(today_iso)
    elif status == "active":
        where_clauses.append("mastered = 0")
    elif status == "mastered":
        where_clauses.append("mastered = 1")
    where_sql = " AND ".join(where_clauses)

    with db() as conn:
        rows = conn.execute(
            f"""SELECT * FROM desk_vocab
                WHERE {where_sql}
                ORDER BY mastered ASC, updated_at DESC, id DESC LIMIT 1000""",
            tuple(params),
        ).fetchall()

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(
        ["word", "phonetic", "meaning", "note", "context_en", "source_title", "interval_days", "next_review_date", "mastered"]
    )
    for r in rows:
        item = _serialize_vocab_row(r, today_iso)
        writer.writerow(
            [
                _safe_csv_cell(item["word"]),
                _safe_csv_cell(item["phonetic"]),
                _safe_csv_cell(item["meaning"]),
                _safe_csv_cell(item["note"]),
                _safe_csv_cell(item["context_en"]),
                _safe_csv_cell(item["source_title"]),
                int(round(item["interval_days"])),
                item["next_review_date"] or today_iso,
                "1" if item["mastered"] else "0",
            ]
        )

    csv_bytes = ("\ufeff" + buf.getvalue()).encode("utf-8")
    resp = Response(csv_bytes, mimetype="text/csv; charset=utf-8")
    resp.headers["Content-Disposition"] = f'attachment; filename="desk-vocab-{today_iso}.csv"'
    resp.headers["Cache-Control"] = "no-store, max-age=0"
    resp.headers["X-Content-Type-Options"] = "nosniff"
    return resp


@bp.post("/api/desk/vocab")
@login_required
def save_desk_vocab():
    """一键收藏生词或论文专业术语（按词形去重，再次遇到自动累加 seen_count 并恢复今日待复习）."""
    payload = json_body()
    word = str(payload.get("word") or "").strip()[:80]
    meaning = str(payload.get("meaning") or "").strip()[:160]
    if not word or not meaning:
        return jsonify({"error": "word_and_meaning_required"}), 400
    word_key = word.lower()
    phonetic = str(payload.get("phonetic") or "").strip()[:64]
    note = str(payload.get("note") or "").strip()[:160]
    context_en = str(payload.get("context_en") or "").strip()[:360]
    source_title = str(payload.get("source_title") or "").strip()[:80]
    mode = str(payload.get("mode") or "auto").strip().lower()
    if mode not in ("auto", "paper", "exam"):
        mode = "auto"
    today_iso = dt.date.today().isoformat()

    with db() as conn:
        conn.execute(
            """INSERT INTO desk_vocab
               (owner_user_id, word, word_key, phonetic, meaning, note, context_en, source_title, mode, interval_days, next_review_date)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, ?)
               ON CONFLICT(owner_user_id, word_key) DO UPDATE SET
                   word = excluded.word,
                   phonetic = CASE WHEN excluded.phonetic != '' THEN excluded.phonetic ELSE desk_vocab.phonetic END,
                   meaning = excluded.meaning,
                   note = CASE WHEN excluded.note != '' THEN excluded.note ELSE desk_vocab.note END,
                   context_en = CASE WHEN excluded.context_en != '' THEN excluded.context_en ELSE desk_vocab.context_en END,
                   source_title = CASE WHEN excluded.source_title != '' THEN excluded.source_title ELSE desk_vocab.source_title END,
                   mode = excluded.mode,
                   seen_count = desk_vocab.seen_count + 1,
                   mastered = 0,
                   interval_days = 1.0,
                   next_review_date = excluded.next_review_date,
                   updated_at = CURRENT_TIMESTAMP""",
            (g.owner_id, word, word_key, phonetic, meaning, note, context_en, source_title, mode, today_iso),
        )
        row = conn.execute(
            "SELECT * FROM desk_vocab WHERE owner_user_id = ? AND word_key = ?",
            (g.owner_id, word_key),
        ).fetchone()
    existed = int(row["seen_count"]) > 1
    return jsonify({"ok": True, "existed": existed, "item": _serialize_vocab_row(row, today_iso)}), (200 if existed else 201)


@bp.patch("/api/desk/vocab/<int:vocab_id>")
@login_required
def update_desk_vocab(vocab_id: int):
    """更新生词本状态：支持间隔复习打卡 review_result (good/again/mastered) 与兼容 mastered 布尔切换."""
    payload = json_body()
    review_result = str(payload.get("review_result") or "").strip().lower()
    today = dt.date.today()
    today_iso = today.isoformat()

    with db() as conn:
        existing = conn.execute(
            "SELECT * FROM desk_vocab WHERE id = ? AND owner_user_id = ?",
            (vocab_id, g.owner_id),
        ).fetchone()
        if not existing:
            return jsonify({"error": "vocab_not_found"}), 404

        if review_result in ("good", "again", "mastered"):
            cur_iv = float((existing["interval_days"] if "interval_days" in existing.keys() else 1.0) or 1.0)
            if review_result == "again":
                new_mastered = 0
                new_iv = 1.0
                new_next = today_iso
            elif review_result == "mastered":
                new_mastered = 1
                new_iv = 15.0
                new_next = (today + dt.timedelta(days=15)).isoformat()
            else:
                if cur_iv < 2.0:
                    new_iv = 3.0
                    new_mastered = 0
                elif cur_iv < 5.0:
                    new_iv = 7.0
                    new_mastered = 0
                elif cur_iv < 11.0:
                    new_iv = 15.0
                    new_mastered = 0
                else:
                    new_iv = 30.0
                    new_mastered = 1
                new_next = (today + dt.timedelta(days=int(round(new_iv)))).isoformat()
            conn.execute(
                """UPDATE desk_vocab
                   SET mastered = ?,
                       interval_days = ?,
                       next_review_date = ?,
                       review_count = COALESCE(review_count, 0) + 1,
                       updated_at = CURRENT_TIMESTAMP
                   WHERE id = ? AND owner_user_id = ?""",
                (new_mastered, new_iv, new_next, vocab_id, g.owner_id),
            )
        else:
            raw_m = payload.get("mastered", True)
            if isinstance(raw_m, str):
                mastered = 1 if raw_m.strip().lower() in ("1", "true", "yes", "on") else 0
            else:
                mastered = 1 if bool(raw_m) else 0
            new_iv = 15.0 if mastered else 1.0
            new_next = (today + dt.timedelta(days=15)).isoformat() if mastered else today_iso
            conn.execute(
                """UPDATE desk_vocab
                   SET mastered = ?,
                       interval_days = ?,
                       next_review_date = ?,
                       updated_at = CURRENT_TIMESTAMP
                   WHERE id = ? AND owner_user_id = ?""",
                (mastered, new_iv, new_next, vocab_id, g.owner_id),
            )
        row = conn.execute(
            "SELECT * FROM desk_vocab WHERE id = ? AND owner_user_id = ?",
            (vocab_id, g.owner_id),
        ).fetchone()
    return jsonify({"ok": True, "item": _serialize_vocab_row(row, today_iso)})


@bp.delete("/api/desk/vocab/<int:vocab_id>")
@login_required
def delete_desk_vocab(vocab_id: int):
    """删除生词本条目."""
    with db() as conn:
        cur = conn.execute(
            "DELETE FROM desk_vocab WHERE id = ? AND owner_user_id = ?",
            (vocab_id, g.owner_id),
        )
        if cur.rowcount == 0:
            return jsonify({"error": "vocab_not_found"}), 404
    return jsonify({"ok": True, "id": vocab_id})


@bp.post("/api/desk/voice-route")
@login_required
def route_desk_voice_command():
    """受控轻量模型结构化语音意图路由（禁止正则推断意图，支持未开题态直接口述核对/翻译/追问）."""
    vision = get_desk_vision()
    if not vision.configured():
        return jsonify({"error": "desk_vision_not_configured"}), 503
    payload = json_body()
    transcript = str(payload.get("transcript") or "").strip()[:240]
    if len(transcript) < 2:
        return jsonify({"ok": True, "matched": False, "intent": "none", "student_note": "", "question": ""})
    has_problem = bool(payload.get("has_problem", False))
    has_context = bool(payload.get("has_context", False))
    require_wake_word = bool(payload.get("require_wake_word", False))
    started = time.monotonic()
    try:
        routed = vision.route_voice_command(
            transcript,
            has_problem=has_problem,
            has_context=has_context,
            require_wake_word=require_wake_word,
        )
    except LLMError as e:
        return jsonify({"error": str(e) or "voice_route_failed"}), 502
    return jsonify(
        {
            "ok": True,
            **routed,
            "latency_ms": int((time.monotonic() - started) * 1000),
        }
    )


@bp.post("/api/desk/sessions/<session_id>/auto-rotate")
@student_only
def auto_rotate_desk_camera(session_id: str):
    """AI 一键自动摆正支架画面：视觉检测纸面文字朝向并自动顺时针纠偏 0/90/180/270°."""
    s = desk_store.get_session_for_student(session_id, g.owner_id)
    if not s or s.ended:
        return jsonify({"error": "session_not_found"}), 404
    if s.paused:
        return jsonify({"error": "session_paused"}), 409

    vision = get_desk_vision()
    if not vision.configured():
        return jsonify({"error": "desk_vision_not_configured"}), 503

    raw = _read_uploaded_image_bytes(max_bytes=MAX_FRAME_BYTES)
    if raw is None:
        _rev, live_raw, _live_on = desk_store.get_live_frame_with_revision(session_id, g.owner_id)
        raw = (
            live_raw
            or desk_store.get_preview_frame_bytes(session_id, g.owner_id)
            or desk_store.get_clean_frame_bytes(session_id, g.owner_id)
        )
    if not raw:
        return jsonify({"error": "no_frame_available"}), 404

    started = time.monotonic()
    try:
        ori = vision.detect_frame_orientation(raw)
    except LLMError as e:
        return jsonify({"error": str(e) or "auto_rotate_failed"}), 502

    fix = int(ori.get("clockwise_fix_deg", 0) or 0) % 360
    cur_rot = int((s.camera_settings or {}).get("rotation", 0) or 0) % 360
    next_rot = (cur_rot + fix) % 360 if fix in (90, 180, 270) else cur_rot
    updated = s
    if fix in (90, 180, 270):
        u = desk_store.update_camera_settings(session_id, g.owner_id, rotation=next_rot)
        if u:
            updated = u
            _save_camera_prefs(g.owner_id, u.camera_settings)
    return jsonify(
        {
            "ok": True,
            "applied_delta": fix,
            "rotation": next_rot,
            "confidence": ori.get("confidence", "medium"),
            "reason": ori.get("reason", ""),
            "latency_ms": int((time.monotonic() - started) * 1000),
            "state": updated.public_state(),
        }
    )


@bp.post("/api/desk/check-work")
@login_required
def check_desk_work_standalone():
    """免会话实时作业核对（单机拍照/传图即可批改核对）."""
    vision = get_desk_vision()
    if not vision.configured():
        return jsonify({"error": "desk_vision_not_configured"}), 503

    crop_region, student_note, _source, _auto = _parse_check_work_params()
    raw = _read_uploaded_image_bytes(max_bytes=MAX_FRAME_BYTES)
    if not raw:
        return jsonify({"error": "image_required"}), 400

    cropped = False
    target_bytes = raw
    if crop_region:
        cut = crop_clean_problem_region(raw, crop_region, pad=0.03, max_edge=1600)
        if cut:
            target_bytes = cut
            cropped = True

    started = time.monotonic()
    try:
        check_res = vision.check_homework_image(
            target_bytes,
            student_note=student_note,
            cropped=cropped,
        )
    except LLMError as e:
        return jsonify({"error": str(e) or "check_work_failed"}), 502

    return jsonify(
        {
            "ok": True,
            "cropped": cropped,
            "latency_ms": int((time.monotonic() - started) * 1000),
            "check": check_res,
        }
    )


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
    payload = json_body()
    s = desk_store.start_problem(
        session_id=session_id,
        owner_user_id=g.owner_id,
        label=payload.get("label", ""),
        preset=payload.get("preset", "standard"),
        early_min=payload.get("early_min"),
        late_min=payload.get("late_min"),
        max_hints=payload.get("max_hints"),
        plan_item_id=payload.get("plan_item_id"),
        subject=payload.get("subject"),
    )
    if not s:
        return jsonify({"error": "session_not_found"}), 404
    return jsonify(s.public_state())


@bp.post("/api/desk/sessions/<session_id>/start-from-mistake")
@student_only
def start_desk_problem_from_mistake(session_id: str):
    """从已沉淀的错题或微复盘日志一键上灯杆重做（渐进撤脚手架：限 1 条线索或 0 提示独立挑战）."""
    from constants import UPLOAD_DIR

    payload = json_body()
    explicit_mistake_id = _safe_int(payload.get("mistake_id"), 0) or None
    mistake_id = explicit_mistake_id
    review_log_id = _safe_int(payload.get("review_log_id") or payload.get("log_id"), 0) or None
    if not mistake_id and not review_log_id:
        return jsonify({"error": "mistake_or_log_required"}), 400

    scaffold_raw = str(payload.get("scaffold_mode") or payload.get("redo_mode") or "fading_1").strip()
    scaffold_mode = "solo_0" if scaffold_raw == "solo_0" else "fading_1"
    max_hints = 0 if scaffold_mode == "solo_0" else 1
    early_min = 3 if scaffold_mode == "solo_0" else 2
    late_min = 6

    existing_session = desk_store.get_session_for_student(session_id, g.owner_id)
    if not existing_session or existing_session.ended:
        return jsonify({"error": "session_not_found"}), 404

    log_row = None
    mistake_row = None
    with db() as conn:
        if review_log_id:
            log_row = conn.execute(
                """SELECT id, problem_label, subject, topic_tag, saved_mistake_id
                   FROM desk_problem_logs
                   WHERE id = ? AND owner_user_id = ?""",
                (review_log_id, g.owner_id),
            ).fetchone()
            if not log_row:
                return jsonify({"error": "review_log_not_found"}), 404
            if not mistake_id and log_row["saved_mistake_id"]:
                mistake_id = int(log_row["saved_mistake_id"])
        if mistake_id:
            mistake_row = conn.execute(
                """SELECT id, subject, question_text, knowledge_point, image_path
                   FROM mistakes
                   WHERE id = ? AND owner_user_id = ?""",
                (mistake_id, g.owner_id),
            ).fetchone()
            if not mistake_row and (explicit_mistake_id or not log_row):
                return jsonify({"error": "mistake_not_found"}), 404

    base_label = ""
    if log_row and (log_row["problem_label"] or "").strip():
        base_label = str(log_row["problem_label"]).strip()
    elif mistake_row and (mistake_row["knowledge_point"] or "").strip():
        base_label = str(mistake_row["knowledge_point"]).strip()
    elif mistake_row:
        base_label = f"错题 #{mistake_row['id']}"
    else:
        base_label = "错题重做"

    raw_redo_sub = str(
        (mistake_row["subject"] if mistake_row and mistake_row["subject"] else None)
        or (log_row["subject"] if log_row and log_row["subject"] else None)
        or "数学"
    ).strip()
    redo_subject = "科学" if raw_redo_sub in ("科学", "物理", "化学", "生物") else "数学"

    prob_label = base_label if base_label.startswith("重做") else f"重做 · {base_label}"
    prob_label = prob_label[:24]

    s = desk_store.start_problem(
        session_id=session_id,
        owner_user_id=g.owner_id,
        label=prob_label,
        preset="standard",
        early_min=early_min,
        late_min=late_min,
        max_hints=max_hints,
        source_mistake_id=int(mistake_row["id"]) if mistake_row else None,
        source_log_id=int(log_row["id"]) if log_row else None,
        redo_mode=scaffold_mode,
        subject=redo_subject,
    )
    if not s or not s.problem:
        return jsonify({"error": "session_not_found"}), 404
    pid = s.problem.problem_id

    clean_loaded = False
    if mistake_row and (mistake_row["image_path"] or "").strip():
        rel_path = str(mistake_row["image_path"]).strip()
        try:
            base_dir = (UPLOAD_DIR / "mistakes").resolve()
            full_path = (UPLOAD_DIR / rel_path).resolve()
            if base_dir in full_path.parents and full_path.is_file():
                raw = full_path.read_bytes()
                if 0 < len(raw) <= MAX_FRAME_BYTES:
                    locked = desk_store.set_clean_frame(s, raw, expected_problem_id=pid)
                    if locked:
                        clean_loaded = True
                        bg_submit(_run_t0_presolve_bg, s.session_id, pid, raw, prob_label)
        except OSError as e:
            logger.warning("start_from_mistake image load skipped: %s", e)

    if not clean_loaded:
        topic_tag = (
            str(log_row["topic_tag"] or "").strip()
            if log_row and log_row["topic_tag"]
            else (str(mistake_row["knowledge_point"] or "").strip() if mistake_row else "")
        )
        q_text = str(mistake_row["question_text"] or "").strip() if mistake_row else ""
        if q_text or topic_tag:
            seeded_extract = {
                "legible": True,
                "subject": redo_subject,
                "topic_tag": topic_tag or f"初三{redo_subject}",
                "difficulty_tier": "standard",
                "problem_text": q_text[:2000],
                "given_conditions": [],
                "target_question": "",
                "condition_regions": [],
            }
            should_presolve = bool(q_text) and get_desk_solver().configured()
            seeded_ok = desk_store.seed_problem_extract(
                s.session_id,
                pid,
                seeded_extract,
                start_solving=should_presolve,
            )
            if seeded_ok and should_presolve:
                bg_submit(_run_text_blueprint_bg, s.session_id, pid, seeded_extract)

    fresh = desk_store.get_session_for_student(s.session_id, g.owner_id) or s
    return jsonify(fresh.public_state())


@bp.post("/api/desk/sessions/<session_id>/pause")
@student_only
def pause_desk_session(session_id: str):
    payload = json_body()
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
    """仅限学生本人获取内存中的干净原题帧 (支持 ?thumb=1 轻量化缩略图，全屏放大读取原图)."""
    raw = desk_store.get_clean_frame_bytes(session_id, g.owner_id)
    if not raw:
        return jsonify({"error": "no_clean_frame"}), 404
    if request.args.get("thumb") in ("1", "true", "True"):
        thumb = make_jpeg_thumbnail(raw, max_edge=540, quality=72)
        if thumb:
            raw = thumb
    return _jpeg_frame_response(raw)


@bp.get("/api/desk/sessions/<session_id>/draft-frame")
@student_only
def get_draft_frame(session_id: str):
    """仅限学生本人获取内存中的最新草稿帧 (支持 ?thumb=1 轻量化缩略图，点图纠偏/全屏读取原图)."""
    raw = desk_store.get_latest_draft_frame_bytes(session_id, g.owner_id)
    if not raw:
        return jsonify({"error": "no_draft_frame"}), 404
    if request.args.get("thumb") in ("1", "true", "True"):
        thumb = make_jpeg_thumbnail(raw, max_edge=540, quality=72)
        if thumb:
            raw = thumb
    return _jpeg_frame_response(raw)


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
    # 生产由 Nginx 无条件覆写 X-Real-IP；避免直接信任客户端可任意伪造的 X-Forwarded-For 绕过配对限流
    real_ip = (request.headers.get("X-Real-IP") or "").strip()
    if real_ip:
        return real_ip
    return request.remote_addr or "unknown"


@bp.post("/api/desk/pair")
def pair_camera():
    """iPhone 采集端消费一次性 6 位配对码, 换取本会话专属的临时 camera_token (可选同时绑定固定灯杆机位)."""
    ip = _client_ip()
    payload = json_body()
    code = payload.get("code", "")
    client_kind = payload.get("client", "web")
    remember_device = bool(payload.get("remember_device", False))
    device_name = str(payload.get("device_name") or "灯杆观察眼").strip()[:40]
    paired, err = desk_store.pair_camera_atomic(code, client_kind=client_kind, client_ip=ip)
    if err == "too_many_pair_attempts":
        return jsonify({"error": "too_many_pair_attempts"}), 429
    if not paired:
        return jsonify({"error": "invalid_or_expired_pair_code"}), 404
    owner_uid = paired.pop("owner_user_id", None)
    if remember_device and owner_uid:
        paired["trusted_device"] = _create_trusted_camera(
            owner_user_id=int(owner_uid),
            device_name=device_name,
            client_type=str(client_kind or "ios-app"),
        )
    return jsonify(paired)


@bp.post("/api/desk/sessions/<session_id>/camera/bind")
def bind_trusted_camera(session_id: str):
    """已配对的观察眼一键绑定为常用固定灯杆机位 (免每晚拆机扫码)."""
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    payload = json_body()
    device_name = str(payload.get("device_name") or "灯杆观察眼").strip()[:40]
    client_type = str(payload.get("client") or s.camera_client or "ios-app").strip()[:24]
    bound = _create_trusted_camera(
        owner_user_id=s.owner_user_id,
        device_name=device_name,
        client_type=client_type,
    )
    return jsonify({"ok": True, "trusted_device": bound}), 201


@bp.post("/api/desk/camera/auto-connect")
def auto_connect_camera():
    """固定灯杆观察眼凭 X-Desk-Device-Token 静默探测学生是否已在 iPad 开启伴学会话.

    隐私边界: 无活跃会话时仅返回 waiting=true，相机端保持关闭摄像头待机，绝不私自建会话。
    """
    dev_token = request.headers.get("X-Desk-Device-Token", "").strip()
    if not dev_token:
        return jsonify({"error": "missing_device_token"}), 401
    tok_hash = _hash_device_token(dev_token)
    now_iso = dt.datetime.now(dt.timezone.utc).isoformat()
    with db() as conn:
        row = conn.execute(
            """SELECT id, owner_user_id, device_name, client_type
               FROM desk_trusted_cameras
               WHERE token_hash = ? AND revoked_at IS NULL""",
            (tok_hash,),
        ).fetchone()
        if not row:
            return jsonify({"error": "invalid_or_revoked_device_token"}), 401
        conn.execute(
            "UPDATE desk_trusted_cameras SET last_seen_at = ? WHERE id = ?",
            (now_iso, row["id"]),
        )
        owner_uid = int(row["owner_user_id"])
        device_name = str(row["device_name"])
        client_type = str(row["client_type"] or "ios-app")

    payload = json_body()
    client_kind = str(payload.get("client") or client_type or "ios-app")[:24]
    attached = desk_store.attach_trusted_camera(owner_uid, client_kind=client_kind)
    if not attached:
        return jsonify({"waiting": True, "device_name": device_name})
    return jsonify({"waiting": False, "device_name": device_name, **attached})


@bp.get("/api/desk/trusted-cameras")
@student_only
def list_trusted_cameras():
    """学生查看已绑定的常驻灯杆观察眼列表."""
    with db() as conn:
        rows = conn.execute(
            """SELECT id, device_name, client_type, created_at, last_seen_at
               FROM desk_trusted_cameras
               WHERE owner_user_id = ? AND revoked_at IS NULL
               ORDER BY id DESC LIMIT 10""",
            (g.owner_id,),
        ).fetchall()
    return jsonify(rows_to_dicts(rows))


@bp.delete("/api/desk/trusted-cameras/<int:device_id>")
@student_only
def revoke_trusted_camera(device_id: int):
    """学生一键解绑固定灯杆观察眼，并立即断开当前会话相机令牌."""
    now_iso = dt.datetime.now(dt.timezone.utc).isoformat()
    with db() as conn:
        row = conn.execute(
            "SELECT owner_user_id FROM desk_trusted_cameras WHERE id = ? AND revoked_at IS NULL",
            (device_id,),
        ).fetchone()
        if not row or int(row["owner_user_id"]) != g.owner_id:
            return jsonify({"error": "not_found"}), 404
        conn.execute(
            "UPDATE desk_trusted_cameras SET revoked_at = ? WHERE id = ?",
            (now_iso, device_id),
        )
    desk_store.disconnect_camera_for_student(g.owner_id)
    return jsonify({"ok": True, "id": device_id})


@bp.get("/api/desk/sessions/<session_id>/camera-status")
def camera_status(session_id: str):
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    ack_id = (request.args.get("ack_cmd_id") or "").strip() or None
    pending_cmd = desk_store.get_pending_camera_command(s.session_id, ack_cmd_id=ack_id)
    cmd_id = pending_cmd.get("id", "") if isinstance(pending_cmd, dict) else ""
    live_on = bool((s.camera_settings or {}).get("live_view", False))
    rtc_wanted_at = float((s.rtc_signal or {}).get("viewer_wanted_at") or 0.0)
    rtc_viewer_wanted = bool(
        live_on and not s.paused and not s.ended and (time.time() - rtc_wanted_at) <= 25.0
    )
    etag = f'"cs-{s.state_version}-{int(s.paused)}-{int(s.ended)}-{cmd_id}-{int(rtc_viewer_wanted)}"'
    vary = "Authorization, Cookie, X-Desk-Camera-Token"
    if not ack_id and _etag_matches(etag):
        return Response(
            status=304,
            headers={
                "Cache-Control": "private, no-cache",
                "ETag": etag,
                "Vary": vary,
            },
        )
    body = {
        "session_id": s.session_id,
        "paused": s.paused,
        "ended": s.ended,
        "experiment_mode": s.experiment_mode,
        "problem": s.public_problem_view(),
        "camera_settings": dict(s.camera_settings),
        "pending_command": pending_cmd,
        "rtc_viewer_wanted": rtc_viewer_wanted,
    }
    resp = jsonify(body)
    resp.headers["Cache-Control"] = "private, no-cache"
    resp.headers["ETag"] = etag
    resp.headers["Vary"] = vary
    return resp


@bp.post("/api/desk/sessions/<session_id>/preview-frame")
def upload_preview_frame(session_id: str):
    """上传单张机位校准预览帧 (零 AI 模型开销，纯 /dev/shm 内存，便于观测台查看俯拍构图)."""
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    raw = _read_uploaded_image_bytes()
    if not raw:
        return jsonify({"error": "invalid_image"}), 400
    raw = _reconcile_uploaded_frame_rotation(raw, s, _read_uploaded_frame_rotation(), quality=84)
    rev = desk_store.set_preview_frame(s, raw)
    if rev is None:
        return jsonify({"error": "session_paused_or_ended"}), 409
    return jsonify({"ok": True, "preview_revision": rev})


@bp.post("/api/desk/sessions/<session_id>/live-frame")
def upload_live_frame(session_id: str):
    """接收摄像头/边缘桥接器推送的轻量实时预览帧 (支持裸 JPEG / multipart / base64，单槽覆盖 /dev/shm，上限 2MB)."""
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    raw = _read_uploaded_image_bytes(max_bytes=2 * 1024 * 1024)
    if not raw:
        return jsonify({"error": "invalid_live_image"}), 400
    rev = desk_store.set_live_frame(s, raw, frame_rotation=_read_uploaded_frame_rotation())
    if rev is None:
        return jsonify({"error": "session_paused_or_ended"}), 409
    return jsonify({"ok": True, "live_revision": rev})


@bp.post("/api/desk/sessions/<session_id>/clean-frame")
def upload_clean_frame(session_id: str):
    """T0 定格干净原题图 -> 若观测台从实时画面点选了单题框则先在纯内存自动高分直裁，再异步触发 Qwen 读题 + Gemini 预解."""
    s, err = _resolve_camera_or_student_session(session_id)
    if err:
        return err
    raw = _read_uploaded_image_bytes()
    if not raw:
        return jsonify({"error": "invalid_image"}), 400
    raw = _reconcile_uploaded_frame_rotation(raw, s, _read_uploaded_frame_rotation(), quality=88)
    crop_box = desk_store.consume_pending_clean_crop(s.session_id)
    if crop_box:
        cropped = crop_clean_problem_region(raw, crop_box)
        if cropped:
            raw = cropped
    res = desk_store.set_clean_frame(s, raw)
    if not res:
        return jsonify({"error": "session_paused_or_ended"}), 409
    problem_id, revision = res
    fresh = desk_store.get_session_for_student(s.session_id, s.owner_user_id)
    problem_label = fresh.problem.label if (fresh and fresh.problem) else ""
    clean_rev = fresh.problem.clean_revision if (fresh and fresh.problem) else 1
    bg_submit(_run_t0_presolve_bg, s.session_id, problem_id, raw, problem_label)
    return jsonify(
        {
            "ok": True,
            "problem_id": problem_id,
            "revision": revision,
            "clean_revision": clean_rev,
            "blueprint_status": "extracting",
        }
    ), 202


@bp.post("/api/desk/sessions/<session_id>/retry-presolve")
@student_only
def retry_desk_presolve(session_id: str):
    """原地复用 /dev/shm 干净原题图重跑 T0 识题与后台蓝图预解（无需重新拍照）."""
    snap, err = desk_store.retry_presolve_snapshot(session_id, g.owner_id)
    if err:
        code = 409 if err in ("session_paused", "presolve_in_progress", "presolve_already_ready") else 404
        return jsonify({"error": err}), code
    assert snap is not None
    try:
        bg_submit(
            _run_t0_presolve_bg,
            snap["session_id"],
            snap["problem_id"],
            snap["clean_frame_bytes"],
            snap["label"],
        )
    except Exception:
        logger.exception("retry presolve bg_submit failed")
        desk_store.update_blueprint(session_id, snap["problem_id"], None, ok=False)
        return jsonify({"error": "presolve_submit_failed"}), 503
    return jsonify({"ok": True, "state": snap["state"]}), 202


@bp.post("/api/desk/sessions/<session_id>/clean-frame/crop")
@student_only
def crop_clean_frame(session_id: str):
    """学生在 iPad 框选一页多题中的单道原题，纯内存裁剪后立即重新 T0 识题与预解."""
    payload = json_body()
    crop_region = payload.get("crop_region")
    if not isinstance(crop_region, dict):
        return jsonify({"error": "invalid_crop_region"}), 400
    s = desk_store.get_session_for_student(session_id, g.owner_id)
    if not s or s.ended or s.paused or not s.problem:
        return jsonify({"error": "session_paused_or_ended"}), 409
    expected_pid = s.problem.problem_id
    raw = desk_store.get_clean_frame_bytes(session_id, g.owner_id)
    if not raw:
        return jsonify({"error": "no_clean_frame"}), 404
    cropped = crop_clean_problem_region(raw, crop_region)
    if not cropped:
        return jsonify({"error": "invalid_crop_region"}), 400
    res = desk_store.set_clean_frame(s, cropped, expected_problem_id=expected_pid)
    if not res:
        return jsonify({"error": "problem_changed_or_paused"}), 409
    problem_id, revision = res
    fresh = desk_store.get_session_for_student(s.session_id, s.owner_user_id)
    if not fresh or not fresh.problem or fresh.problem.problem_id != problem_id:
        return jsonify({"error": "problem_changed_or_paused"}), 409
    problem_label = fresh.problem.label
    clean_rev = fresh.problem.clean_revision
    bg_submit(_run_t0_presolve_bg, s.session_id, problem_id, cropped, problem_label)
    return jsonify(
        {
            "ok": True,
            "problem_id": problem_id,
            "revision": revision,
            "clean_revision": clean_rev,
            "blueprint_status": "extracting",
        }
    ), 202


@bp.post("/api/desk/sessions/<session_id>/clean-frame/rotate")
@student_only
def rotate_clean_frame(session_id: str):
    """学生在 iPad / Web 一键原地旋转已定格的 T0 干净原题图，纯内存旋转后立即重跑 T0 识题与预解（无需重拍）."""
    payload = json_body()
    deg = _safe_int(payload.get("degrees"), 90) % 360
    if deg not in (90, 180, 270):
        return jsonify({"error": "invalid_rotation"}), 400
    s = desk_store.get_session_for_student(session_id, g.owner_id)
    if not s or s.ended or s.paused or not s.problem:
        return jsonify({"error": "session_paused_or_ended"}), 409
    expected_pid = s.problem.problem_id
    raw = desk_store.get_clean_frame_bytes(session_id, g.owner_id)
    if not raw:
        return jsonify({"error": "no_clean_frame"}), 404
    rotated = rotate_jpeg_bytes(raw, deg, quality=88)
    if not rotated:
        return jsonify({"error": "invalid_image"}), 400
    res = desk_store.set_clean_frame(s, rotated, expected_problem_id=expected_pid)
    if not res:
        return jsonify({"error": "problem_changed_or_paused"}), 409
    problem_id, revision = res
    fresh = desk_store.get_session_for_student(s.session_id, s.owner_user_id)
    if not fresh or not fresh.problem or fresh.problem.problem_id != problem_id:
        return jsonify({"error": "problem_changed_or_paused"}), 409
    problem_label = fresh.problem.label
    clean_rev = fresh.problem.clean_revision
    bg_submit(_run_t0_presolve_bg, s.session_id, problem_id, rotated, problem_label)
    return jsonify(
        {
            "ok": True,
            "problem_id": problem_id,
            "revision": revision,
            "clean_revision": clean_rev,
            "blueprint_status": "extracting",
            "state": fresh.public_state(),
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
    raw = _reconcile_uploaded_frame_rotation(raw, s, _read_uploaded_frame_rotation(), quality=84)
    has_new_stroke_raw = request.form.get("has_new_stroke")
    if has_new_stroke_raw is None:
        payload = json_body()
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
    payload = json_body()
    event = str(payload.get("event", "idle_tick")).strip()
    if event not in ("hand_occluded", "paper_moved", "visible", "new_stroke", "repeated_erase", "idle_tick"):
        return jsonify({"error": "invalid_event"}), 400
    outcome = desk_store.record_observation(s, event)
    if request.args.get("slim") in ("1", "true", "True"):
        return jsonify({"ok": True, "outcome": outcome})
    fresh = desk_store.get_session_for_student(s.session_id, s.owner_user_id) or s
    return jsonify({"outcome": outcome, "state": fresh.public_state()})


# ---------------------------------------------------------------------------
# 核心启发接口: POST /api/desk/hint (Qwen 读草稿 + Gemini 启发 + 独立防泄题审查)
# ---------------------------------------------------------------------------

def _sanitize_bbox(bbox: Any) -> list[float] | None:
    if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
        return None
    try:
        x1, y1, x2, y2 = [float(c) for c in bbox]
    except (TypeError, ValueError):
        return None
    if any(c != c for c in (x1, y1, x2, y2)):  # NaN guard
        return None
    lx1, lx2 = max(0.0, min(x1, x2)), min(1.0, max(x1, x2))
    ly1, ly2 = max(0.0, min(y1, y2)), min(1.0, max(y1, y2))
    if (lx2 - lx1) < 0.03 or (ly2 - ly1) < 0.02:
        return None
    return [round(lx1, 4), round(ly1, 4), round(lx2, 4), round(ly2, 4)]


def _resolve_region_bbox(problem_extract: dict[str, Any], highlight_label: str | None) -> dict[str, Any] | None:
    if not highlight_label:
        return None
    needle = str(highlight_label).strip()
    if not needle:
        return None
    for reg in problem_extract.get("condition_regions") or []:
        if not isinstance(reg, dict):
            continue
        label = str(reg.get("label", "")).strip()
        bbox = _sanitize_bbox(reg.get("bbox"))
        if label and bbox and (needle in label or label in needle):
            return {"label": label[:32], "bbox": bbox}
    return None


def _resolve_draft_region(
    draft_analysis: dict[str, Any],
    hint_raw: dict[str, Any],
    reason_tag: str,
    has_draft_image: bool,
) -> dict[str, Any] | None:
    """从草稿视觉分析中解析非剧透的疑点/当前行柔光框（仅框住学生自己写出的行）."""
    if not has_draft_image or not isinstance(draft_analysis, dict):
        return None
    slip = draft_analysis.get("suspected_copy_or_sign_error") or {}
    if isinstance(slip, dict) and slip.get("found") is True:
        bbox = _sanitize_bbox(slip.get("focus_bbox"))
        if bbox:
            ref = str(slip.get("line_ref") or "").strip()[:16]
            return {"label": f"核对：{ref}" if ref else "核对这一行", "bbox": bbox}
    if bool(hint_raw.get("highlight_draft")) or reason_tag == "check_sign":
        bbox = _sanitize_bbox(draft_analysis.get("latest_step_bbox"))
        if bbox:
            return {"label": "当前推演行", "bbox": bbox}
    return None


@bp.post("/api/desk/hint")
@student_only
def request_desk_hint():
    """仅学生本人可调用的伴学启发接口.

    响应严格限定在 {action, question, region, show_clean_diagram, hint_level, hints_used, max_hints, revision, source}.
    绝不返回完整答案、解析或蓝图.
    """
    payload = json_body()
    session_id = str(payload.get("session_id", "")).strip()
    problem_id = payload.get("problem_id")
    request_seq = max(0, _safe_int(payload.get("request_seq"), 0))
    student_note = str(payload.get("student_note") or "")[:120]
    focus_region = payload.get("focus_region") if isinstance(payload.get("focus_region"), dict) else None
    enable_micro_check = bool(payload.get("enable_micro_check", False))
    skip_micro_check = bool(payload.get("skip_micro_check", False))
    force_hint = bool(payload.get("force_hint", False))
    micro_check_choice = str(payload.get("micro_check_choice") or "").strip()[:48]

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

    # 真苏格拉底 5 秒微确认（防 L2 机械连点“伪启发”）：不占提示次数，保留一键跳过逃生口
    if (
        enable_micro_check
        and hint_level >= 2
        and not micro_check_choice
        and not skip_micro_check
        and not student_note
    ):
        mc = build_micro_check(snap["problem_extract"], snap["blueprint"])
        result = {
            "action": "micro_check",
            "question": mc["prompt"],
            "micro_check": mc,
            "region": None,
            "draft_region": None,
            "micro_board": None,
            "show_clean_diagram": False,
            "hint_level": hint_level,
            "reason_tag": "micro_check",
            "source": "socratic_micro_check",
        }
        fresh, committed = desk_store.commit_hint_if_fresh(
            session_id, g.owner_id, snap["problem_id"], snap["draft_revision"], result
        )
        return jsonify(committed), (200 if fresh else 409)

    vision = get_desk_vision()
    solver = get_desk_solver()

    # 未配置模型时直接返回预审通用提示, 保证系统始终可用
    if not solver.configured():
        result = {
            "action": "ask_question",
            "question": pick_fallback_hint(
                hint_level, previous_hints, subject=str(snap.get("subject") or "数学")
            ),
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
        not snap.get("cached_draft_analysis")
        and not inline_draft_bytes
        and not focus_region
    ):
        fresh_cached = desk_store.get_fresh_cached_draft_analysis(
            session_id, g.owner_id, snap["problem_id"], snap["draft_revision"]
        )
        if fresh_cached:
            snap["cached_draft_analysis"] = fresh_cached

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
            # 视觉读草稿失败时优先取已核验的 T0 题目专属问句，否则退回通用安全问题, 绝不瞎编
            fb_q, used_cp = pick_best_fallback_hint(
                hint_level,
                previous_hints,
                snap["blueprint"],
                subject=str(snap.get("subject") or "数学"),
            )
            result = {
                "action": "ask_question",
                "question": fb_q,
                "region": None,
                "show_clean_diagram": False,
                "hint_level": hint_level,
                "reason_tag": "vision_fallback",
                "source": "fallback_vision_checkpoint" if used_cp else "fallback_vision_error",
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
        logger.info(
            "desk hint sid=%s pid=%s action=%s reason=%s source=%s fresh=%s cache_hit=%s ms=%d",
            session_id, snap["problem_id"], committed.get("action"),
            result.get("reason_tag"), result.get("source"), fresh,
            vision_cache_hit, result.get("latency_ms", 0),
        )
        return jsonify(committed), (200 if fresh else 409)

    # Step 2: 若已接近完成只剩最后算术, 直接 hold 把最后一步留给她；
    # 若学生显式补充说明/框选卡点/主动点“我其实还卡着”(force_hint)，则绝不误拦，继续生成启发问句
    explicit_help_override = bool(
        force_hint or student_note or focus_region or micro_check_choice or skip_micro_check
    )
    if draft_analysis.get("progress_state") == "near_done" and not explicit_help_override:
        result = {
            "action": "hold",
            "question": "",
            "region": None,
            "show_clean_diagram": False,
            "hint_level": hint_level,
            "reason_tag": "near_done",
            "source": "rule_hold",
            "vision_cache_hit": vision_cache_hit,
            "latency_ms": int((time.perf_counter() - t_req_start) * 1000),
        }
        fresh, committed = desk_store.commit_hint_if_fresh(
            session_id, g.owner_id, snap["problem_id"], snap["draft_revision"], result
        )
        logger.info(
            "desk hint sid=%s pid=%s action=%s reason=%s source=%s fresh=%s cache_hit=%s ms=%d",
            session_id, snap["problem_id"], committed.get("action"),
            result.get("reason_tag"), result.get("source"), fresh,
            vision_cache_hit, result.get("latency_ms", 0),
        )
        return jsonify(committed), (200 if fresh else 409)

    # Step 3: Gemini 生成唯一 ≤35 字问句（含可选 SVG 微板书）
    try:
        hint_raw = solver.generate_hint(
            problem_extract=snap["problem_extract"],
            blueprint=snap["blueprint"],
            draft_analysis=draft_analysis,
            hint_level=hint_level,
            previous_hints=previous_hints,
            student_note=student_note,
            micro_check_choice=micro_check_choice,
        )
    except LLMError as e:
        logger.warning("desk Tn solver generate_hint failed: %s", e)
        fb_q, used_cp = pick_best_fallback_hint(
            hint_level,
            previous_hints,
            snap["blueprint"],
            subject=str(snap.get("subject") or "数学"),
        )
        result = {
            "action": "ask_question",
            "question": fb_q,
            "region": None,
            "show_clean_diagram": False,
            "hint_level": hint_level,
            "reason_tag": "solver_fallback",
            "source": "fallback_solver_checkpoint" if used_cp else "fallback_solver_error",
            "vision_cache_hit": vision_cache_hit,
            "latency_ms": int((time.perf_counter() - t_req_start) * 1000),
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
    has_draft_img = bool(draft_frames)
    region = (
        _resolve_region_bbox(snap["problem_extract"], hint_raw.get("highlight_label"))
        if action == "ask_question"
        else None
    )
    draft_region = (
        _resolve_draft_region(draft_analysis, hint_raw, reason_tag, has_draft_img)
        if action == "ask_question"
        else None
    )
    micro_board = (
        sanitize_micro_board(hint_raw.get("micro_board"), previous_hints, snap["blueprint"])
        if action == "ask_question"
        else None
    )
    show_clean = (
        (bool(hint_raw.get("show_clean_diagram", False)) or region is not None)
        and action == "ask_question"
        and snap["clean_frame_bytes"] is not None
    )
    source = "fallback_llm_solver" if getattr(solver, "last_call_used_fallback", False) else "gemini_solver"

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
                        if r_action == "ask_question"
                        else None
                    )
                    draft_region = (
                        _resolve_draft_region(draft_analysis, retry_raw, reason_tag, has_draft_img)
                        if r_action == "ask_question"
                        else None
                    )
                    micro_board = (
                        sanitize_micro_board(retry_raw.get("micro_board"), previous_hints, snap["blueprint"])
                        if r_action == "ask_question"
                        else None
                    )
                    show_clean = (
                        (bool(retry_raw.get("show_clean_diagram", False)) or region is not None)
                        and r_action == "ask_question"
                        and snap["clean_frame_bytes"] is not None
                    )
                    source = (
                        "fallback_llm_solver_retried"
                        if getattr(solver, "last_call_used_fallback", False)
                        else "gemini_solver_retried"
                    )
                    retried_ok = True
            except Exception as e:
                logger.info("desk anti-spoiler retry skipped/failed: %s", e)

        if not retried_ok:
            action = "ask_question"
            fb_q, used_cp = pick_best_fallback_hint(
                hint_level,
                previous_hints,
                snap["blueprint"],
                subject=str(snap.get("subject") or "数学"),
            )
            question = fb_q
            region = None
            draft_region = None
            micro_board = None
            show_clean = False
            reason_tag = "spoiler_guard_fallback"
            source = "fallback_guard_checkpoint" if used_cp else "fallback_guard"

    result = {
        "action": action,
        "question": question if action != "hold" else "",
        "region": region,
        "draft_region": draft_region,
        "micro_board": micro_board,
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
    logger.info(
        "desk hint sid=%s pid=%s action=%s reason=%s source=%s fresh=%s cache_hit=%s ms=%d",
        session_id, snap["problem_id"], committed.get("action"),
        result.get("reason_tag"), result.get("source"), fresh,
        vision_cache_hit, result.get("latency_ms", 0),
    )
    return jsonify(committed), (200 if fresh else 409)


@bp.post("/api/desk/sessions/<session_id>/verify-solution")
@student_only
def verify_desk_solution(session_id: str):
    """写完后秒核对解答（绝不消耗提示次数，错时只指第一个偏差点、严禁剧透答案）."""
    t_verify_start = time.perf_counter()
    payload = json_body()
    student_note = str(payload.get("student_note") or "").strip()[:300]
    inline_draft_b64 = payload.get("draft_image_b64")
    inline_draft_bytes: bytes | None = None
    if isinstance(inline_draft_b64, str) and inline_draft_b64.strip():
        raw_b64 = (
            inline_draft_b64.split(",", 1)[1]
            if ("," in inline_draft_b64 and inline_draft_b64.startswith("data:"))
            else inline_draft_b64
        )
        try:
            decoded = base64.b64decode(raw_b64, validate=False)
            if 0 < len(decoded) <= MAX_FRAME_BYTES:
                inline_draft_bytes = decoded
        except Exception:
            inline_draft_bytes = None

    s = desk_store.get_session_for_student(session_id, g.owner_id)
    if not s or s.ended:
        return jsonify({"error": "session_not_found"}), 404
    if s.paused:
        return jsonify({"error": "session_paused"}), 409
    if not s.problem:
        return jsonify({"error": "no_active_problem"}), 404

    p = s.problem
    problem_id = p.problem_id
    clean_bytes = desk_store.get_clean_frame_bytes(session_id, g.owner_id)
    latest_draft = desk_store.get_latest_draft_frame_bytes(session_id, g.owner_id)
    draft_frames: list[bytes] = []
    if latest_draft:
        draft_frames.append(latest_draft)
    if inline_draft_bytes:
        draft_frames.append(inline_draft_bytes)
    if not draft_frames:
        # 实时相机开启但尚未触发自动草稿抓拍时，自动兜底读取最新实时帧或高清预览帧，避免“还没看到草稿图”误拒
        _rev, live_raw, _live_on = desk_store.get_live_frame_with_revision(session_id, g.owner_id)
        fallback_frame = live_raw or desk_store.get_preview_frame_bytes(session_id, g.owner_id)
        if fallback_frame:
            draft_frames.append(fallback_frame)

    if not draft_frames and not p.last_draft_analysis and not student_note:
        return jsonify(
            {
                "verdict": "incomplete",
                "feedback": "还没看到你写完的草稿图，先拍一下草稿或展开实时画面再核对吧。",
                "first_issue_line": "",
                "draft_region": None,
                "ts": int(time.time() * 1000),
            }
        )

    vision = get_desk_vision()
    solver = get_desk_solver()
    if not solver.configured():
        return jsonify({"error": "solver_not_configured"}), 503

    # 若后台 T0 识题/预解正在进行中，最多短暂等待几秒以拿到完整蓝图与防泄题词表
    cur_extract = p.problem_extract or {}
    cur_blueprint = p.blueprint
    if p.blueprint_status in ("extracting", "solving") and T0_BLUEPRINT_WAIT_SEC > 0:
        wait_deadline = time.monotonic() + T0_BLUEPRINT_WAIT_SEC
        while time.monotonic() < wait_deadline:
            time.sleep(T0_BLUEPRINT_POLL_SEC)
            bp_status, latest_ext, latest_bp = desk_store.get_problem_presolve_state(
                session_id, g.owner_id, problem_id
            )
            if latest_ext:
                cur_extract = latest_ext
            if latest_bp:
                cur_blueprint = latest_bp
            if bp_status not in ("extracting", "solving"):
                break

    draft_analysis = (
        dict(p.last_draft_analysis)
        if (p.last_draft_analysis and p.cached_draft_revision == p.draft_revision and not inline_draft_bytes and latest_draft is not None)
        else None
    )
    if draft_analysis is None:
        if draft_frames:
            if not vision.configured():
                return jsonify({"error": "vision_not_configured"}), 503
            try:
                draft_analysis = vision.analyze_draft(
                    clean_image_bytes=clean_bytes,
                    draft_images=draft_frames,
                    problem_summary=cur_extract,
                )
            except LLMError as e:
                logger.warning("verify_solution vision failed: %s", e)
                return jsonify({"error": "vision_analyze_failed"}), 502
        else:
            draft_analysis = {
                "legible": True,
                "occluded": False,
                "confidence": 0.9,
                "written_steps": [student_note],
                "latest_step": student_note,
                "progress_state": "near_done",
            }

    if (
        not student_note
        and (
            draft_analysis.get("occluded")
            or not draft_analysis.get("legible", True)
            or float(draft_analysis.get("confidence", 1.0)) < 0.45
        )
    ):
        res = {
            "verdict": "unclear",
            "feedback": "最后几行字迹略糊或被手挡住了，移开手再核对一次吧。",
            "first_issue_line": "",
            "draft_region": None,
            "ts": int(time.time() * 1000),
        }
        desk_store.store_verification(session_id, g.owner_id, problem_id, res)
        return jsonify(res)

    try:
        raw_v = solver.verify_solution(
            problem_extract=cur_extract,
            blueprint=cur_blueprint,
            draft_analysis=draft_analysis,
            student_note=student_note,
        )
    except LLMError as e:
        logger.warning("verify_solution solver failed: %s", e)
        return jsonify({"error": "verify_failed"}), 502

    verdict = str(raw_v.get("verdict") or "incomplete").strip()
    if verdict not in ("correct", "minor_slip", "needs_rethink", "incomplete"):
        verdict = "incomplete"
    feedback = str(raw_v.get("feedback") or "").strip()[:120]
    first_issue_line = str(raw_v.get("first_issue_line") or "").strip()[:24]

    # 严格防泄题守卫：非 correct 时对整段 feedback 与 first_issue_line 全文校验，绝不泄露答案或构造
    if verdict != "correct":
        ok_fb, _ = deterministic_spoiler_check(
            feedback, [], cur_blueprint, action="ask_question", max_len=125
        )
        if not ok_fb or not feedback:
            feedback = (
                "方向不错，但推导或计算过程里有一处小偏差，先复核最后两行再核对一次吧。"
                if verdict == "minor_slip"
                else "核心思路或关键条件还没完全对齐，再对照原题检查第一步关系式吧。"
            )
        if first_issue_line:
            ok_line, _ = deterministic_spoiler_check(
                first_issue_line, [], cur_blueprint, action="ask_question", max_len=32
            )
            if not ok_line:
                first_issue_line = ""
    elif not feedback:
        feedback = "太棒了！关键推演与最终结果核对正确，可以放心收笔！"

    draft_region = None
    if verdict != "correct" and draft_frames:
        draft_region = _resolve_draft_region(
            draft_analysis,
            {"highlight_draft": bool(raw_v.get("highlight_draft", True))},
            "check_sign" if verdict == "minor_slip" else "",
            True,
        )

    out = {
        "verdict": verdict,
        "feedback": feedback,
        "first_issue_line": first_issue_line,
        "draft_region": draft_region,
        "ts": int(time.time() * 1000),
    }
    desk_store.store_verification(session_id, g.owner_id, problem_id, out)
    logger.info(
        "desk verify sid=%s pid=%s verdict=%s has_region=%s ms=%d",
        session_id, problem_id, verdict, draft_region is not None,
        int((time.perf_counter() - t_verify_start) * 1000),
    )
    return jsonify(out)


# ---------------------------------------------------------------------------
# 结束本题 / 显式转存错题本 / 两周实验与次日迁移日志
# ---------------------------------------------------------------------------

def _save_mistake_clean_image(raw: bytes | None) -> str | None:
    """仅当学生主动勾选「同时收入错题本」时，将干净原题图去 EXIF 压缩后落盘（绝不存草稿/人脸）."""
    if not raw:
        return None
    try:
        from io import BytesIO
        import uuid as _uuid
        from PIL import Image, ImageOps
        from constants import UPLOAD_DIR

        with Image.open(BytesIO(raw)) as probe:
            w, h = probe.size
            if w * h > 40_000_000 or w < 16 or h < 16:
                return None
            img = ImageOps.exif_transpose(probe)
            if img.mode not in ("RGB", "L"):
                img = img.convert("RGB")
            iw, ih = img.size
            long_edge = max(iw, ih)
            if long_edge > 1400:
                scale = 1400 / float(long_edge)
                img = img.resize((max(1, int(iw * scale)), max(1, int(ih * scale))), Image.Resampling.LANCZOS)
            out_dir = UPLOAD_DIR / "mistakes"
            out_dir.mkdir(parents=True, exist_ok=True)
            fname = f"desk_{_uuid.uuid4().hex}.jpg"
            dest = out_dir / fname
            img.save(dest, format="JPEG", quality=82, optimize=True)
            return f"mistakes/{fname}"
    except Exception as e:
        logger.warning("save mistake clean image skipped: %s", e)
        return None


@bp.post("/api/desk/sessions/<session_id>/finish-problem")
@student_only
def finish_desk_problem(session_id: str):
    """结束当前题并记录轻量日志; 仅当 save_to_mistakes=true 时才写入错题本 (沉淀卡壳类型、线索与原题图, 绝不塞入答案或草稿)."""
    payload = json_body()
    parked = bool(payload.get("parked", False))
    park_note = str(payload.get("park_note") or "").strip()[:240]
    save_to_mistakes = bool(payload.get("save_to_mistakes", False))
    explicit_reason = str(payload.get("stuck_reason") or "").strip()

    snap = desk_store.finish_problem_snapshot(
        session_id, g.owner_id, include_clean_frame=save_to_mistakes
    )
    if not snap:
        return jsonify({"error": "no_active_problem"}), 404

    stuck_reason = ""
    if explicit_reason in STUCK_REASON_LABELS:
        stuck_reason = explicit_reason
    elif parked or snap["hints_count"] > 0:
        stuck_reason = _infer_stuck_reason(
            explicit_reason,
            park_note,
            snap.get("topic_tag", ""),
            snap.get("hint_reason_tags") or [],
        )
    stuck_label = STUCK_REASON_LABELS.get(stuck_reason, "")

    today_str = dt.date.today().isoformat()
    source_mistake_id = snap.get("source_mistake_id")
    source_log_id = snap.get("source_log_id")
    plan_item_id = snap.get("plan_item_id")
    mark_mastered_if_solo = bool(payload.get("mark_mastered_if_solo", True))
    saved_mistake_id: int | None = None
    auto_transfer_status: str | None = None
    auto_mastered_mistake_id: int | None = None
    evening_plan_out: dict[str, Any] | None = None
    evening_pacing_out: dict[str, Any] | None = None
    raw_clean_bytes = snap.pop("clean_frame_bytes", None)
    saved_image_path: str | None = None
    reused_existing_mistake = False

    try:
        with db() as conn:
            # 重做题若原本已有关联错题，避免重复插入第二条同题错题
            if source_mistake_id:
                existing_m = conn.execute(
                    "SELECT id, image_path FROM mistakes WHERE id = ? AND owner_user_id = ?",
                    (source_mistake_id, g.owner_id),
                ).fetchone()
                if existing_m:
                    saved_mistake_id = int(existing_m["id"])
                    saved_image_path = existing_m["image_path"]
                    reused_existing_mistake = True

            if save_to_mistakes and not reused_existing_mistake:
                saved_image_path = _save_mistake_clean_image(raw_clean_bytes)
                q_text = (snap["problem_text"] or snap["problem_label"] or "")[:4000]
                clue_line = ""
                hints_list = snap.get("hints_given") or []
                if hints_list:
                    clue_line = f"\n[启发线索(非答案)] {hints_list[-1][:120]}"
                wrong_note = (park_note or "（留待次日独立重写第一步）") + clue_line
                reason_text = f"{stuck_label} · 待复盘" if stuck_label else ("卡壳待复盘" if parked else "需要巩固")
                prob_subject = str(snap.get("subject") or "数学")
                cur_m = conn.execute(
                    """INSERT INTO mistakes
                       (owner_user_id, subject, exam_name, question_text, wrong_answer,
                        correct_answer, reason, knowledge_point, solution_steps, image_path)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        g.owner_id,
                        prob_subject,
                        f"下一笔陪练 · {today_str}",
                        q_text,
                        wrong_note[:1000],
                        "",  # 不自动泄露答案, 次日独立做完后再核对
                        reason_text,
                        snap["topic_tag"] or f"初三{prob_subject}",
                        "",
                        saved_image_path,
                    ),
                )
                saved_mistake_id = cur_m.lastrowid

            # 撤脚手架重做独立/少提示完成时，自动回写原日志迁移打卡，无提示独立完成则同步标记原错题已掌握
            if not parked and (source_log_id or source_mistake_id):
                auto_transfer_status = "full_ok" if snap["hints_count"] == 0 else "step1_ok"
                if source_log_id:
                    conn.execute(
                        """UPDATE desk_problem_logs
                           SET transfer_status = ?
                           WHERE id = ? AND owner_user_id = ?""",
                        (auto_transfer_status, source_log_id, g.owner_id),
                    )
                elif source_mistake_id:
                    conn.execute(
                        """UPDATE desk_problem_logs
                           SET transfer_status = ?
                           WHERE saved_mistake_id = ? AND owner_user_id = ? AND transfer_status = 'pending'""",
                        (auto_transfer_status, source_mistake_id, g.owner_id),
                    )
                if snap["hints_count"] == 0 and source_mistake_id and mark_mastered_if_solo:
                    cur_u = conn.execute(
                        """UPDATE mistakes
                           SET mastered = 1, mastered_at = CURRENT_TIMESTAMP
                           WHERE id = ? AND owner_user_id = ?""",
                        (source_mistake_id, g.owner_id),
                    )
                    if cur_u.rowcount > 0:
                        auto_mastered_mistake_id = int(source_mistake_id)
                if source_mistake_id:
                    conn.execute(
                        """UPDATE curated_items
                           SET status = 'completed', completed_at = CURRENT_TIMESTAMP
                           WHERE owner_user_id = ?
                             AND date = ?
                             AND source_table = 'mistakes'
                             AND source_id = ?
                             AND status = 'pending'""",
                        (g.owner_id, today_str, source_mistake_id),
                    )

            new_log_transfer = (
                "full_ok"
                if (not parked and snap.get("redo_mode") and snap["hints_count"] == 0)
                else "pending"
            )
            prob_subject = str(snap.get("subject") or "数学")
            raw_topic_tag = str(snap.get("topic_tag") or "").strip()
            raw_problem_text = str(snap.get("problem_text") or "").strip()
            has_problem_signal = bool(raw_topic_tag or raw_problem_text or park_note.strip() or stuck_reason)
            kg_node = (
                resolve_knowledge_node(
                    topic_tag=raw_topic_tag,
                    problem_text=raw_problem_text or str(snap.get("problem_label") or ""),
                    stuck_reason=stuck_reason,
                    subject=prob_subject,
                )
                if has_problem_signal
                else None
            )
            cur_l = conn.execute(
                """INSERT INTO desk_problem_logs
                   (owner_user_id, study_date, experiment_mode, problem_label, subject, topic_tag,
                    duration_sec, hints_count, misread_count, parked, park_note,
                    stuck_reason, transfer_prompt, transfer_status, saved_mistake_id,
                    knowledge_node_id, prereq_node_ids)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    g.owner_id,
                    today_str,
                    snap["experiment_mode"],
                    snap["problem_label"],
                    prob_subject,
                    snap["topic_tag"],
                    snap["duration_sec"],
                    snap["hints_count"],
                    snap["misread_count"],
                    1 if parked else 0,
                    park_note,
                    stuck_reason,
                    snap["transfer_prompt"],
                    new_log_transfer,
                    saved_mistake_id,
                    kg_node.id if kg_node else "",
                    serialize_prereq_ids(kg_node) if kg_node else "[]",
                ),
            )
            log_id = cur_l.lastrowid

            # 仅在有有效题目信号时运行 FIRe 隐式间隔复习，避免未识题/秒退空题污染知识掌握度
            if kg_node is not None:
                fire_outcome = apply_fire_outcome(
                    conn,
                    g.owner_id,
                    kg_node.id,
                    independent_pass=(not parked and int(snap["hints_count"] or 0) == 0),
                )
            else:
                fire_outcome = {
                    "updated": False,
                    "node_id": "",
                    "credited_prereqs": [],
                    "compressed_review_count": 0,
                }

            if plan_item_id:
                desk_store.mark_sheet_item_status(
                    session_id, g.owner_id, plan_item_id, "parked" if parked else "done"
                )
            # 同步更新今晚作业编排中对应条目状态，并实时返回最新收笔时间预估
            plan_row = conn.execute(
                """SELECT target_finish_time, items_json
                   FROM desk_evening_plans
                   WHERE owner_user_id = ? AND study_date = ?""",
                (g.owner_id, today_str),
            ).fetchone()
            if plan_row:
                t_time = _sanitize_target_time(plan_row["target_finish_time"])
                try:
                    cur_items = _sanitize_evening_items(json.loads(plan_row["items_json"] or "[]"))
                except Exception:
                    cur_items = []
                updated_item = False
                if plan_item_id:
                    for it in cur_items:
                        if it["id"] == plan_item_id:
                            it["status"] = "parked" if parked else "done"
                            it["actual_sec"] = int(snap["duration_sec"] or 0)
                            updated_item = True
                            break
                if updated_item:
                    conn.execute(
                        """UPDATE desk_evening_plans
                           SET items_json = ?, updated_at = CURRENT_TIMESTAMP
                           WHERE owner_user_id = ? AND study_date = ?""",
                        (json.dumps(cur_items, ensure_ascii=False), g.owner_id, today_str),
                    )
                evening_plan_out = {
                    "study_date": today_str,
                    "target_finish_time": t_time,
                    "items": cur_items,
                }
                evening_pacing_out = _compute_evening_pacing(t_time, cur_items)
    except Exception:
        if saved_image_path and not reused_existing_mistake:
            try:
                from constants import UPLOAD_DIR
                (UPLOAD_DIR / saved_image_path).unlink(missing_ok=True)
            except OSError:
                pass
        raise
    finally:
        del raw_clean_bytes

    return jsonify(
        {
            "ok": True,
            "log_id": log_id,
            "saved_mistake_id": saved_mistake_id,
            "auto_transfer_status": auto_transfer_status,
            "auto_mastered_mistake_id": auto_mastered_mistake_id,
            "evening_plan": evening_plan_out,
            "evening_pacing": evening_pacing_out,
            "knowledge_node": (
                {
                    "id": kg_node.id,
                    "name": kg_node.name,
                    "grade": kg_node.grade,
                    "category": kg_node.category,
                    "prereqs": get_prereq_summary(kg_node.id),
                }
                if kg_node is not None
                else None
            ),
            "fire_outcome": fire_outcome,
            "clean_image_url": (
                f"/api/mistakes/{saved_mistake_id}/image"
                if (saved_mistake_id and saved_image_path)
                else None
            ),
            "summary": {
                "problem_label": snap["problem_label"],
                "subject": str(snap.get("subject") or "数学"),
                "topic_tag": snap["topic_tag"],
                "duration_sec": snap["duration_sec"],
                "hints_count": snap["hints_count"],
                "misread_count": snap["misread_count"],
                "parked": parked,
                "park_note": park_note,
                "stuck_reason": stuck_reason,
                "stuck_reason_label": stuck_label,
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
            """SELECT l.*, m.image_path AS _mistake_image_path
               FROM desk_problem_logs l
               LEFT JOIN mistakes m
                 ON m.id = l.saved_mistake_id AND m.owner_user_id = l.owner_user_id
               WHERE l.owner_user_id = ? AND l.study_date >= ?
               ORDER BY l.id DESC LIMIT 100""",
            (g.owner_id, cutoff),
        ).fetchall()
    items = rows_to_dicts(rows)
    for it in items:
        r = str(it.get("stuck_reason") or "")
        it["stuck_reason_label"] = STUCK_REASON_LABELS.get(r, "")
        img_p = it.pop("_mistake_image_path", None)
        mid = it.get("saved_mistake_id")
        it["clean_image_url"] = f"/api/mistakes/{mid}/image" if (mid and img_p) else None
    return jsonify(items)


@bp.get("/api/desk/stats")
@student_only
def desk_experiment_stats():
    """按 A_timer / B_vision 分组汇总近 N 天家庭对照实验指标 + 高频卡壳类型分布."""
    days = max(1, min(60, _safe_int(request.args.get("days"), 14)))
    cutoff = (dt.date.today() - dt.timedelta(days=days - 1)).isoformat()
    with db() as conn:
        rows = conn.execute(
            """SELECT experiment_mode, duration_sec, hints_count, misread_count,
                      parked, transfer_status, stuck_reason, topic_tag,
                      problem_label, knowledge_node_id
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
    reason_counts: dict[str, int] = {}
    topic_counts: dict[str, int] = {}
    for r in all_rows:
        sr = str(r["stuck_reason"] or "").strip()
        if sr in STUCK_REASON_LABELS:
            reason_counts[sr] = reason_counts.get(sr, 0) + 1
        tt = str(r["topic_tag"] or "").strip()
        if tt and (int(r["parked"] or 0) == 1 or int(r["hints_count"] or 0) > 0):
            topic_counts[tt] = topic_counts.get(tt, 0) + 1

    stuck_breakdown = [
        {"reason": k, "label": STUCK_REASON_LABELS[k], "count": v}
        for k, v in sorted(reason_counts.items(), key=lambda kv: kv[1], reverse=True)
    ]
    top_topics = [k for k, _ in sorted(topic_counts.items(), key=lambda kv: kv[1], reverse=True)[:4]]
    top_reason = stuck_breakdown[0]["reason"] if stuck_breakdown else ""
    top_label = stuck_breakdown[0]["label"] if stuck_breakdown else ""

    top_prereq_gaps = trace_prerequisite_gaps(rows_to_dicts(all_rows), limit=3)

    return jsonify(
        {
            "days": days,
            "overall": _agg(all_rows),
            "A_timer": _agg([r for r in all_rows if r["experiment_mode"] == "A_timer"]),
            "B_vision": _agg([r for r in all_rows if r["experiment_mode"] == "B_vision"]),
            "stuck_breakdown": stuck_breakdown,
            "top_prereq_gaps": top_prereq_gaps,
            "weekend_focus": {
                "top_reason": top_reason,
                "top_label": top_label,
                "recent_topics": top_topics,
            },
        }
    )


@bp.post("/api/desk/weekend-drill")
@student_only
def generate_weekend_drill():
    """周末同类微练闭环: 按近两周最高频卡壳类型出 2-3 道「只写第一步」突破题（支持数学 / 科学筛选）."""
    payload = json_body()
    days = max(1, min(60, _safe_int(payload.get("days"), 14)))
    count = max(1, min(3, _safe_int(payload.get("count"), 3)))
    focus_reason = str(payload.get("focus_reason") or "").strip()
    req_subject = str(payload.get("subject") or "all").strip()
    eff_subject = req_subject if req_subject in ("数学", "科学") else "all"
    cutoff = (dt.date.today() - dt.timedelta(days=days - 1)).isoformat()

    with db() as conn:
        if eff_subject != "all":
            rows = conn.execute(
                """SELECT problem_label, subject, topic_tag, parked, hints_count, park_note,
                          stuck_reason, transfer_status, knowledge_node_id
                   FROM desk_problem_logs
                   WHERE owner_user_id = ? AND study_date >= ? AND subject = ?
                   ORDER BY id DESC LIMIT 40""",
                (g.owner_id, cutoff, eff_subject),
            ).fetchall()
        else:
            rows = conn.execute(
                """SELECT problem_label, subject, topic_tag, parked, hints_count, park_note,
                          stuck_reason, transfer_status, knowledge_node_id
                   FROM desk_problem_logs
                   WHERE owner_user_id = ? AND study_date >= ?
                   ORDER BY id DESC LIMIT 40""",
                (g.owner_id, cutoff),
            ).fetchall()

    items = rows_to_dicts(rows)
    weak = [
        it for it in items
        if int(it.get("parked") or 0) == 1
        or int(it.get("hints_count") or 0) > 0
        or it.get("transfer_status") in ("pending", "skipped")
    ] or items

    if focus_reason not in STUCK_REASON_LABELS:
        counts: dict[str, int] = {}
        for it in weak:
            sr = str(it.get("stuck_reason") or "").strip()
            if sr in STUCK_REASON_LABELS:
                counts[sr] = counts.get(sr, 0) + 1
        if counts:
            focus_reason = max(counts.items(), key=lambda kv: kv[1])[0]
        else:
            focus_reason = "aux_line"

    focus_label = STUCK_REASON_LABELS[focus_reason]
    filtered = [it for it in weak if str(it.get("stuck_reason") or "") == focus_reason] or weak
    for it in filtered:
        it["stuck_reason_label"] = STUCK_REASON_LABELS.get(str(it.get("stuck_reason") or ""), focus_label)

    solver = get_desk_solver()
    drills = solver.generate_weekend_drill(
        filtered, focus_reason_label=focus_label, count=count, subject=eff_subject
    )

    # 优先挑选学生已存原题图的真实高频卡壳母题（严格不返回答案或解析，仅供 90 秒第一步破题直觉训练）
    photo_cutoff = (dt.date.today() - dt.timedelta(days=max(days, 30) - 1)).isoformat()
    with db() as conn:
        if eff_subject != "all":
            photo_rows = conn.execute(
                """SELECT m.id AS mistake_id, m.subject, m.question_text, m.knowledge_point, m.mastered,
                          m.image_path,
                          (SELECT l.id FROM desk_problem_logs l
                           WHERE l.saved_mistake_id = m.id AND l.owner_user_id = m.owner_user_id
                           ORDER BY l.id DESC LIMIT 1) AS log_id,
                          (SELECT l.problem_label FROM desk_problem_logs l
                           WHERE l.saved_mistake_id = m.id AND l.owner_user_id = m.owner_user_id
                           ORDER BY l.id DESC LIMIT 1) AS problem_label,
                          (SELECT l.stuck_reason FROM desk_problem_logs l
                           WHERE l.saved_mistake_id = m.id AND l.owner_user_id = m.owner_user_id
                           ORDER BY l.id DESC LIMIT 1) AS stuck_reason,
                          (SELECT l.transfer_prompt FROM desk_problem_logs l
                           WHERE l.saved_mistake_id = m.id AND l.owner_user_id = m.owner_user_id
                           ORDER BY l.id DESC LIMIT 1) AS transfer_prompt
                   FROM mistakes m
                   WHERE m.owner_user_id = ?
                     AND m.subject = ?
                     AND m.image_path IS NOT NULL
                     AND m.image_path != ''
                     AND m.created_at >= ?
                   ORDER BY m.mastered ASC, m.id DESC
                   LIMIT 12""",
                (g.owner_id, eff_subject, photo_cutoff),
            ).fetchall()
        else:
            photo_rows = conn.execute(
                """SELECT m.id AS mistake_id, m.subject, m.question_text, m.knowledge_point, m.mastered,
                          m.image_path,
                          (SELECT l.id FROM desk_problem_logs l
                           WHERE l.saved_mistake_id = m.id AND l.owner_user_id = m.owner_user_id
                           ORDER BY l.id DESC LIMIT 1) AS log_id,
                          (SELECT l.problem_label FROM desk_problem_logs l
                           WHERE l.saved_mistake_id = m.id AND l.owner_user_id = m.owner_user_id
                           ORDER BY l.id DESC LIMIT 1) AS problem_label,
                          (SELECT l.stuck_reason FROM desk_problem_logs l
                           WHERE l.saved_mistake_id = m.id AND l.owner_user_id = m.owner_user_id
                           ORDER BY l.id DESC LIMIT 1) AS stuck_reason,
                          (SELECT l.transfer_prompt FROM desk_problem_logs l
                           WHERE l.saved_mistake_id = m.id AND l.owner_user_id = m.owner_user_id
                           ORDER BY l.id DESC LIMIT 1) AS transfer_prompt
                   FROM mistakes m
                   WHERE m.owner_user_id = ?
                     AND m.image_path IS NOT NULL
                     AND m.image_path != ''
                     AND m.created_at >= ?
                   ORDER BY m.mastered ASC, m.id DESC
                   LIMIT 12""",
                (g.owner_id, photo_cutoff),
            ).fetchall()

    photo_candidates = rows_to_dicts(photo_rows)
    photo_candidates.sort(
        key=lambda r: (
            0 if str(r.get("stuck_reason") or "") == focus_reason else 1,
            int(r.get("mastered") or 0),
            -int(r.get("mistake_id") or 0),
        )
    )
    real_photo_cards: list[dict[str, Any]] = []
    for r in photo_candidates[:count]:
        mid = int(r["mistake_id"])
        sr = str(r.get("stuck_reason") or "").strip()
        sr_label = STUCK_REASON_LABELS.get(sr, focus_label)
        card_sub = "科学" if str(r.get("subject") or "").strip() == "科学" else "数学"
        topic = str(r.get("knowledge_point") or f"初三{card_sub}").strip()[:24]
        title = str(r.get("problem_label") or f"原图母题 · {topic}").strip()[:32]
        clue = str(r.get("transfer_prompt") or "").strip()
        if not clue:
            clue = f"先在图上圈出 2 个未用条件，聚焦「{sr_label}」写出第一步关键关系式（无需算完）。"
        real_photo_cards.append(
            {
                "mistake_id": mid,
                "log_id": int(r["log_id"]) if r.get("log_id") else None,
                "subject": card_sub,
                "title": title,
                "topic_tag": topic,
                "stuck_reason_label": sr_label,
                "question_text": str(r.get("question_text") or "")[:360],
                "image_url": f"/api/mistakes/{mid}/image",
                "first_step_goal": (
                    "限 90 秒：在图上标出受力/电路/关键量并列出第一步核心公式，无需算完。"
                    if card_sub == "科学"
                    else "限 90 秒：用笔直接在图上圈出漏看条件或试画第 1 条草线，无需算完。"
                ),
                "self_check_clue": clue[:140],
            }
        )

    top_prereq_gaps = trace_prerequisite_gaps(weak, limit=3)

    return jsonify(
        {
            "subject": eff_subject,
            "focus_reason": focus_reason,
            "focus_label": focus_label,
            "source_count": len(filtered),
            "top_prereq_gaps": top_prereq_gaps,
            "real_photo_cards": real_photo_cards,
            "drills": drills,
        }
    )


@bp.get("/api/desk/yesterday-review")
@student_only
def desk_yesterday_review():
    """次日 2 分钟微复盘（叠加 FIRe 隐式复习压缩 + 前驱漏洞溯源，每日展示严格 ≤3 题，绝不返回答案）."""
    limit = max(1, min(3, _safe_int(request.args.get("limit"), 2)))
    days = max(1, min(7, _safe_int(request.args.get("days"), 3)))
    today = dt.date.today()
    today_str = today.isoformat()
    cutoff = (today - dt.timedelta(days=days)).isoformat()
    gap_cutoff = (today - dt.timedelta(days=13)).isoformat()
    with db() as conn:
        total_row = conn.execute(
            """SELECT COUNT(*) AS cnt FROM desk_problem_logs
               WHERE owner_user_id = ?
                 AND study_date >= ?
                 AND study_date < ?
                 AND transfer_status = 'pending'
                 AND (parked = 1 OR hints_count > 0)
                 AND (fire_snoozed_until IS NULL OR fire_snoozed_until <= ?)""",
            (g.owner_id, cutoff, today_str, today_str),
        ).fetchone()
        compressed_row = conn.execute(
            """SELECT COUNT(*) AS cnt FROM desk_problem_logs
               WHERE owner_user_id = ?
                 AND study_date >= ?
                 AND study_date < ?
                 AND transfer_status = 'pending'
                 AND (parked = 1 OR hints_count > 0)
                 AND fire_snoozed_until IS NOT NULL
                 AND fire_snoozed_until > ?""",
            (g.owner_id, cutoff, today_str, today_str),
        ).fetchone()
        rows = conn.execute(
            """SELECT l.id, l.study_date, l.problem_label, l.subject, l.topic_tag, l.duration_sec,
                      l.hints_count, l.parked, l.park_note, l.stuck_reason, l.transfer_prompt,
                      l.transfer_status, l.saved_mistake_id, l.knowledge_node_id,
                      m.image_path AS _mistake_image_path
               FROM desk_problem_logs l
               LEFT JOIN mistakes m
                 ON m.id = l.saved_mistake_id AND m.owner_user_id = l.owner_user_id
               WHERE l.owner_user_id = ?
                 AND l.study_date >= ?
                 AND l.study_date < ?
                 AND l.transfer_status = 'pending'
                 AND (l.parked = 1 OR l.hints_count > 0)
                 AND (l.fire_snoozed_until IS NULL OR l.fire_snoozed_until <= ?)
               ORDER BY l.study_date DESC, l.parked DESC, l.id DESC
               LIMIT ?""",
            (g.owner_id, cutoff, today_str, today_str, limit),
        ).fetchall()
        gap_rows = conn.execute(
            """SELECT problem_label, topic_tag, parked, hints_count, stuck_reason, knowledge_node_id
               FROM desk_problem_logs
               WHERE owner_user_id = ? AND study_date >= ?
               ORDER BY id DESC LIMIT 40""",
            (g.owner_id, gap_cutoff),
        ).fetchall()
        errbook_rows = conn.execute(
            """SELECT id, subject, knowledge_point, question_text, reason, image_path, created_at
               FROM mistakes
               WHERE owner_user_id = ?
                 AND mastered = 0
                 AND subject IN ('数学', '科学')
               ORDER BY id DESC LIMIT 6""",
            (g.owner_id,),
        ).fetchall()
    items = rows_to_dicts(rows)
    seen_mids = {int(it["saved_mistake_id"]) for it in items if it.get("saved_mistake_id")}
    errorbook_suggestions: list[dict[str, Any]] = []
    for mr in errbook_rows:
        mid = int(mr["id"])
        if mid in seen_mids:
            continue
        kp = str(mr["knowledge_point"] or "").strip()
        qtxt = str(mr["question_text"] or "").strip()
        title = kp[:28] if kp else (qtxt[:28] if qtxt else f"{mr['subject']}错题 #{mid}")
        errorbook_suggestions.append(
            {
                "mistake_id": mid,
                "subject": str(mr["subject"] or "数学"),
                "title": title,
                "reason": str(mr["reason"] or ""),
                "clean_image_url": f"/api/mistakes/{mid}/image" if mr["image_path"] else None,
            }
        )
        if len(errorbook_suggestions) >= 3:
            break
    for it in items:
        r = str(it.get("stuck_reason") or "")
        it["stuck_reason_label"] = STUCK_REASON_LABELS.get(r, "")
        img_p = it.pop("_mistake_image_path", None)
        mid = it.get("saved_mistake_id")
        it["clean_image_url"] = f"/api/mistakes/{mid}/image" if (mid and img_p) else None
        nid = str(it.get("knowledge_node_id") or "").strip()
        it["prereq_nodes"] = get_prereq_summary(nid) if nid else []
        if not (it.get("transfer_prompt") or "").strip():
            it["transfer_prompt"] = "盖住旧稿，试着独立写出这道题的第一步关系式或辅助线。"
    return jsonify(
        {
            "items": items,
            "total_pending": int(total_row["cnt"]) if total_row else len(items),
            "fire_compressed_count": int(compressed_row["cnt"]) if compressed_row else 0,
            "top_prereq_gaps": trace_prerequisite_gaps(rows_to_dicts(gap_rows), limit=2),
            "errorbook_suggestions": errorbook_suggestions,
        }
    )


@bp.patch("/api/desk/logs/<int:log_id>/transfer")
@student_only
def update_transfer_check(log_id: int):
    """次日迁移检验打卡: 盖住旧稿, 记录独立写出第一步 (step1_ok) 或完整做对 (full_ok)."""
    payload = json_body()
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


# ---------------------------------------------------------------------------
# 晚间作业防熬夜编排 (Evening Homework Pacing & Bedtime Gatekeeper)
# ---------------------------------------------------------------------------

def _sanitize_target_time(raw: Any) -> str:
    s = str(raw or "22:30").strip()
    parts = s.split(":")
    if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
        hh, mm = int(parts[0]), int(parts[1])
        if 19 <= hh <= 23 and 0 <= mm <= 59:
            return f"{hh:02d}:{mm:02d}"
    return "22:30"


def _sanitize_evening_items(raw_items: Any) -> list[dict[str, Any]]:
    import uuid as _uuid

    if not isinstance(raw_items, list):
        return []
    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for raw in raw_items[:15]:
        if not isinstance(raw, dict):
            continue
        title = str(raw.get("title") or "").strip()[:48]
        if not title:
            continue
        kind = str(raw.get("kind") or "base").strip()
        if kind not in ("base", "hard", "redo"):
            kind = "base"
        default_est = 12 if kind == "hard" else (8 if kind == "redo" else 20)
        est_min = max(3, min(90, _safe_int(raw.get("est_min"), default_est)))
        status = str(raw.get("status") or "pending").strip()
        if status not in ("pending", "done", "parked"):
            status = "pending"
        raw_id = str(raw.get("id") or "").strip()[:32]
        item_id = raw_id if (raw_id and raw_id not in seen_ids) else f"it_{_uuid.uuid4().hex[:8]}"
        seen_ids.add(item_id)
        actual_sec = raw.get("actual_sec")
        actual_val = max(0, int(actual_sec)) if isinstance(actual_sec, (int, float)) else None
        src_mid = _safe_int(raw.get("source_mistake_id"), 0) or None
        sheet_bbox = _sanitize_bbox(raw.get("sheet_bbox"))
        topic_tag = str(raw.get("topic_tag") or "").strip()[:24]
        raw_sub = str(raw.get("subject") or "").strip()
        item_out: dict[str, Any] = {
            "id": item_id,
            "title": title,
            "kind": kind,
            "est_min": est_min,
            "status": status,
            "actual_sec": actual_val,
            "source_mistake_id": src_mid,
        }
        if raw_sub in ("数学", "科学"):
            item_out["subject"] = raw_sub
        if sheet_bbox:
            item_out["sheet_bbox"] = sheet_bbox
        if topic_tag:
            item_out["topic_tag"] = topic_tag
        out.append(item_out)
    return out


def _sort_evening_items_easy_first(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """先易后难温柔排序：待做项按 基础 → 微复盘 → 难题 排布，已完成/已留记号项靠后."""
    kind_rank = {"base": 0, "redo": 1, "hard": 2}
    pending = [it for it in items if it.get("status") == "pending"]
    finished = [it for it in items if it.get("status") != "pending"]
    pending.sort(key=lambda it: kind_rank.get(str(it.get("kind") or "base"), 0))
    return pending + finished


def _compute_evening_pacing(
    target_finish_time: str,
    items: list[dict[str, Any]],
    now_dt: dt.datetime | None = None,
) -> dict[str, Any]:
    now = now_dt or dt.datetime.now()
    safe_target = _sanitize_target_time(target_finish_time)
    hh, mm = [int(x) for x in safe_target.split(":")]
    target_dt = now.replace(hour=hh, minute=mm, second=0, microsecond=0)
    # 凌晨 00:00~04:59 视为已过前一晚的目标睡觉时间
    if now.hour < 5:
        target_dt = target_dt - dt.timedelta(days=1)

    total_count = len(items)
    done_count = sum(1 for it in items if it.get("status") == "done")
    parked_count = sum(1 for it in items if it.get("status") == "parked")
    pending = [it for it in items if it.get("status") == "pending"]
    remaining_count = len(pending)
    remaining_est_min = sum(int(it.get("est_min") or 0) for it in pending)
    remaining_hard_count = sum(1 for it in pending if it.get("kind") == "hard")
    remaining_base_count = sum(1 for it in pending if it.get("kind") == "base")

    # 检查是否存在待做难题排在待做基础题之前
    seen_pending_hard = False
    needs_easy_first_sort = False
    for it in pending:
        if it.get("kind") == "hard":
            seen_pending_hard = True
        elif it.get("kind") == "base" and seen_pending_hard:
            needs_easy_first_sort = True
            break

    projected_dt = now + dt.timedelta(minutes=remaining_est_min)
    proj_str = projected_dt.strftime("%H:%M")
    buffer_min = int(round((target_dt - projected_dt).total_seconds() / 60.0))

    if buffer_min >= 15:
        rec_hard_budget = 12
    elif buffer_min >= 0:
        rec_hard_budget = 10
    elif buffer_min >= -20:
        rec_hard_budget = 9
    else:
        rec_hard_budget = 8

    if total_count == 0:
        tone = "empty"
        message = f"15 秒列好今晚题单，帮你稳稳守住 {safe_target} 收笔。"
    elif remaining_count == 0:
        tone = "done"
        message = "今晚作业清单全部收笔啦，早点洗漱休息 🌙"
    elif buffer_min >= 10:
        tone = "ahead"
        message = f"按当前节奏，今晚大概 {proj_str} 就能收笔，比目标早 {buffer_min} 分钟 🌙"
    elif buffer_min >= 0:
        tone = "on_track"
        message = f"节奏刚刚好！按当前进度，今晚预计 {proj_str} 稳稳收笔 🌙"
    else:
        tone = "tight"
        if remaining_base_count > 0:
            message = (
                f"时间略紧（预计 {proj_str}）：建议先扫完 {remaining_base_count} 项基础，"
                f"难题每道给 {rec_hard_budget} 分钟止损，卡壳留记号明晚 2 分钟复盘。"
            )
        else:
            message = (
                f"时间略紧（预计 {proj_str}）：难题每道给 {rec_hard_budget} 分钟止损，"
                f"卡壳就留记号，优先守住 {safe_target} 睡觉。"
            )

    return {
        "total_count": total_count,
        "done_count": done_count,
        "parked_count": parked_count,
        "remaining_count": remaining_count,
        "remaining_est_min": remaining_est_min,
        "remaining_hard_count": remaining_hard_count,
        "remaining_base_count": remaining_base_count,
        "target_finish_time": safe_target,
        "projected_finish_time": proj_str,
        "buffer_min": buffer_min,
        "recommended_hard_budget_min": rec_hard_budget,
        "needs_easy_first_sort": needs_easy_first_sort,
        "tone": tone,
        "message": message,
    }


@bp.get("/api/desk/evening-plan")
@student_only
def get_desk_evening_plan():
    """读取今晚作业防熬夜编排与实时温柔收笔预估."""
    today_str = dt.date.today().isoformat()
    with db() as conn:
        row = conn.execute(
            """SELECT target_finish_time, items_json
               FROM desk_evening_plans
               WHERE owner_user_id = ? AND study_date = ?""",
            (g.owner_id, today_str),
        ).fetchone()
    if not row:
        return jsonify(
            {
                "study_date": today_str,
                "plan": None,
                "pacing": _compute_evening_pacing("22:30", []),
            }
        )
    target_time = _sanitize_target_time(row["target_finish_time"])
    try:
        items = _sanitize_evening_items(json.loads(row["items_json"] or "[]"))
    except Exception:
        items = []
    return jsonify(
        {
            "study_date": today_str,
            "plan": {
                "study_date": today_str,
                "target_finish_time": target_time,
                "items": items,
            },
            "pacing": _compute_evening_pacing(target_time, items),
        }
    )


@bp.put("/api/desk/evening-plan")
@student_only
def upsert_desk_evening_plan():
    """创建或更新今晚作业防熬夜编排（支持一键按先易后难排好）."""
    payload = json_body()
    today_str = dt.date.today().isoformat()
    target_time = _sanitize_target_time(payload.get("target_finish_time"))
    items = _sanitize_evening_items(payload.get("items"))
    if bool(payload.get("sort_easy_first", False)):
        items = _sort_evening_items_easy_first(items)

    with db() as conn:
        conn.execute(
            """INSERT INTO desk_evening_plans
               (owner_user_id, study_date, target_finish_time, items_json, updated_at)
               VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
               ON CONFLICT(owner_user_id, study_date) DO UPDATE SET
                   target_finish_time = excluded.target_finish_time,
                   items_json = excluded.items_json,
                   updated_at = CURRENT_TIMESTAMP""",
            (g.owner_id, today_str, target_time, json.dumps(items, ensure_ascii=False)),
        )

    return jsonify(
        {
            "study_date": today_str,
            "plan": {
                "study_date": today_str,
                "target_finish_time": target_time,
                "items": items,
            },
            "pacing": _compute_evening_pacing(target_time, items),
        }
    )


@bp.post("/api/desk/evening-plan/parse-photo")
@student_only
def parse_desk_evening_plan_photo():
    """拍一眼作业清单/黑板照片，纯内存拆出今晚作业条目（绝不落盘、绝不解题）."""
    vision = get_desk_vision()
    if not vision.configured():
        return jsonify({"error": "vision_not_configured"}), 503
    raw = _read_uploaded_image_bytes()
    if not raw:
        return jsonify({"error": "invalid_image"}), 400
    try:
        parsed = vision.parse_homework_list(raw)
    except LLMError as e:
        logger.warning("parse_homework_list failed: %s", e)
        return jsonify({"error": "parse_failed"}), 502
    items = _sanitize_evening_items(parsed)
    return jsonify({"items": items})


# ---------------------------------------------------------------------------
# 家长端「零监控 3 句话温和周报」(绝不暴露草稿、原题或逐分钟轨迹; 孩子与家长所见一致)
# ---------------------------------------------------------------------------

_CST_TZ = dt.timezone(dt.timedelta(hours=8))


def _parse_created_at_evening_minutes(created_at: Any) -> int | None:
    """将 SQLite UTC CURRENT_TIMESTAMP 转为北京时间的晚间分钟数（00:00~04:59 计为 24:00+ 便于跨午夜平均）."""
    raw = str(created_at or "").strip()
    if not raw:
        return None
    try:
        iso = raw.replace(" ", "T")
        if iso.endswith("Z"):
            iso = iso[:-1] + "+00:00"
        parsed = dt.datetime.fromisoformat(iso)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        local_dt = parsed.astimezone(_CST_TZ)
        mins = local_dt.hour * 60 + local_dt.minute
        if local_dt.hour < 5:
            mins += 24 * 60
        return mins
    except ValueError:
        return None


def _format_evening_minutes(avg_min: int) -> str:
    wrapped = avg_min % (24 * 60)
    return f"{wrapped // 60:02d}:{wrapped % 60:02d}"


def _avg_nightly_finish_minutes(rows: list[dict[str, Any]]) -> int | None:
    by_day: dict[str, int] = {}
    for r in rows:
        d = str(r.get("study_date") or "").strip()
        m = _parse_created_at_evening_minutes(r.get("created_at"))
        if not d or m is None:
            continue
        # 仅统计 17:00~次日 04:59 的晚间收笔时间，避免周末上午练习拉偏夜间作息统计
        if m < 17 * 60:
            continue
        prev = by_day.get(d)
        if prev is None or m > prev:
            by_day[d] = m
    if not by_day:
        return None
    return round(sum(by_day.values()) / len(by_day))


def _build_parent_weekly_summary(
    this_week_rows: list[dict[str, Any]],
    prev_week_rows: list[dict[str, Any]],
) -> dict[str, Any]:
    active_days = len({str(r.get("study_date") or "") for r in this_week_rows if r.get("study_date")})
    total_problems = len(this_week_rows)

    cur_finish_min = _avg_nightly_finish_minutes(this_week_rows)
    prev_finish_min = _avg_nightly_finish_minutes(prev_week_rows)
    avg_finish_time = _format_evening_minutes(cur_finish_min) if cur_finish_min is not None else None
    finish_delta_min: int | None = None
    if cur_finish_min is not None and prev_finish_min is not None:
        # 正数表示比上周提前收笔
        finish_delta_min = prev_finish_min - cur_finish_min

    checked = [
        r for r in this_week_rows
        if r.get("transfer_status") in ("step1_ok", "full_ok", "skipped")
    ]
    passed = [r for r in checked if r.get("transfer_status") in ("step1_ok", "full_ok")]
    transfer_pass_rate = round(len(passed) / len(checked), 2) if checked else None

    smart_stop_count = sum(1 for r in this_week_rows if int(r.get("parked") or 0) == 1)
    solo_count = sum(
        1 for r in this_week_rows
        if int(r.get("parked") or 0) == 0 and int(r.get("hints_count") or 0) == 0
    )

    reason_counts: dict[str, int] = {}
    for r in this_week_rows:
        sr = str(r.get("stuck_reason") or "").strip()
        if sr in STUCK_REASON_LABELS:
            reason_counts[sr] = reason_counts.get(sr, 0) + 1
    top_reason_label = (
        STUCK_REASON_LABELS[max(reason_counts.items(), key=lambda kv: kv[1])[0]]
        if reason_counts
        else ""
    )

    subjects_seen = {
        str(r.get("subject") or "数学").strip()
        for r in this_week_rows
        if str(r.get("subject") or "").strip() in ("数学", "科学")
    }
    subj_phrase = (
        "数学与科学"
        if len(subjects_seen) >= 2
        else (next(iter(subjects_seen)) if subjects_seen else "数学/科学")
    )

    # 按日期聚合最近 3 晚轻复盘节奏（严格零监控：不含题号/原题/草稿）
    nights_map: dict[str, list[dict[str, Any]]] = {}
    for r in this_week_rows:
        d = str(r.get("study_date") or "").strip()
        if d:
            nights_map.setdefault(d, []).append(r)
    recent_nights: list[dict[str, Any]] = []
    for d in sorted(nights_map.keys(), reverse=True)[:3]:
        day_rows = nights_map[d]
        latest_min: int | None = None
        for r in day_rows:
            m = _parse_created_at_evening_minutes(r.get("created_at"))
            if m is not None and m >= 17 * 60:
                if latest_min is None or m > latest_min:
                    latest_min = m
        finish_time = _format_evening_minutes(latest_min) if latest_min is not None else None
        max_dur_sec = max((int(r.get("duration_sec") or 0) for r in day_rows), default=0)
        longest_min = max(1, round(max_dur_sec / 60)) if max_dur_sec > 0 else 0
        night_stops = sum(1 for r in day_rows if int(r.get("parked") or 0) == 1)
        sleep_guard_hit = bool(latest_min is not None and latest_min >= 22 * 60)
        recent_nights.append(
            {
                "study_date": d,
                "problems_count": len(day_rows),
                "finish_time": finish_time,
                "longest_min": longest_min,
                "smart_stop_count": night_stops,
                "sleep_guard_hit": sleep_guard_hit,
            }
        )

    # 聚合跨年级前置根基漏洞（仅返回知识点与补强建议，不暴露具体题目内容）
    raw_gaps = trace_prerequisite_gaps(this_week_rows, limit=2)
    top_prereq_gaps = [
        {
            "node_id": g_item["node_id"],
            "name": g_item["name"],
            "grade": g_item["grade"],
            "category": g_item["category"],
            "affected_topics": list(g_item.get("affected_topics") or []),
            "remediation_tip": g_item["remediation_tip"],
        }
        for g_item in raw_gaps
    ]

    # 严格生成 3 句温和、具体、零监控感的周度总结
    if total_problems == 0:
        s1 = "这周还没有在「下一笔」开启晚间数理伴学，说明常规作业她自己就能顺畅搞定。"
        s2 = "遇到数学压轴或科学力电化学综合卡壳时再打开灯杆陪练即可，平时不需要刻意打卡。"
        s3 = "今晚聊学习之外的话题时，可以顺口说一句：“最近写作业节奏由你自己掌控就好，需要帮忙随时叫我。”"
    else:
        if avg_finish_time and finish_delta_min is not None:
            if finish_delta_min >= 5:
                s1 = (
                    f"本周伴学共 {active_days} 天，平均在 {avg_finish_time} 收笔，"
                    f"比上周提前了 {finish_delta_min} 分钟 🌙"
                )
            elif finish_delta_min <= -10:
                s1 = (
                    f"本周伴学共 {active_days} 天，平均在 {avg_finish_time} 收笔，"
                    f"比上周略晚约 {abs(finish_delta_min)} 分钟，周末可以一起放松早睡。"
                )
            else:
                s1 = f"本周伴学共 {active_days} 天，晚间收笔时间稳定在 {avg_finish_time} 左右 🌙"
        elif avg_finish_time:
            s1 = f"本周伴学共 {active_days} 天，晚间平均在 {avg_finish_time} 稳稳收笔 🌙"
        else:
            s1 = f"本周共在 {active_days} 天里使用「下一笔」专注攻克了 {total_problems} 道{subj_phrase}难题。"

        if transfer_pass_rate is not None:
            pct = int(round(transfer_pass_rate * 100))
            if smart_stop_count > 0:
                s2 = (
                    f"次日独立写出第一步的迁移通过率达到 {pct}%，"
                    f"并且有 {smart_stop_count} 次遇到难题主动留记号止损、没有钻牛角尖硬熬。"
                )
            else:
                s2 = f"次日独立写出第一步的迁移通过率达到 {pct}%，独立思考的脚手架正在稳步撤掉。"
        elif smart_stop_count > 0:
            s2 = (
                f"这周有 {smart_stop_count} 道难题她学会了主动留记号止损、先把后面的作业写完，"
                f"正在告别“一道题卡半小时”的消耗。"
            )
        elif solo_count > 0:
            s2 = f"本周有 {solo_count} 道难题在零提示下独立写完，独立破题的信心正在积累。"
        else:
            s2 = "这周每次求助都只用了极短启发线索，没有依赖直接看答案，思考习惯很踏实。"

        if finish_delta_min is not None and finish_delta_min >= 5:
            s3 = "最值得夸的进步：晚间收笔更利落了。今晚可以随口夸一句：“我发现你这周收笔越来越干脆，效率真高！”"
        elif transfer_pass_rate is not None and transfer_pass_rate >= 0.7:
            s3 = "最值得夸的进步：昨天的卡点今天能自己破题了。可以夸一句：“你复盘之后自己能写出来，比当场做对更厉害。”"
        elif top_reason_label:
            s3 = (
                f"她正在主动攻克「{top_reason_label}」这类中考高分点，"
                f"不需要催进度，夸一句“愿意啃硬骨头而且知道及时止损，特别稳”就够了。"
            )
        else:
            s3 = "她正在把节奏牢牢握在自己手里，今晚少问“写完没”，多夸一句“看你安排得很有条理”会让她更松弛。"

    return {
        "period_days": 7,
        "active_days": active_days,
        "total_problems": total_problems,
        "avg_finish_time": avg_finish_time,
        "finish_delta_min": finish_delta_min,
        "transfer_pass_rate": transfer_pass_rate,
        "smart_stop_count": smart_stop_count,
        "recent_nights": recent_nights,
        "top_prereq_gaps": top_prereq_gaps,
        "sentences": [s1, s2, s3],
        "privacy_note": "不含草稿、原题内容与逐分钟轨迹，仅同步正向周度节奏变化（孩子与家长所见完全一致）。",
    }


@bp.get("/api/desk/parent-weekly-summary")
@login_required
def parent_weekly_summary():
    """家长/学生共见的「零监控 3 句话温和周报」：绝不返回任何原题、草稿或单题明细."""
    if not g.owner_id:
        return jsonify({"error": "no_bound_student"}), 404
    today = dt.date.today()
    this_cutoff = (today - dt.timedelta(days=6)).isoformat()
    prev_cutoff = (today - dt.timedelta(days=13)).isoformat()
    with db() as conn:
        rows = conn.execute(
            """SELECT study_date, subject, duration_sec, hints_count, parked,
                      stuck_reason, transfer_status, created_at,
                      problem_label, topic_tag, knowledge_node_id
               FROM desk_problem_logs
               WHERE owner_user_id = ? AND study_date >= ?
               ORDER BY id DESC LIMIT 200""",
            (g.owner_id, prev_cutoff),
        ).fetchall()
    all_rows = rows_to_dicts(rows)
    this_week = [r for r in all_rows if str(r.get("study_date") or "") >= this_cutoff]
    prev_week = [r for r in all_rows if str(r.get("study_date") or "") < this_cutoff]
    return jsonify(_build_parent_weekly_summary(this_week, prev_week))


# ---------------------------------------------------------------------------
# 周末错题纯净 A4 重做卷 PDF 导出（仅原题纯净图/题干，绝不含答案与旧草稿）
# ---------------------------------------------------------------------------

def _select_printable_mistakes(
    owner_user_id: int, days: int = 14, limit: int = 6, subject: str = "all"
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    from constants import UPLOAD_DIR

    cutoff = (dt.date.today() - dt.timedelta(days=max(1, min(60, days)) - 1)).isoformat()
    subj_filter = (
        subject
        if subject in ("数学", "科学", "英语", "语文", "社会", "物理", "化学", "生物", "综合")
        else "all"
    )
    with db() as conn:
        if subj_filter != "all":
            rows = conn.execute(
                """SELECT id, subject, question_text, knowledge_point, image_path, created_at
                   FROM mistakes
                   WHERE owner_user_id = ? AND mastered = 0 AND subject = ? AND created_at >= ?
                   ORDER BY (CASE WHEN image_path IS NOT NULL AND image_path != '' THEN 0 ELSE 1 END), id DESC
                   LIMIT 24""",
                (owner_user_id, subj_filter, cutoff),
            ).fetchall()
        else:
            rows = conn.execute(
                """SELECT id, subject, question_text, knowledge_point, image_path, created_at
                   FROM mistakes
                   WHERE owner_user_id = ? AND mastered = 0 AND created_at >= ?
                   ORDER BY (CASE WHEN image_path IS NOT NULL AND image_path != '' THEN 0 ELSE 1 END), id DESC
                   LIMIT 24""",
                (owner_user_id, cutoff),
            ).fetchall()
        log_rows = conn.execute(
            """SELECT problem_label, topic_tag, parked, hints_count, stuck_reason, knowledge_node_id
               FROM desk_problem_logs
               WHERE owner_user_id = ? AND study_date >= ?
               ORDER BY id DESC LIMIT 40""",
            (owner_user_id, cutoff),
        ).fetchall()

    top_gaps = trace_prerequisite_gaps(rows_to_dicts(log_rows), limit=2)
    gap_ids = {g["node_id"] for g in top_gaps}

    selected: list[dict[str, Any]] = []
    for r in rows_to_dicts(rows):
        node = resolve_knowledge_node(
            topic_tag=str(r.get("knowledge_point") or ""),
            problem_text=str(r.get("question_text") or ""),
            subject=str(r.get("subject") or ""),
        )
        prereqs = get_prereq_summary(node.id)
        hits_gap = node.id in gap_ids or any(p["id"] in gap_ids for p in prereqs)
        img_rel = str(r.get("image_path") or "").strip()
        abs_img: str | None = None
        if img_rel:
            cand = (UPLOAD_DIR / img_rel).resolve()
            if str(cand).startswith(str(UPLOAD_DIR.resolve())) and cand.is_file():
                abs_img = str(cand)
        selected.append(
            {
                "id": int(r["id"]),
                "subject": str(r.get("subject") or "数学"),
                "question_text": str(r.get("question_text") or ""),
                "knowledge_point": str(r.get("knowledge_point") or node.name),
                "has_image": bool(abs_img),
                "image_abs_path": abs_img,
                "prereq_label": prereqs[0]["name"] if prereqs else "",
                "_priority": (0 if hits_gap else 1, 0 if abs_img else 1, -int(r["id"])),
            }
        )

    selected.sort(key=lambda x: x["_priority"])
    out = selected[: max(1, min(12, limit))]
    for it in out:
        it.pop("_priority", None)
    return out, top_gaps


@bp.get("/api/desk/printable-worksheet/meta")
@student_only
def get_printable_worksheet_meta():
    days = _safe_int(request.args.get("days"), 14)
    limit = _safe_int(request.args.get("limit"), 6)
    subject = str(request.args.get("subject") or "all").strip()
    items, top_gaps = _select_printable_mistakes(g.owner_id, days=days, limit=limit, subject=subject)
    return jsonify(
        {
            "count": len(items),
            "pages": max(1, (len(items) + 1) // 2),
            "subject": subject,
            "days": days,
            "items": [
                {
                    "id": it["id"],
                    "subject": it["subject"],
                    "knowledge_point": it["knowledge_point"],
                    "has_image": it["has_image"],
                    "prereq_label": it["prereq_label"],
                }
                for it in items
            ],
            "top_prereq_gaps": top_gaps,
        }
    )


@bp.get("/api/desk/printable-worksheet.pdf")
@student_only
def download_printable_worksheet_pdf():
    """导出可打印的 A4 纯净重做卷 PDF（支持返回 base64 JSON 供 RN 原生 Share/AirPrint，或直接下载 PDF）."""
    days = _safe_int(request.args.get("days"), 14)
    limit = _safe_int(request.args.get("limit"), 6)
    subject = str(request.args.get("subject") or "all").strip()
    as_json = request.args.get("format") == "base64"

    items, top_gaps = _select_printable_mistakes(g.owner_id, days=days, limit=limit, subject=subject)
    today_str = dt.date.today().isoformat()
    subj_tag = f"（{subject}）" if subject in ("数学", "科学") else "（数学 / 科学）"
    prereq_focus = (
        f"跨年级根因重点：优先补强「{top_gaps[0]['grade']}·{top_gaps[0]['name']}」— {top_gaps[0]['remediation_tip']}"
        if top_gaps
        else ""
    )
    title = f"下一笔 · 周末纯净重做卷 {subj_tag}"
    pdf_bytes = build_printable_worksheet_pdf(
        items,
        title=title,
        subtitle=f"生成日期：{today_str} · 共 {len(items)} 题（按 FIRe / 跨年级前驱漏洞精选，不含答案）",
        prereq_focus=prereq_focus,
    )
    filename = f"next-stroke-worksheet-{today_str}.pdf"
    pages = max(1, (len(items) + 1) // 2)
    if as_json:
        return jsonify(
            {
                "ok": True,
                "filename": filename,
                "title": title,
                "count": len(items),
                "pages": pages,
                "pdf_base64": base64.b64encode(pdf_bytes).decode("ascii"),
            }
        )
    return Response(
        pdf_bytes,
        mimetype="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "private, no-store",
        },
    )
