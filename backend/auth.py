"""Auth helpers: session cookie (web) + bearer token (mobile).

两种认证方式共存:
- Web: Flask session cookie (HttpOnly, 同源)
- Mobile (RN): Bearer token in Authorization header
  - Token 生成: itsdangerous URLSafeTimedSerializer 签名 user_id
  - 有效期: 30 天 (移动端不频繁重登)
  - 客户端 (RN) 把 token 存在 expo-secure-store
"""
import hmac
import os
import secrets
from functools import wraps
from pathlib import Path
from flask import session, jsonify, request, g
from werkzeug.security import generate_password_hash, check_password_hash
from itsdangerous import URLSafeTimedSerializer, BadSignature, SignatureExpired

from db import db, row_to_dict

SECRET_FILE = Path(__file__).parent / "data" / ".secret_key"


def get_secret_key() -> str:
    """Load secret key, generate + persist on first run."""
    if SECRET_FILE.exists():
        return SECRET_FILE.read_text().strip()
    SECRET_FILE.parent.mkdir(parents=True, exist_ok=True)
    key = secrets.token_urlsafe(48)
    SECRET_FILE.write_text(key)
    return key


def generate_join_code() -> str:
    # 6 位大写字母 + 数字，家长注册时凭此绑定学生
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # 去掉易混字符
    return "".join(secrets.choice(alphabet) for _ in range(6))


# ---------- 创建用户 ----------
def create_student(conn, username: str, password: str, display_name: str,
                   stage: str | None = None) -> dict:
    existing = conn.execute("SELECT id FROM users WHERE username = ?", (username,)).fetchone()
    if existing:
        raise ValueError("username_taken")
    pw_hash = generate_password_hash(password)
    # 生成不重复的 join_code
    for _ in range(10):
        code = generate_join_code()
        if not conn.execute("SELECT 1 FROM users WHERE join_code = ?", (code,)).fetchone():
            break
    else:
        raise RuntimeError("could_not_generate_join_code")
    cur = conn.execute(
        """INSERT INTO users (username, password_hash, display_name, role, join_code, stage)
           VALUES (?, ?, ?, 'student', ?, ?)""",
        (username, pw_hash, display_name, code, stage),
    )
    uid = cur.lastrowid
    return {"id": uid, "join_code": code}


def create_parent(conn, username: str, password: str, display_name: str,
                  join_code: str) -> dict:
    student = conn.execute(
        "SELECT id FROM users WHERE role = 'student' AND join_code = ?",
        (join_code.upper(),),
    ).fetchone()
    if not student:
        raise ValueError("invalid_join_code")
    existing = conn.execute("SELECT id FROM users WHERE username = ?", (username,)).fetchone()
    if existing:
        raise ValueError("username_taken")
    pw_hash = generate_password_hash(password)
    cur = conn.execute(
        """INSERT INTO users (username, password_hash, display_name, role, student_id)
           VALUES (?, ?, ?, 'parent', ?)""",
        (username, pw_hash, display_name, student["id"]),
    )
    return {"id": cur.lastrowid, "student_id": student["id"]}


# ---------- 认证 ----------
def authenticate(conn, username: str, password: str):
    row = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
    if not row or not check_password_hash(row["password_hash"], password):
        return None
    return row_to_dict(row)


TOKEN_MAX_AGE_SECONDS = 30 * 24 * 3600  # 30 天
TOKEN_SALT = "edu-mobile-token-v1"


def _get_serializer() -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(get_secret_key(), salt=TOKEN_SALT)


def issue_token(user_id: int) -> str:
    """为移动端签发 bearer token (有效期 30 天)."""
    return _get_serializer().dumps({"uid": user_id})


def verify_token(token: str) -> int | None:
    """验证 bearer token, 返回 user_id 或 None."""
    try:
        data = _get_serializer().loads(token, max_age=TOKEN_MAX_AGE_SECONDS)
        return data.get("uid") if isinstance(data, dict) else None
    except (BadSignature, SignatureExpired):
        return None


