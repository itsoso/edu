"""试卷上传 + LLM 抽取/分析/保存错题.

LLM 抽取/分析是异步的: 接口立即返回 202, 后台线程调 LLM 并更新 DB.
前端通过轮询 GET /api/uploads/:id 等待 status 变化 (extracting → extracted/failed).
"""
import hashlib
import json
import logging
import uuid

from flask import Blueprint, jsonify, request, abort, g, send_from_directory
from werkzeug.utils import secure_filename

from db import db, row_to_dict
from auth import login_required
from http_utils import json_body
from llm import (
    get_llm, LLMError,
    EXTRACT_MISTAKES_PROMPT, FULL_ANALYSIS_PROMPT,
    parse_json_or_retry,
)
from llm_audit import llm_audit
from constants import UPLOAD_DIR, ALLOWED_IMAGE_EXT
from background import submit as bg_submit
from image_utils import make_thumb

logger = logging.getLogger(__name__)
bp = Blueprint("uploads", __name__)


# ---------- helpers ----------
def _upload_to_dict(row):
    d = row_to_dict(row)
    if not d:
        return None
    if d.get("extracted_json"):
        try:
            d["extracted"] = json.loads(d["extracted_json"])
        except Exception:
            d["extracted"] = None
    d.pop("extracted_json", None)
    if d.get("analysis_json"):
        try:
            d["analysis"] = json.loads(d["analysis_json"])
        except Exception:
            d["analysis"] = None
    d.pop("analysis_json", None)
    d["image_url"] = f"/api/uploads/{d['id']}/file"
    d["preview_url"] = f"/api/uploads/{d['id']}/preview"
    return d


def _get_upload_or_403(conn, upload_id):
    row = conn.execute(
        "SELECT * FROM exam_uploads WHERE id = ? AND owner_user_id = ?",
        (upload_id, g.owner_id),
    ).fetchone()
    if not row:
        abort(404)
    return row


# ---------- LLM status ----------
@bp.get("/api/llm/status")
@login_required
def llm_status():
    return jsonify({"configured": get_llm().configured(), "model": get_llm().model})


