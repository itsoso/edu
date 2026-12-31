"""Auth + health check endpoints."""
from collections import defaultdict, deque
import threading
import time

from flask import Blueprint, jsonify, request, abort, session, g

from db import db
from http_utils import json_body
from auth import (
    authenticate, create_student, create_parent,
    load_current_user, public_user, login_required, issue_token,
)
from plan_template import install_plan_for_student

bp = Blueprint("auth", __name__)

_AUTH_FAIL_WINDOW_SEC = 300
_AUTH_FAIL_MAX = 15
_AUTH_FAIL_MAX_BUCKETS = 2000
_auth_fail_lock = threading.Lock()
_auth_failures: dict[tuple[str, str], deque[float]] = defaultdict(deque)


def _auth_client_ip() -> str:
    # Nginx 生产配置无条件覆写 X-Real-IP；未经过反代时回退到 remote_addr，不信任可伪造的 X-Forwarded-For
    real_ip = (request.headers.get("X-Real-IP") or "").strip()
    if real_ip:
        return real_ip
    return request.remote_addr or "unknown"


def _prune_failures(q: deque[float], now: float) -> None:
    cutoff = now - _AUTH_FAIL_WINDOW_SEC
    while q and q[0] < cutoff:
        q.popleft()


def _sweep_stale_buckets(now: float) -> None:
    """防止海量随机 IP 撞库导致 _auth_failures 字典无限增长。"""
    if len(_auth_failures) < _AUTH_FAIL_MAX_BUCKETS:
        return
    empty_keys = []
    for key, q in _auth_failures.items():
        _prune_failures(q, now)
        if not q:
            empty_keys.append(key)
    for key in empty_keys:
        _auth_failures.pop(key, None)
    # 极端高并发仍超限时淘汰最旧活跃桶
    while len(_auth_failures) >= _AUTH_FAIL_MAX_BUCKETS:
        oldest_key = min(_auth_failures, key=lambda k: _auth_failures[k][-1])
        _auth_failures.pop(oldest_key, None)


def _is_auth_rate_limited(bucket: str, ip: str) -> bool:
    now = time.monotonic()
    key = (bucket, ip)
    with _auth_fail_lock:
        q = _auth_failures.get(key)
        if not q:
            return False
        _prune_failures(q, now)
        if not q:
            _auth_failures.pop(key, None)
            return False
        return len(q) >= _AUTH_FAIL_MAX


def _record_auth_failure(bucket: str, ip: str) -> None:
    now = time.monotonic()
    key = (bucket, ip)
    with _auth_fail_lock:
        if key not in _auth_failures:
            _sweep_stale_buckets(now)
        q = _auth_failures[key]
        _prune_failures(q, now)
        q.append(now)


def _clear_auth_failures(bucket: str, ip: str) -> None:
    with _auth_fail_lock:
        _auth_failures.pop((bucket, ip), None)


def reset_auth_rate_limit() -> None:
    with _auth_fail_lock:
        _auth_failures.clear()


def _rate_limited_response():
    resp = jsonify({"error": "too_many_attempts"})
    resp.headers["Retry-After"] = str(_AUTH_FAIL_WINDOW_SEC)
    resp.headers["Cache-Control"] = "no-store"
    return resp, 429


def _no_store_json(payload: dict, status: int = 200):
    resp = jsonify(payload)
    resp.headers["Cache-Control"] = "no-store"
    return resp, status

@bp.before_request
def enforce_health_authentication():
    import health_sso
    if health_sso.enabled() and request.endpoint in {
        'auth.login', 'auth.register', 'auth.token_register', 'auth.delete_me',
    }:
        response = jsonify(error='health_login_required', login_url='/api/auth/health/start')
        response.headers['Cache-Control'] = 'no-store'
        return response, 409



@bp.get("/api/health")
def health():
    return {"ok": True}