def _extract_bearer_token() -> str | None:
    """从 Authorization: Bearer <token> 头提取 token."""
    auth = request.headers.get("Authorization", "")
    if auth.startswith("Bearer "):
        return auth[7:].strip()
    return None


def get_current_user_id() -> int | None:
    """优先 bearer token (移动端), 其次 session cookie (web)."""
    import health_sso
    if health_sso.enabled():
        token = _extract_bearer_token()
        if token:
            uid = verify_health_token(token)
            if uid is not None:
                return uid
            return verify_review_demo_token(token)
        return health_sso.session_user(session)
    token = _extract_bearer_token()
    if token:
        uid = verify_token(token)
        if uid:
            return uid
    return session.get("user_id")


def load_current_user(conn):
    uid = get_current_user_id()
    if not uid:
        return None
    row = conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
    return row_to_dict(row)


def get_owner_student_id(user: dict) -> int:
    """返回当前用户"操作的学生"id.
    - 学生: 自己
    - 家长: 绑定的学生
    """
    if user["role"] == "student":
        return user["id"]
    return user["student_id"]


def public_user(user: dict) -> dict:
    """去掉密码哈希等敏感字段, 用于返回给前端."""
    if not user:
        return None
    return {
        "id": user["id"],
        "username": user["username"],
        "display_name": user["display_name"],
        "role": user["role"],
        "student_id": user.get("student_id"),
        "join_code": user.get("join_code") if user["role"] == "student" else None,
        "stage": user.get("stage"),
    }


# Explicit read surface: new endpoints require review before viewers can access them.
VIEWER_READ_ENDPOINTS = frozenset({
    'exams.list_exams', 'exams.latest_exam_insight', 'exams.scores_trend',
    'tasks.list_tasks', 'tasks.list_checkins', 'tasks.checkins_stats',
    'tasks.dashboard_summary', 'tasks.get_daily_tip',
    'mistakes.list_mistakes', 'mistakes.get_mistake_image', 'mistakes.mistakes_stats', 'mistakes.knowledge_graph',
    'desk.parent_weekly_summary',
    'schedule.list_courses', 'schedule.list_children',
    'uploads.list_uploads', 'uploads.get_upload', 'uploads.get_upload_file',
    'uploads.get_upload_preview', 'reports.list_monthly_reports', 'reports.get_monthly_report',
    'assignments.list_assignments', 'profile.get_my_profile',
    'profile.get_my_profile_history', 'profile.get_profile_version',
    'agent_chat.bootstrap', 'agent_chat.list_conversations', 'agent_chat.list_messages',
    'dev_feedback.list_my_dev_feedback', 'dev_feedback.get_my_dev_feedback',
})

# Viewers (parents under Health SSO) may chat read-only with the learning agent and submit/reply
# to their own product feedback (scoped strictly to actor_user_id; never mutating student learning data).
VIEWER_SELF_INTERACTION_ENDPOINTS = frozenset({
    'agent_chat.chat_stream',
    'agent_chat.rename_conversation',
    'agent_chat.delete_conversation',
    'dev_feedback.create_dev_feedback',
    'dev_feedback.reply_dev_feedback',
})

# ---------- 装饰器 ----------
def login_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not get_current_user_id():
            return jsonify({"error": "unauthorized"}), 401
        with db() as conn:
            user = load_current_user(conn)
            if not user:
                session.clear()
                return jsonify({"error": "unauthorized"}), 401
            import health_sso
            g.read_only = (health_sso.enabled()
                           and user['id'] in health_sso.config()['viewers'].values())
            if g.read_only:
                is_allowed_read = (
                    request.method in {'GET', 'HEAD'}
                    and request.endpoint in VIEWER_READ_ENDPOINTS
                )
                is_allowed_self = request.endpoint in VIEWER_SELF_INTERACTION_ENDPOINTS
                if not (is_allowed_read or is_allowed_self):
                    return jsonify(error='read_only_account'), 403
            g.current_user = user
            g.owner_id = get_owner_student_id(user)
        return fn(*args, **kwargs)
    return wrapper