# ---------- 上传 ----------
@bp.post("/api/uploads")
@login_required
def upload_exam_image():
    if "file" not in request.files:
        abort(400, "file required")
    f = request.files["file"]
    if not f.filename:
        abort(400, "empty filename")
    orig = secure_filename(f.filename) or "upload"
    ext = orig.rsplit(".", 1)[-1].lower() if "." in orig else ""
    if ext not in ALLOWED_IMAGE_EXT:
        return jsonify({"error": "unsupported_image"}), 400

    user_dir = UPLOAD_DIR / str(g.owner_id)
    user_dir.mkdir(parents=True, exist_ok=True)
    uid = uuid.uuid4().hex[:12]
    disk_name = f"{uid}.{ext}"
    disk_path = user_dir / disk_name
    f.save(disk_path)

    orig_bytes = disk_path.read_bytes()
    orig_size = len(orig_bytes)
    image_hash = hashlib.sha256(orig_bytes).hexdigest()
    del orig_bytes

    # 同步生成压缩 thumb (1600px q80) + preview (400px q75). 失败不阻塞上传.
    thumb_name = f"{uid}_thumb.jpg"
    thumb_path = user_dir / thumb_name
    thumb_size = make_thumb(disk_path, thumb_path, max_edge=1600, quality=80)
    thumb_rel = f"{g.owner_id}/{thumb_name}" if thumb_size else None

    preview_name = f"{uid}_preview.jpg"
    preview_path_fs = user_dir / preview_name
    preview_size = make_thumb(disk_path, preview_path_fs, max_edge=400, quality=75)
    preview_rel = f"{g.owner_id}/{preview_name}" if preview_size else None

    rel = f"{g.owner_id}/{disk_name}"

    # 去重复用: 同 owner 之前上传过同 hash 且已 extracted, 直接复用旧 extracted_json
    with db() as conn:
        prior = conn.execute(
            """SELECT extracted_json, analysis_json, subject
               FROM exam_uploads
               WHERE owner_user_id = ? AND image_hash = ?
                 AND status IN ('extracted', 'analyzed')
                 AND extracted_json IS NOT NULL
               ORDER BY id DESC LIMIT 1""",
            (g.owner_id, image_hash),
        ).fetchone()

        if prior:
            # 秒出: 新行状态直接标成 extracted, 携带旧 JSON
            cur = conn.execute(
                """INSERT INTO exam_uploads (
                     owner_user_id, file_path, file_name, exam_name, status,
                     thumb_path, preview_path, orig_size, thumb_size, image_hash,
                     extracted_json, analysis_json, subject
                   )
                   VALUES (?, ?, ?, ?, 'extracted', ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    g.owner_id, rel, orig, request.form.get("exam_name"),
                    thumb_rel, preview_rel, orig_size, thumb_size, image_hash,
                    prior["extracted_json"], prior["analysis_json"], prior["subject"],
                ),
            )
            upload_id = cur.lastrowid
            row = conn.execute(
                "SELECT * FROM exam_uploads WHERE id = ?", (upload_id,)
            ).fetchone()
            logger.info("upload %s hash-hit, reusing extracted from prior", upload_id)
            return jsonify(_upload_to_dict(row)), 201

        cur = conn.execute(
            """INSERT INTO exam_uploads (owner_user_id, file_path, file_name, exam_name,
                                         status, thumb_path, preview_path,
                                         orig_size, thumb_size, image_hash)
               VALUES (?, ?, ?, ?, 'uploaded', ?, ?, ?, ?, ?)""",
            (
                g.owner_id, rel, orig, request.form.get("exam_name"),
                thumb_rel, preview_rel, orig_size, thumb_size, image_hash,
            ),
        )
        upload_id = cur.lastrowid
        row = conn.execute("SELECT * FROM exam_uploads WHERE id = ?", (upload_id,)).fetchone()
    return jsonify(_upload_to_dict(row)), 201


@bp.get("/api/uploads")
@login_required
def list_uploads():
    try:
        limit = max(1, min(int(request.args.get("limit", 50)), 200))
        offset = max(0, int(request.args.get("offset", 0)))
    except ValueError:
        limit, offset = 50, 0

    with db() as conn:
        total = conn.execute(
            "SELECT COUNT(*) FROM exam_uploads WHERE owner_user_id = ?",
            (g.owner_id,),
        ).fetchone()[0]
        rows = conn.execute(
            "SELECT * FROM exam_uploads WHERE owner_user_id = ? "
            "ORDER BY created_at DESC LIMIT ? OFFSET ?",
            (g.owner_id, limit, offset),
        ).fetchall()
    resp = jsonify([_upload_to_dict(r) for r in rows])
    resp.headers["X-Total-Count"] = str(total)
    resp.headers["Access-Control-Expose-Headers"] = "X-Total-Count"
    return resp


@bp.get("/api/uploads/<int:upload_id>")
@login_required
def get_upload(upload_id):
    with db() as conn:
        row = conn.execute(
            "SELECT * FROM exam_uploads WHERE id = ? AND owner_user_id = ?",
            (upload_id, g.owner_id),
        ).fetchone()
    if not row:
        abort(404)
    return jsonify(_upload_to_dict(row))


@bp.get("/api/uploads/<int:upload_id>/file")
@login_required
def get_upload_file(upload_id):
    with db() as conn:
        row = conn.execute(
            "SELECT file_path FROM exam_uploads WHERE id = ? AND owner_user_id = ?",
            (upload_id, g.owner_id),
        ).fetchone()
    if not row:
        abort(404)
    p = UPLOAD_DIR / row["file_path"]
    if not p.exists():
        abort(404)
    resp = send_from_directory(UPLOAD_DIR, row["file_path"])
    resp.headers["Cache-Control"] = "private, no-store"
    return resp


@bp.get("/api/uploads/<int:upload_id>/preview")
@login_required
def get_upload_preview(upload_id):
    """400px 列表预览. preview 不存在则回退原图."""
    with db() as conn:
        row = conn.execute(
            "SELECT file_path, preview_path FROM exam_uploads WHERE id = ? AND owner_user_id = ?",
            (upload_id, g.owner_id),
        ).fetchone()
    if not row:
        abort(404)
    rel = row["preview_path"] or row["file_path"]
    p = UPLOAD_DIR / rel
    if not p.exists():
        abort(404)
    resp = send_from_directory(UPLOAD_DIR, rel)
    resp.headers["Cache-Control"] = "private, no-store"
    return resp


@bp.delete("/api/uploads/<int:upload_id>")
@login_required
def delete_upload(upload_id):
    with db() as conn:
        row = conn.execute(
            "SELECT file_path, thumb_path, preview_path FROM exam_uploads WHERE id = ? AND owner_user_id = ?",
            (upload_id, g.owner_id),
        ).fetchone()
        if not row:
            abort(404)
        try:
            (UPLOAD_DIR / row["file_path"]).unlink(missing_ok=True)
        except Exception:
            pass
        if row["thumb_path"]:
            try:
                (UPLOAD_DIR / row["thumb_path"]).unlink(missing_ok=True)
            except Exception:
                pass
        if row["preview_path"]:
            try:
                (UPLOAD_DIR / row["preview_path"]).unlink(missing_ok=True)
            except Exception:
                pass
        conn.execute("DELETE FROM exam_uploads WHERE id = ?", (upload_id,))
    return {"ok": True}


# ---------- LLM 抽取 / 分析 (异步) ----------
def _resolve_llm_path(file_path_str: str, thumb_path_str: str | None):
    """优先用持久化 thumb (上传时生成的压缩版), 不存在再回退原图."""
    if thumb_path_str:
        tp = UPLOAD_DIR / thumb_path_str
        if tp.exists():
            return tp
    return UPLOAD_DIR / file_path_str


def _run_extract_bg(upload_id: int, file_path_str: str, thumb_path_str: str | None, owner_id: int):
    """后台线程: 调 vision LLM 抽错题, 写回 DB.

    不能碰 Flask g/session/request. 所有参数必须从请求线程拷贝.
    """
    path = _resolve_llm_path(file_path_str, thumb_path_str)
    try:
        llm = get_llm()
        with llm_audit("extract_mistakes", owner_id=owner_id, model=llm.model) as audit:
            audit.set_prompt_chars(len(EXTRACT_MISTAKES_PROMPT))
            raw = llm.vision_chat(EXTRACT_MISTAKES_PROMPT, [path], max_tokens=3500)
            audit.set_response_chars(len(raw))
        data = parse_json_or_retry(llm, raw)
        subject = (data.get("subject") if isinstance(data, dict) else None) or None
        with db() as conn:
            conn.execute(
                """UPDATE exam_uploads
                   SET status='extracted', extracted_json=?,
                       subject=COALESCE(subject, ?), error_message=NULL,
                       updated_at=CURRENT_TIMESTAMP
                   WHERE id=?""",
                (json.dumps(data, ensure_ascii=False), subject, upload_id),
            )
        logger.info("extract done for upload %s", upload_id)
    except Exception as e:
        logger.exception("extract failed for upload %s", upload_id)
        with db() as conn:
            conn.execute(
                "UPDATE exam_uploads SET status='failed', error_message=?, updated_at=CURRENT_TIMESTAMP WHERE id=?",
                (str(e)[:500], upload_id),
            )


def _run_analyze_bg(upload_id: int, file_path_str: str, thumb_path_str: str | None, prev_status: str, owner_id: int):
    path = _resolve_llm_path(file_path_str, thumb_path_str)
    try:
        llm = get_llm()
        with llm_audit("analyze_upload", owner_id=owner_id, model=llm.model) as audit:
            audit.set_prompt_chars(len(FULL_ANALYSIS_PROMPT))
            raw = llm.vision_chat(FULL_ANALYSIS_PROMPT, [path], max_tokens=2500)
            audit.set_response_chars(len(raw))
        data = parse_json_or_retry(llm, raw)
        # 保持 extracted 状态不丢 (如果之前已经 extracted)
        new_status = "extracted" if prev_status == "extracted" else "analyzed"
        # 但既然本次是 analyze, 最终统一成 analyzed 让前端知道分析已完成
        new_status = "analyzed"
        with db() as conn:
            conn.execute(
                """UPDATE exam_uploads SET analysis_json=?, status=?, error_message=NULL,
                                          updated_at=CURRENT_TIMESTAMP
                   WHERE id=?""",
                (json.dumps(data, ensure_ascii=False), new_status, upload_id),
            )
        logger.info("analyze done for upload %s", upload_id)
    except Exception as e:
        logger.exception("analyze failed for upload %s", upload_id)
        with db() as conn:
            conn.execute(
                "UPDATE exam_uploads SET status='failed', error_message=?, updated_at=CURRENT_TIMESTAMP WHERE id=?",
                (str(e)[:500], upload_id),
            )


def _is_stuck(row) -> bool:
    """判断 extracting/analyzing 状态是否已超 5 分钟, 允许重新派发."""
    import datetime
    status = row["status"]
    if status not in ("extracting", "analyzing"):
        return False
    ts = row["updated_at"] if "updated_at" in row.keys() else None
    if not ts:
        ts = row["created_at"]
    if not ts:
        return True
    try:
        # sqlite CURRENT_TIMESTAMP 是 'YYYY-MM-DD HH:MM:SS' (UTC)
        dt = datetime.datetime.fromisoformat(ts.replace(" ", "T"))
        now_utc = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
        return (now_utc - dt).total_seconds() > 300
    except Exception:
        return False


@bp.post("/api/uploads/<int:upload_id>/extract")
@login_required
def extract_mistakes_from_upload(upload_id):
    """异步启动 vision LLM 抽取. 立即返回 202 + 当前 row (status=extracting)."""
    with db() as conn:
        row = _get_upload_or_403(conn, upload_id)
        if row["status"] in ("extracting", "analyzing") and not _is_stuck(row):
            return jsonify(_upload_to_dict(row)), 202
        conn.execute(
            "UPDATE exam_uploads SET status='extracting', error_message=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?",
            (upload_id,),
        )
        row = conn.execute("SELECT * FROM exam_uploads WHERE id = ?", (upload_id,)).fetchone()
    file_path_str = row["file_path"]
    thumb_path_str = row["thumb_path"] if "thumb_path" in row.keys() else None
    owner_id = g.owner_id
    bg_submit(_run_extract_bg, upload_id, file_path_str, thumb_path_str, owner_id)
    return jsonify(_upload_to_dict(row)), 202


@bp.post("/api/uploads/<int:upload_id>/analyze")
@login_required
def full_analysis_of_upload(upload_id):
    """异步启动全卷分析. 立即返回 202 + 当前 row (status=analyzing)."""
    with db() as conn:
        row = _get_upload_or_403(conn, upload_id)
        if row["status"] in ("extracting", "analyzing") and not _is_stuck(row):
            return jsonify(_upload_to_dict(row)), 202
        prev_status = row["status"] or "uploaded"
        conn.execute(
            "UPDATE exam_uploads SET status='analyzing', error_message=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?",
            (upload_id,),
        )
        row = conn.execute("SELECT * FROM exam_uploads WHERE id = ?", (upload_id,)).fetchone()
    file_path_str = row["file_path"]
    thumb_path_str = row["thumb_path"] if "thumb_path" in row.keys() else None
    owner_id = g.owner_id
    bg_submit(_run_analyze_bg, upload_id, file_path_str, thumb_path_str, prev_status, owner_id)
    return jsonify(_upload_to_dict(row)), 202


@bp.post("/api/uploads/<int:upload_id>/save-mistakes")
@login_required
def save_extracted_mistakes(upload_id):
    """把 extract 结果里选中的错题批量写入 mistakes 表."""
    payload = json_body()
    indices = payload.get("indices")
    if indices is None:
        return jsonify({"error": "indices required"}), 400

    with db() as conn:
        row = _get_upload_or_403(conn, upload_id)
        if not row["extracted_json"]:
            return jsonify({"error": "not_extracted"}), 400
        try:
            data = json.loads(row["extracted_json"])
        except Exception:
            return jsonify({"error": "bad_extracted_json"}), 500
        subject = row["subject"] or data.get("subject") or "其他"
        mistakes_list = data.get("mistakes") or []
        saved_ids = []
        for i in indices:
            if 0 <= i < len(mistakes_list):
                m = mistakes_list[i]
                cur = conn.execute(
                    """INSERT INTO mistakes
                       (owner_user_id, subject, exam_name, question_text, wrong_answer,
                        correct_answer, reason, knowledge_point, solution_steps)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        g.owner_id,
                        subject,
                        row["exam_name"],
                        m.get("question_text"),
                        m.get("wrong_answer"),
                        m.get("correct_answer"),
                        m.get("reason_guess") or "其他",
                        m.get("knowledge_point"),
                        m.get("solution_steps"),
                    ),
                )
                saved_ids.append(cur.lastrowid)
    return jsonify({"saved": len(saved_ids), "ids": saved_ids})