@bp.post("/api/auth/register")
def register():
    ip = _auth_client_ip()
    data = json_body()
    role = data.get("role")
    username = (data.get("username") or "").strip().lower()
    password = data.get("password") or ""
    display_name = (data.get("display_name") or "").strip()
    if not username or not password or not display_name or role not in ("student", "parent"):
        abort(400, "missing fields")
    if len(password) < 6:
        return jsonify({"error": "password_too_short"}), 400
    if role == "parent" and _is_auth_rate_limited("join_code", ip):
        return _rate_limited_response()
    try:
        with db() as conn:
            if role == "student":
                info = create_student(
                    conn, username, password, display_name,
                    stage=data.get("stage"),
                )
                # 自动为新学生克隆 4 周计划模板
                install_plan_for_student(conn, info["id"])
                session["user_id"] = info["id"]
                user = load_current_user(conn)
            else:
                code = (data.get("join_code") or "").strip().upper()
                if not code:
                    return jsonify({"error": "join_code_required"}), 400
                info = create_parent(conn, username, password, display_name, code)
                _clear_auth_failures("join_code", ip)
                session["user_id"] = info["id"]
                user = load_current_user(conn)
        return _no_store_json({"user": public_user(user)})
    except ValueError as e:
        if str(e) == "invalid_join_code":
            _record_auth_failure("join_code", ip)
        return jsonify({"error": str(e)}), 400


@bp.post("/api/auth/login")
def login():
    ip = _auth_client_ip()
    if _is_auth_rate_limited("login", ip):
        return _rate_limited_response()
    data = json_body()
    username = (data.get("username") or "").strip().lower()
    password = data.get("password") or ""
    with db() as conn:
        user = authenticate(conn, username, password)
    if not user:
        _record_auth_failure("login", ip)
        return jsonify({"error": "invalid_credentials"}), 401
    _clear_auth_failures("login", ip)
    session["user_id"] = user["id"]
    return _no_store_json({"user": public_user(user)})


@bp.post("/api/auth/logout")
def logout():
    session.clear()
    return {"ok": True}


@bp.post("/api/auth/token-login")
def token_login():
    """移动端 (React Native) 登录. 返回 bearer token, 不设 session cookie.

    客户端用 Authorization: Bearer <token> 访问后续 API.
    Token 有效期 30 天, 客户端应存在 expo-secure-store.
    """
    ip = _auth_client_ip()
    data = json_body()
    import health_sso
    if health_sso.enabled():
        if not isinstance(data, dict):
            return jsonify(error='invalid_credentials'), 400
        from auth import (
            review_demo_config,
            is_review_demo_username,
            issue_review_demo_token,
            issue_health_token,
        )
        from werkzeug.security import check_password_hash
        demo_cfg = review_demo_config()
        if demo_cfg and is_review_demo_username(data.get('username')):
            if _is_auth_rate_limited("login", ip):
                return _rate_limited_response()
            pw_in = data.get('password')
            if not isinstance(pw_in, str) or not pw_in or not check_password_hash(demo_cfg['password_hash'], pw_in):
                _record_auth_failure("login", ip)
                return _no_store_json({"error": "invalid_credentials"}, 401)
            with db() as conn:
                from db import row_to_dict
                user = row_to_dict(conn.execute(
                    "SELECT * FROM users WHERE id = ? AND role = 'student'",
                    (demo_cfg['user_id'],),
                ).fetchone())
            if not user:
                return _no_store_json({"error": "health_account_not_linked"}, 403)
            _clear_auth_failures("login", ip)
            return _no_store_json({
                "user": public_user(user),
                "token": issue_review_demo_token(demo_cfg['user_id']),
            })
        try:
            cfg = health_sso.native_identity(data.get('username'), data.get('password'))
        except health_sso.NativeLoginError as error:
            return jsonify(error=error.code), error.status
        with db() as conn:
            from db import row_to_dict
            user = row_to_dict(conn.execute('SELECT * FROM users WHERE id=?', (cfg['user_id'],)).fetchone())
        if not user:
            return jsonify(error='health_account_not_linked'), 403
        response = jsonify(user=public_user(user), token=issue_health_token(cfg))
        response.headers['Cache-Control'] = 'no-store'
        return response
    if _is_auth_rate_limited("login", ip):
        return _rate_limited_response()
    username = (data.get("username") or "").strip().lower()
    password = data.get("password") or ""
    with db() as conn:
        user = authenticate(conn, username, password)
    if not user:
        _record_auth_failure("login", ip)
        return jsonify({"error": "invalid_credentials"}), 401
    _clear_auth_failures("login", ip)
    token = issue_token(user["id"])
    return _no_store_json({"user": public_user(user), "token": token})


