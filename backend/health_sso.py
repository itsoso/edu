"""Health login proofs; browser redirect and transient native credential relay."""
import base64
import hashlib
import hmac
import json
import os
import re
import threading
import time
import secrets
import httpx
from urllib.parse import urlsplit

STATE_RE = re.compile(r'[A-Za-z0-9_-]{43}\Z')
COOKIE = '__Host-edu-health-flow'


def enabled():
    return os.environ.get('EDU_HEALTH_SSO_ENABLED', '0') == '1'


def config():
    def origin(name):
        value = os.environ.get(name, '')
        parsed = urlsplit(value)
        if (parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password
                or parsed.path or parsed.query or parsed.fragment or parsed.port not in (None, 443)
                or value != 'https://' + parsed.netloc):
            raise ValueError('invalid_sso_configuration')
        return value

    secret = os.environ.get('EDU_HEALTH_SSO_SECRET', '')
    subject = os.environ.get('EDU_HEALTH_SSO_SUBJECT', '')
    uid = int(os.environ.get('EDU_HEALTH_SSO_USER_ID', '0'))
    if not enabled() or len(secret) < 32 or not re.fullmatch(r'[1-9][0-9]*', subject) or uid <= 0:
        raise ValueError('invalid_sso_configuration')
    viewers = json.loads(os.environ.get('EDU_HEALTH_SSO_VIEWERS', '{}'))
    if (not isinstance(viewers, dict) or subject in viewers
            or any(not re.fullmatch(r'[1-9][0-9]*', k) or type(v) is not int or v <= 0
                   for k, v in viewers.items())):
        raise ValueError('invalid_sso_configuration')
    return dict(secret=secret, subject=subject, user_id=uid, viewers=viewers,
                issuer=origin('EDU_HEALTH_SSO_ISSUER'), origin=origin('EDU_HEALTH_SSO_ORIGIN'))


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def verify_ticket(ticket, cfg, *, native=False):
    if not isinstance(ticket, str) or len(ticket) > 2048 or not re.fullmatch(r'[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}', ticket):
        raise ValueError('invalid_ticket')
    payload, signature = ticket.split('.')
    expected = base64.urlsafe_b64encode(hmac.new(cfg['secret'].encode(),
        (('edu-native-login-v1.' if native else 'edu-login-v1.') + payload).encode(), hashlib.sha256).digest()).decode().rstrip('=')
    if not hmac.compare_digest(signature, expected):
        raise ValueError('invalid_ticket')
    claims = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
    if not isinstance(claims, dict) or set(claims) != {'v','purpose','iss','aud','sub','state','iat','exp'}:
        raise ValueError('invalid_ticket')
    now = int(time.time())
    if (type(claims['v']) is not int or claims['v'] != 1
            or claims['purpose'] != ('edu-native-login' if native else 'edu-browser-login') or claims['iss'] != cfg['issuer']
            or claims['aud'] != cfg['origin'] or (not isinstance(claims['sub'], str) or claims['sub'] not in {cfg['subject'], *cfg['viewers']})
            or not isinstance(claims['state'], str) or not STATE_RE.fullmatch(claims['state'])
            or type(claims['iat']) is not int or type(claims['exp']) is not int
            or not now - 60 <= claims['iat'] <= now + 5
            or not now < claims['exp'] <= claims['iat'] + 60):
        raise ValueError('invalid_ticket')
    return claims


def session_user(session):
    try:
        cfg = identity_config(config(), session.get('health_subject'))
    except ValueError:
        return None
    expires = session.get('health_expires_at')
    if (session.get('health_subject') != cfg['subject']
            or session.get('health_issuer') != cfg['issuer']
            or session.get('user_id') != cfg['user_id']
            or type(expires) is not int or expires <= int(time.time())):
        return None
    return cfg['user_id']


# Injectable transport only for deterministic tests; production uses verified HTTPS.
native_transport = None
_native_client_lock = threading.Lock()
_native_http_client: httpx.Client | None = None
_NATIVE_HTTP_LIMITS = httpx.Limits(
    max_connections=8,
    max_keepalive_connections=4,
    keepalive_expiry=60.0,
)
_NATIVE_RETRYABLE_STATUSES = frozenset({502, 503, 504})
_NATIVE_RETRYABLE_ERRORS = (
    httpx.ConnectError,
    httpx.ConnectTimeout,
    httpx.RemoteProtocolError,
)


