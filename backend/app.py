"""Flask backend for 教育模块 (edu) — 多租户版本.

App 工厂, 负责:
- 基础配置 (secret key, cookie, CORS, body size)
- 初始化 SQLite schema (CREATE TABLE IF NOT EXISTS, 幂等)
- 注册所有业务 blueprints
- 启动后台清理 daemon

业务端点按域拆在 routes/ 目录下, 每个 blueprint 一个文件.
"""
from datetime import timedelta
import logging
import os

from flask import Flask, request, jsonify
from flask_cors import CORS
from werkzeug.exceptions import HTTPException

# 生产环境 gunicorn 把 stdout/stderr 捕获到 /var/log/edu/backend.{log,err}
# 这里统一配 basicConfig 让各模块的 logger 都能输出到那里
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)

from db import init_db
from auth import get_secret_key
from constants import MAX_UPLOAD_BYTES
from cleanup import start_cleanup_daemon

from routes.auth_routes import bp as auth_bp
from routes.health_sso import bp as health_sso_bp
from routes.exams import bp as exams_bp
from routes.tasks import bp as tasks_bp
from routes.mistakes import bp as mistakes_bp
from routes.uploads import bp as uploads_bp
from routes.practice import bp as practice_bp
from routes.reports import bp as reports_bp
from routes.content import bp as content_bp
from routes.admin_stats import bp as admin_stats_bp
from routes.reflections import bp as reflections_bp
from routes.goals import bp as goals_bp
from routes.journal_media import bp as journal_media_bp
from routes.essays import bp as essays_bp
from routes.signals import bp as signals_bp
from routes.profile import bp as profile_bp
from routes.agent import bp as agent_bp
from routes.feynman import bp as feynman_bp
from routes.reflector import bp as reflector_bp
from routes.curator import bp as curator_bp
from routes.coach import bp as coach_bp
from routes.guardian import bp as guardian_bp
from routes.schedule import bp as schedule_bp
from routes.assignments import bp as assignments_bp
from routes.user_export import bp as user_export_bp
from routes.desk import bp as desk_bp
from routes.agent_chat import bp as agent_chat_bp
from routes.dev_feedback import bp as dev_feedback_bp, HUB_ADMIN_WRITE_ENDPOINTS


def create_app() -> Flask:
    # 任何启动路径 (flask dev / gunicorn / server.py) 都确保 schema 最新.
    # CREATE TABLE IF NOT EXISTS 是幂等的.
    init_db()

    app = Flask(__name__)
    # 全局 body 上限覆盖视频上传 (25MB). 各端点有自己的细粒度检查.
    app.config["MAX_CONTENT_LENGTH"] = 25 * 1024 * 1024
    app.config["SECRET_KEY"] = get_secret_key()
    app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
    app.config["SESSION_COOKIE_HTTPONLY"] = True
    # Health SSO 浏览器会话最长 8 小时，开启持久化 Cookie 避免重启浏览器/切换标签页后丢失
    app.config["PERMANENT_SESSION_LIFETIME"] = timedelta(hours=8)

    import health_sso
    if health_sso.enabled():
        app.config["SESSION_COOKIE_SECURE"] = True
        app.config["PREFERRED_URL_SCHEME"] = "https"
        # SSO browser traffic is same-origin; native clients do not require CORS.
    elif os.environ.get("EDU_ENV") == "prod":
        app.config["SESSION_COOKIE_SECURE"] = True
        app.config["PREFERRED_URL_SCHEME"] = "https"
        # 生产环境由 nginx 统一域名, 同源无需 CORS 白名单
        CORS(app, supports_credentials=True)
    else:
        CORS(
            app,
            supports_credentials=True,
            origins=["http://127.0.0.1:5173", "http://localhost:5173"],
        )

    @app.before_request
    def require_health_write_origin():
        if not health_sso.enabled() or request.method not in {'POST', 'PUT', 'PATCH', 'DELETE'}:
            return None
        # Callback has its own Health-origin + signed flow proof. Legacy credential
        # endpoints only return 409 and never perform their old action in SSO mode.
        if request.endpoint in {'health_sso.callback', 'auth.login', 'auth.token_login',
                                'auth.register', 'auth.token_register', 'auth.delete_me',
                                'desk.pair_camera'}:
            return None
        # Ephemeral desk camera token is only accepted on registered camera write endpoints.
        cam_token = request.headers.get('X-Desk-Camera-Token', '').strip()
        if cam_token:
            from routes.desk import DESK_CAMERA_TOKEN_WRITE_ENDPOINTS
            if request.endpoint in DESK_CAMERA_TOKEN_WRITE_ENDPOINTS:
                from desk_store import desk_store
                sid = (request.view_args or {}).get('session_id', '')
                if sid and desk_store.verify_camera_token(sid, cam_token) is not None:
                    return None
        # Trusted overhead lamp camera device token is only accepted on auto-connect.
        dev_token = request.headers.get('X-Desk-Device-Token', '').strip()
        if dev_token and request.endpoint == 'desk.auto_connect_camera':
            return None
        # A verified native Health token (or isolated review demo token) is explicit authorization, not ambient cookies.
        from auth import _extract_bearer_token, verify_health_token, verify_review_demo_token
        token = _extract_bearer_token()
        if token and (verify_health_token(token) is not None or verify_review_demo_token(token) is not None):
            return None
        # Dedicated static high-entropy reva-hub admin token is accepted only on admin dev-feedback write endpoints.
        if token and request.endpoint in HUB_ADMIN_WRITE_ENDPOINTS:
            from dev_feedback_service import verify_hub_admin_token
            if verify_hub_admin_token(token):
                return None
        try:
            origin = health_sso.config()['origin']
        except ValueError:
            return jsonify(error='health_sso_not_configured'), 503
        if request.headers.get('Origin') != origin:
            return jsonify(error='invalid_request_origin'), 403
        return None

    @app.after_request
    def add_security_headers(response):
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
        response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
        return response

    @app.errorhandler(HTTPException)
    def handle_api_http_exception(exc: HTTPException):
        if request.path.startswith("/api/"):
            return jsonify({"error": exc.description or exc.name.lower()}), exc.code
        return exc

    # 注册 blueprints
    for bp in (auth_bp, health_sso_bp, exams_bp, tasks_bp, mistakes_bp,
               uploads_bp, practice_bp, reports_bp, content_bp,
               admin_stats_bp, reflections_bp, goals_bp, journal_media_bp,
               essays_bp, signals_bp, profile_bp, agent_bp, feynman_bp,
               reflector_bp, curator_bp, coach_bp, guardian_bp, schedule_bp,
               assignments_bp, user_export_bp, desk_bp,
               agent_chat_bp, dev_feedback_bp):
        app.register_blueprint(bp)

    # 启动后台清理 daemon (30 天前的试卷原图). 幂等, 多 worker 每个进程自己起.
    start_cleanup_daemon()

    return app


# gunicorn / flask dev / server.py 都 import 这个模块级别的 app
app = create_app()


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5060, debug=True)