@bp.post("/api/auth/token-register")
def token_register():
    """移动端注册, 成功后直接返回 token (等同 register + token-login)."""
    ip = _auth_client_ip()
    data = json_body()
    role = data.get("role")
    username = (data.get("username") or "").strip().lower()
    password = data.get("password") or ""
    display_name = (data.get("display_name") or "").strip()
    if not username or not password or not display_name or role not in ("student", "parent"):
        abort(400, "missing fields")
    if len(password) < 6:
        return jsonify({"error": "password_too_short"}), 400
    if role == "parent" and _is_auth_rate_limited("join_code", ip):
        return _rate_limited_response()
    try:
        with db() as conn:
            if role == "student":
                info = create_student(
                    conn, username, password, display_name,
                    stage=data.get("stage"),
                )
                install_plan_for_student(conn, info["id"])
                user_id = info["id"]
            else:
                code = (data.get("join_code") or "").strip().upper()
                if not code:
                    return jsonify({"error": "join_code_required"}), 400
                info = create_parent(conn, username, password, display_name, code)
                _clear_auth_failures("join_code", ip)
                user_id = info["id"]
            user_row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
            from db import row_to_dict
            user = row_to_dict(user_row)
        token = issue_token(user_id)
        return _no_store_json({"user": public_user(user), "token": token})
    except ValueError as e:
        if str(e) == "invalid_join_code":
            _record_auth_failure("join_code", ip)
        return jsonify({"error": str(e)}), 400


@bp.delete("/api/auth/me")
@login_required
def delete_me():
    """删除当前账号 + 级联删除所有数据库记录与磁盘上传文件.

    要求在 body 里附带 {"password": "当前密码"} 二次确认.
    学生账号被删后, 绑定它的家长账号变成孤立 (student_id → NULL).
    """
    import shutil
    import constants

    data = json_body()
    password = data.get("password") or ""
    username = g.current_user["username"]

    mistake_images: list[str] = []
    deleted_uid: int | None = None
    with db() as conn:
        user = authenticate(conn, username, password)
        if not user or user["id"] != g.current_user["id"]:
            return jsonify({"error": "wrong_password"}), 401
        deleted_uid = int(user["id"])
        if user.get("role") == "student":
            rows = conn.execute(
                "SELECT image_path FROM mistakes WHERE owner_user_id = ? AND image_path IS NOT NULL",
                (deleted_uid,),
            ).fetchall()
            mistake_images = [r["image_path"] for r in rows if r["image_path"]]
        conn.execute("DELETE FROM users WHERE id = ?", (deleted_uid,))

    # 同步清理该账号在磁盘上的全部私有上传文件（试卷原图、作文照片、日记音视频、错题原图、反馈截图）
    if deleted_uid is not None:
        for d in (
            constants.UPLOAD_DIR / str(deleted_uid),
            constants.ESSAY_UPLOAD_DIR / str(deleted_uid),
            constants.JOURNAL_UPLOAD_DIR / str(deleted_uid),
            constants.DEV_FEEDBACK_UPLOAD_DIR / str(deleted_uid),
        ):
            if d.exists():
                shutil.rmtree(d, ignore_errors=True)
        mistakes_base = (constants.UPLOAD_DIR / "mistakes").resolve()
        for rel in mistake_images:
            try:
                full = (constants.UPLOAD_DIR / rel).resolve()
                if mistakes_base in full.parents and full.is_file():
                    full.unlink(missing_ok=True)
            except OSError:
                pass

    session.clear()
    return {"ok": True}


@bp.get("/api/auth/me")
def me():
    import health_sso
    from auth import get_health_session_expires_at

    auth_provider = "health" if health_sso.enabled() else "local"
    with db() as conn:
        user = load_current_user(conn)
        if not user:
            response = jsonify({"user": None, "auth_provider": auth_provider})
            response.headers["Cache-Control"] = "no-store"
            return response, 200
        resp = {"user": public_user(user), "auth_provider": auth_provider}
        if auth_provider == "health":
            try:
                resp["health_issuer"] = health_sso.config()["issuer"]
            except ValueError:
                pass
            expires_at = get_health_session_expires_at()
            if expires_at is not None:
                resp["session_expires_at"] = expires_at
        # 如果是家长, 附带绑定的学生简要信息
        if user["role"] == "parent" and user.get("student_id"):
            srow = conn.execute(
                "SELECT id, display_name, stage FROM users WHERE id = ?",
                (user["student_id"],),
            ).fetchone()
            if srow:
                resp["bound_student"] = {
                    "id": srow["id"],
                    "display_name": srow["display_name"],
                    "stage": srow["stage"],
                }
    response = jsonify(resp)
    response.headers["Cache-Control"] = "no-store"
    return response