def student_only(fn):
    """仅学生本人可调用 (家长不行). 用于修改计划等操作."""
    @wraps(fn)
    @login_required
    def wrapper(*args, **kwargs):
        if g.current_user["role"] != "student":
            return jsonify({"error": "student_only"}), 403
        return fn(*args, **kwargs)
    return wrapper


HEALTH_TOKEN_MAX_AGE_SECONDS = 8 * 3600


def issue_health_token(cfg):
    return _get_serializer().dumps({'uid':cfg['user_id'], 'provider':'health',
        'health_subject':cfg['subject'], 'health_issuer':cfg['issuer']})


def verify_health_token(token):
    import health_sso
    try:
        cfg = health_sso.config()
        data = _get_serializer().loads(token, max_age=HEALTH_TOKEN_MAX_AGE_SECONDS)
        if not isinstance(data, dict):
            return None
        cfg = health_sso.identity_config(cfg, data.get('health_subject'))
        if (isinstance(data, dict) and type(data.get('uid')) is int
                and data.get('uid') == cfg['user_id'] and data.get('provider') == 'health'
                and data.get('health_subject') == cfg['subject'] and data.get('health_issuer') == cfg['issuer']):
            return cfg['user_id']
    except (BadSignature, SignatureExpired, ValueError):
        return None
    return None


def review_demo_config() -> dict | None:
    """App Store 审核专用隔离演示账号配置（未配置或与真实绑定账号冲突时 fail-closed 返回 None）."""
    username = (os.environ.get("EDU_REVIEW_DEMO_USERNAME") or "").strip().lower()
    pw_hash = (os.environ.get("EDU_REVIEW_DEMO_PASSWORD_HASH") or "").strip()
    raw_uid = (os.environ.get("EDU_REVIEW_DEMO_USER_ID") or "").strip()
    if not username or not pw_hash or not raw_uid.isdigit():
        return None
    demo_uid = int(raw_uid)
    if demo_uid <= 0:
        return None
    import health_sso
    if health_sso.enabled():
        try:
            hcfg = health_sso.config()
        except ValueError:
            return None
        if demo_uid == hcfg["user_id"] or demo_uid in hcfg["viewers"].values():
            return None
    return {"username": username, "password_hash": pw_hash, "user_id": demo_uid}


def issue_review_demo_token(user_id: int) -> str:
    return _get_serializer().dumps({"uid": user_id, "provider": "review_demo"})


def verify_review_demo_token(token: str) -> int | None:
    cfg = review_demo_config()
    if not cfg:
        return None
    try:
        data = _get_serializer().loads(token, max_age=HEALTH_TOKEN_MAX_AGE_SECONDS)
        if (isinstance(data, dict) and type(data.get("uid")) is int
                and data.get("uid") == cfg["user_id"]
                and data.get("provider") == "review_demo"):
            return cfg["user_id"]
    except (BadSignature, SignatureExpired, ValueError):
        return None
    return None


def is_review_demo_username(username: object) -> bool:
    cfg = review_demo_config()
    if not cfg or not isinstance(username, str):
        return False
    return hmac.compare_digest(username.strip().lower(), cfg["username"])


def get_health_session_expires_at() -> int | None:
    """返回当前已认证 Health SSO 会话或原生 Bearer Token 的精确过期时间戳（秒），不含任何敏感信息."""
    import health_sso
    if not health_sso.enabled():
        return None
    token = _extract_bearer_token()
    if token:
        if verify_health_token(token) is None and verify_review_demo_token(token) is None:
            return None
        try:
            _, issued_at = _get_serializer().loads(
                token, max_age=HEALTH_TOKEN_MAX_AGE_SECONDS, return_timestamp=True
            )
            return int(issued_at.timestamp()) + HEALTH_TOKEN_MAX_AGE_SECONDS
        except (BadSignature, SignatureExpired, ValueError):
            return None
    if health_sso.session_user(session) is None:
        return None
    expires = session.get('health_expires_at')
    return expires if type(expires) is int else None
