"""Auth + health check endpoints."""
from flask import Blueprint, jsonify, request, abort, session, g

from db import db
from auth import (
    authenticate, create_student, create_parent,
    load_current_user, public_user, login_required, issue_token,
)
from plan_template import install_plan_for_student

bp = Blueprint("auth", __name__)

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
    data = request.get_json(force=True) or {}
    role = data.get("role")
    username = (data.get("username") or "").strip().lower()
    password = data.get("password") or ""
    display_name = (data.get("display_name") or "").strip()
    if not username or not password or not display_name or role not in ("student", "parent"):
        abort(400, "missing fields")
    if len(password) < 6:
        return jsonify({"error": "password_too_short"}), 400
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
                session["user_id"] = info["id"]
                user = load_current_user(conn)
        return jsonify({"user": public_user(user)})
    except ValueError as e:
        return jsonify({"error": str(e)}), 400


@bp.post("/api/auth/login")
def login():
    data = request.get_json(force=True) or {}
    username = (data.get("username") or "").strip().lower()
    password = data.get("password") or ""
    with db() as conn:
        user = authenticate(conn, username, password)
    if not user:
        return jsonify({"error": "invalid_credentials"}), 401
    session["user_id"] = user["id"]
    return jsonify({"user": public_user(user)})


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
    data = request.get_json(force=True) or {}
    import health_sso
    if health_sso.enabled():
        if not isinstance(data, dict):
            return jsonify(error='invalid_credentials'), 400
        try:
            cfg = health_sso.native_identity(data.get('username'), data.get('password'))
        except health_sso.NativeLoginError as error:
            return jsonify(error=error.code), error.status
        with db() as conn:
            from db import row_to_dict
            user = row_to_dict(conn.execute('SELECT * FROM users WHERE id=?', (cfg['user_id'],)).fetchone())
        if not user:
            return jsonify(error='health_account_not_linked'), 403
        from auth import issue_health_token
        response = jsonify(user=public_user(user), token=issue_health_token(cfg))
        response.headers['Cache-Control'] = 'no-store'
        return response
    username = (data.get("username") or "").strip().lower()
    password = data.get("password") or ""
    with db() as conn:
        user = authenticate(conn, username, password)
    if not user:
        return jsonify({"error": "invalid_credentials"}), 401
    token = issue_token(user["id"])
    return jsonify({"user": public_user(user), "token": token})


@bp.post("/api/auth/token-register")
def token_register():
    """移动端注册, 成功后直接返回 token (等同 register + token-login)."""
    data = request.get_json(force=True) or {}
    role = data.get("role")
    username = (data.get("username") or "").strip().lower()
    password = data.get("password") or ""
    display_name = (data.get("display_name") or "").strip()
    if not username or not password or not display_name or role not in ("student", "parent"):
        abort(400, "missing fields")
    if len(password) < 6:
        return jsonify({"error": "password_too_short"}), 400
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
                user_id = info["id"]
            user_row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
            from db import row_to_dict
            user = row_to_dict(user_row)
        token = issue_token(user_id)
        return jsonify({"user": public_user(user), "token": token})
    except ValueError as e:
        return jsonify({"error": str(e)}), 400


@bp.delete("/api/auth/me")
@login_required
def delete_me():
    """删除当前账号 + 级联删除所有数据.

    要求在 body 里附带 {"password": "当前密码"} 二次确认.
    学生账号被删后, 绑定它的家长账号变成孤立 (student_id → NULL).
    """
    data = request.get_json(force=True) or {}
    password = data.get("password") or ""
    username = g.current_user["username"]

    with db() as conn:
        user = authenticate(conn, username, password)
        if not user or user["id"] != g.current_user["id"]:
            return jsonify({"error": "wrong_password"}), 401
        conn.execute("DELETE FROM users WHERE id = ?", (user["id"],))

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