def _get_pooled_native_client() -> httpx.Client:
    with _native_client_lock:
        global _native_http_client
        if _native_http_client is None or _native_http_client.is_closed:
            _native_http_client = httpx.Client(
                timeout=10.0,
                follow_redirects=False,
                trust_env=False,
                limits=_NATIVE_HTTP_LIMITS,
            )
        return _native_http_client


def _post_native(client: httpx.Client, url: str, *, allow_sleep: bool, **kwargs) -> httpx.Response:
    for attempt in range(2):
        try:
            resp = client.post(url, **kwargs)
            if resp.status_code in _NATIVE_RETRYABLE_STATUSES and attempt == 0:
                if allow_sleep:
                    time.sleep(0.3)
                continue
            return resp
        except _NATIVE_RETRYABLE_ERRORS:
            if attempt == 0:
                if allow_sleep:
                    time.sleep(0.3)
                continue
            raise
    raise httpx.ConnectError("upstream_retry_exhausted")


class NativeLoginError(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


def native_identity(username, password):
    try:
        cfg = config()
    except ValueError:
        raise NativeLoginError(503, 'health_sso_not_configured') from None
    if (not isinstance(username, str) or not isinstance(password, str)
            or not username.strip() or not password or len(username) > 320 or len(password) > 1024):
        raise NativeLoginError(400, 'invalid_credentials')
    state = secrets.token_urlsafe(32)
    ephemeral_client: httpx.Client | None = None
    try:
        if native_transport is not None:
            ephemeral_client = httpx.Client(
                timeout=10.0,
                follow_redirects=False,
                trust_env=False,
                transport=native_transport,
            )
            client = ephemeral_client
            allow_sleep = False
        else:
            client = _get_pooled_native_client()
            allow_sleep = os.environ.get('EDU_TEST_MODE') != '1'

        response = _post_native(
            client,
            cfg['issuer'] + '/api/v1/auth/login/json',
            allow_sleep=allow_sleep,
            json={'username': username.strip(), 'password': password},
        )
        _check_upstream(response)
        login = response.json()
        if not isinstance(login, dict) or not isinstance(login.get('user'), dict):
            raise ValueError('invalid_upstream')
        identity = login['user'].get('id')
        if type(identity) is not int:
            raise NativeLoginError(403, 'health_account_not_linked')
        try:
            cfg = identity_config(cfg, str(identity))
        except ValueError:
            raise NativeLoginError(403, 'health_account_not_linked') from None
        token = login.get('access_token')
        if not isinstance(token, str) or not token or len(token) > 16384:
            raise ValueError('invalid_upstream')
        response = _post_native(
            client,
            cfg['issuer'] + '/api/v1/auth/sso/edu/native',
            allow_sleep=allow_sleep,
            headers={'Authorization': 'Bearer ' + token},
            json={'state': state, 'expected_user_id': identity},
        )
        _check_upstream(response)
        proof = response.json()
        if not isinstance(proof, dict):
            raise ValueError('invalid_upstream')
        claims = verify_ticket(proof.get('ticket'), cfg, native=True)
        if claims['state'] != state or claims['sub'] != str(identity):
            raise ValueError('invalid_upstream')
        return cfg
    except (httpx.HTTPError, ValueError, UnicodeError):
        raise NativeLoginError(503, 'health_login_unavailable') from None
    finally:
        if ephemeral_client is not None:
            ephemeral_client.close()


def _check_upstream(response):
    if response.status_code in (401, 403, 429):
        code = {401:'invalid_credentials', 403:'health_account_not_allowed',429:'health_login_rate_limited'}[response.status_code]
        raise NativeLoginError(response.status_code, code)
    if response.status_code != 200 or len(response.content) > 65536:
        raise NativeLoginError(503, 'health_login_unavailable')


def identity_config(cfg, subject):
    """Resolve an explicit identity; extra identities must be parents of the owner."""
    if subject == cfg['subject']:
        return cfg
    if not isinstance(subject, str) or subject not in cfg['viewers']:
        raise ValueError('health_account_not_linked')
    from db import db
    uid = cfg['viewers'][subject]
    with db() as conn:
        row = conn.execute('SELECT role, student_id FROM users WHERE id=?', (uid,)).fetchone()
        owner = conn.execute('SELECT role FROM users WHERE id=?', (cfg['user_id'],)).fetchone()
    if (not row or row['role'] != 'parent' or row['student_id'] != cfg['user_id']
            or not owner or owner['role'] != 'student'):
        raise ValueError('health_account_not_linked')
    return {**cfg, 'subject': subject, 'user_id': uid}
