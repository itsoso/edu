import base64
import hashlib
import hmac
import json
import time
from urllib.parse import parse_qs, urlsplit

import pytest

SECRET = 'synthetic-edu-health-secret-at-least-32-bytes'
EDU = 'https://edu.example.test'
HEALTH = 'https://health.example.test'


def ticket(request_state, **changes):
    now = int(time.time())
    claims = dict(v=1, purpose='edu-browser-login', iss=HEALTH, aud=EDU,
                  sub='7', state=request_state, iat=now, exp=now + 60)
    claims.update(changes)
    encode = lambda b: base64.urlsafe_b64encode(b).decode().rstrip('=')
    payload = encode(json.dumps(claims).encode())
    signature = encode(hmac.new(SECRET.encode(), ('edu-login-v1.' + payload).encode(), hashlib.sha256).digest())
    return payload + '.' + signature


@pytest.fixture
def configured(client, helpers, monkeypatch):
    user = helpers.register_student(client)
    helpers.logout(client)
    for key, value in dict(EDU_HEALTH_SSO_ENABLED='1', EDU_HEALTH_SSO_SECRET=SECRET,
                           EDU_HEALTH_SSO_ISSUER=HEALTH, EDU_HEALTH_SSO_ORIGIN=EDU,
                           EDU_HEALTH_SSO_SUBJECT='7', EDU_HEALTH_SSO_USER_ID=str(user['id'])).items():
        monkeypatch.setenv(key, value)
    return client, user


def begin(client):
    response = client.get('/api/auth/health/start', base_url=EDU)
    assert response.status_code == 302
    assert response.location.startswith(HEALTH + '/connect/edu?state=')
    assert 'Secure' in response.headers['Set-Cookie']
    assert 'SameSite=None' in response.headers['Set-Cookie']
    return parse_qs(urlsplit(response.location).query)['state'][0]


def complete(client, proof):
    return client.post('/api/auth/health/callback', data={'ticket': proof},
                       headers={'Origin': HEALTH}, base_url=EDU)


def test_sso_preserves_existing_user_and_consumes_once(configured):
    client, user = configured
    from db import db
    with db() as conn:
        conn.execute("INSERT INTO courses (owner_user_id,child_name,course_name,weekday,start_time,end_time) VALUES (?,?,?,?,?,?)",
                     (user['id'], 'Synthetic child', 'Existing class', 6, '10:00', '11:30'))
    state = begin(client)
    proof = ticket(state)
    response = complete(client, proof)
    assert response.status_code == 303
    assert response.location == '/'
    assert response.headers['Cache-Control'] == 'no-store'
    assert client.get('/api/auth/me', base_url=EDU).json['user']['id'] == user['id']
    assert complete(client, proof).status_code == 400
    courses = client.get('/api/schedule/courses', base_url=EDU).json
    assert [(c['course_name'], c['start_time'], c['end_time']) for c in courses] == [('Existing class', '10:00', '11:30')]


@pytest.mark.parametrize('changes', [dict(sub='8'), dict(aud='https://evil.test'),
    dict(iss='https://evil.test'), dict(purpose='kbase-browser-login'), dict(v=2),
    dict(exp=0), dict(iat=int(time.time()) + 120), dict(exp=int(time.time()) + 3600),
    dict(iat=True), dict(state='x'*43)])
def test_invalid_claims_fail_closed(configured, changes):
    client, _ = configured
    state = begin(client)
    assert complete(client, ticket(state, **changes)).status_code == 400
    assert client.get('/api/auth/me', base_url=EDU).json['user'] is None


def test_ticket_needs_same_browser_and_signature(configured):
    client, _ = configured
    state = begin(client)
    assert complete(client, ticket(state) + 'x').status_code == 400
    other = client.application.test_client()
    assert complete(other, ticket(state)).status_code == 400
    assert complete(client, ticket(state)).status_code == 303


def test_cross_origin_callback_and_duplicate_fields_rejected(configured):
    client, _ = configured
    state = begin(client)
    assert client.post('/api/auth/health/callback', data={'ticket': ticket(state)},
                       base_url=EDU, headers={'Origin':'https://evil.test'}).status_code == 400
    from werkzeug.datastructures import MultiDict
    assert client.post('/api/auth/health/callback', data=MultiDict([('ticket',ticket(state)),('ticket',ticket(state))]),
                       base_url=EDU, headers={'Origin':HEALTH}).status_code == 400


def test_local_login_registration_and_old_sessions_disabled(configured):
    client, user = configured
    for route in ['login','register','token-register']:
        assert client.post('/api/auth/' + route, json={'username':'alice','password':'alice1234'}).status_code == 409
    with client.session_transaction(base_url=EDU) as session:
        session['user_id'] = user['id']
    assert client.get('/api/auth/me', base_url=EDU).json['user'] is None
    from auth import issue_token
    assert client.get('/api/exams', base_url=EDU, headers={'Authorization':'Bearer ' + issue_token(user['id'])}).status_code == 401


def test_provider_disabled_and_bad_config(client, monkeypatch):
    assert client.get('/api/auth/provider').json == {'provider':'local'}
    assert client.get('/api/auth/health/start').status_code == 503
    monkeypatch.setenv('EDU_HEALTH_SSO_ENABLED','1')
    assert client.get('/api/auth/provider').json == {'provider':'health'}
    assert client.get('/api/auth/health/start').status_code == 503


def test_expired_pending_request(configured):
    client, _ = configured
    state = begin(client)
    from db import db
    with db() as conn:
        conn.execute('UPDATE health_sso_pending SET expires_at=0')
    assert complete(client, ticket(state)).status_code == 400


def test_deletion_requires_health_account_management(configured):
    client, _ = configured
    complete(client,ticket(begin(client)))
    assert client.delete('/api/auth/me',base_url=EDU,json={'password':'alice1234'}).status_code == 409


def test_health_issuer_wire_contract(configured):
    """Optional cross-repository integration; both real implementations, synthetic identity."""
    import os
    import subprocess
    issuer_root = os.environ.get('HEALTH_SSO_CONTRACT_ROOT')
    interpreter = os.environ.get('HEALTH_SSO_CONTRACT_PYTHON')
    if not issuer_root or not interpreter:
        pytest.skip('set HEALTH_SSO_CONTRACT_ROOT and HEALTH_SSO_CONTRACT_PYTHON for paired integration')
    client, user = configured
    state = begin(client)
    script = '''
import json,sys
from types import SimpleNamespace
from app.services import edu_sso
values=json.load(sys.stdin)
edu_sso.settings=SimpleNamespace(edu_sso_enabled=True,edu_sso_secret=values['secret'],
    edu_sso_owner_id=7,edu_sso_origin=values['origin'],edu_sso_issuer=values['issuer'])
user=SimpleNamespace(id=7,is_active=True,is_approved=True,is_managed=False)
print(json.dumps(edu_sso.issue_ticket(user,values['state'],7)))
'''
    result = subprocess.run([interpreter, '-c', script], cwd=issuer_root + '/backend',
                            input=json.dumps(dict(secret=SECRET,origin=EDU,issuer=HEALTH,state=state)),
                            text=True, capture_output=True, check=True, timeout=30)
    result = json.loads(result.stdout)
    assert result['callback_url'] == EDU + '/api/auth/health/callback'
    assert complete(client, result['ticket']).status_code == 303
    assert client.get('/api/auth/me',base_url=EDU).json['user']['id'] == user['id']
    assert complete(client, result['ticket']).status_code == 400


def test_health_session_expires_and_mapping_change_revokes(configured, monkeypatch):
    client, _ = configured
    assert complete(client, ticket(begin(client))).status_code == 303
    with client.session_transaction(base_url=EDU) as session:
        session['health_expires_at'] = 0
    assert client.get('/api/exams',base_url=EDU).status_code == 401
    assert complete(client, ticket(begin(client))).status_code == 303
    monkeypatch.setenv('EDU_HEALTH_SSO_SUBJECT','8')
    assert client.get('/api/exams',base_url=EDU).status_code == 401


def test_missing_user_does_not_create_or_claim_other_account(configured, monkeypatch):
    client, _ = configured
    monkeypatch.setenv('EDU_HEALTH_SSO_USER_ID','999999')
    assert client.get('/api/auth/health/start',base_url=EDU).status_code == 503


def test_logout_clears_health_session(configured):
    client, _ = configured
    assert complete(client, ticket(begin(client))).status_code == 303
    assert client.post('/api/auth/logout',base_url=EDU,headers={'Origin':EDU}).status_code == 200
    assert client.get('/api/exams',base_url=EDU).status_code == 401


def test_sso_writes_reject_untrusted_origin(configured):
    client, _ = configured
    assert complete(client,ticket(begin(client))).status_code == 303
    assert client.post('/api/auth/logout',base_url=EDU,headers={'Origin':'https://sibling.example.test'}).status_code == 403
    assert client.get('/api/exams',base_url=EDU).status_code == 200
    assert client.post('/api/auth/logout',base_url=EDU,headers={'Origin':EDU}).status_code == 200


def test_sso_app_does_not_allow_cross_origin_credentials(configured):
    from app import create_app
    app = create_app()
    response = app.test_client().get('/api/auth/provider',base_url=EDU,headers={'Origin':'https://sibling.example.test'})
    assert 'Access-Control-Allow-Origin' not in response.headers


def test_sso_allows_all_desk_camera_write_endpoints_with_valid_camera_token_and_rejects_invalid(configured, monkeypatch):
    """回归保护: 生产 SSO 模式下所有相机写端点 (live-frame / camera-telemetry / sheet-frame 等) 均须允许合法 X-Desk-Camera-Token，同时对伪造令牌严格 403."""
    import inspect
    from io import BytesIO
    from PIL import Image
    import routes.desk as desk_routes

    monkeypatch.setattr(desk_routes, '_run_t0_presolve_bg', lambda *a, **k: None)
    monkeypatch.setattr(desk_routes, '_run_draft_analyze_bg', lambda *a, **k: None)

    client, _ = configured
    assert complete(client, ticket(begin(client))).status_code == 303

    # 1. 反射校验: desk blueprint 下所有使用 _resolve_camera_or_student_session 的写端点都必须登记在白名单中
    app = client.application
    discovered_cam_write_endpoints = set()
    for rule in app.url_map.iter_rules():
        if not rule.endpoint.startswith('desk.'):
            continue
        if not (rule.methods & {'POST', 'PUT', 'PATCH', 'DELETE'}):
            continue
        fn = app.view_functions.get(rule.endpoint)
        if fn and '_resolve_camera_or_student_session' in inspect.getsource(fn):
            discovered_cam_write_endpoints.add(rule.endpoint)
    assert discovered_cam_write_endpoints == set(desk_routes.DESK_CAMERA_TOKEN_WRITE_ENDPOINTS)

    # 2. 实际开会话并配对相机
    s_resp = client.post(
        '/api/desk/sessions',
        json={'experiment_mode': 'B_vision'},
        base_url=EDU,
        headers={'Origin': EDU},
    )
    assert s_resp.status_code == 201
    sess = s_resp.get_json()
    sid = sess['session_id']
    pair_resp = client.post('/api/desk/pair', json={'code': sess['pair_code']}, base_url=EDU)
    assert pair_resp.status_code == 200
    cam_token = pair_resp.get_json()['camera_token']

    buf = BytesIO()
    Image.new('RGB', (64, 64), color=(240, 240, 240)).save(buf, format='JPEG')
    jpg = buf.getvalue()

    # 3. 合法 X-Desk-Camera-Token 且无 Origin 时，所有新增/既有相机写端点均不得返回 403
    cam_client = app.test_client()
    cam_headers = {'X-Desk-Camera-Token': cam_token}
    assert cam_client.post(
        f'/api/desk/sessions/{sid}/live-frame',
        data={'file': (BytesIO(jpg), 'live.jpg')},
        content_type='multipart/form-data',
        base_url=EDU,
        headers=cam_headers,
    ).status_code == 200
    assert cam_client.post(
        f'/api/desk/sessions/{sid}/camera-telemetry',
        json={'battery_pct': 88, 'charging': True, 'thermal': 'nominal'},
        base_url=EDU,
        headers=cam_headers,
    ).status_code == 200
    assert cam_client.post(
        f'/api/desk/sessions/{sid}/sheet-frame',
        data={'file': (BytesIO(jpg), 'sheet.jpg')},
        content_type='multipart/form-data',
        base_url=EDU,
        headers=cam_headers,
    ).status_code == 200
    assert cam_client.post(
        f'/api/desk/sessions/{sid}/preview-frame',
        data={'file': (BytesIO(jpg), 'preview.jpg')},
        content_type='multipart/form-data',
        base_url=EDU,
        headers=cam_headers,
    ).status_code == 200
    assert cam_client.post(
        f'/api/desk/sessions/{sid}/clean-frame',
        data={'file': (BytesIO(jpg), 'clean.jpg')},
        content_type='multipart/form-data',
        base_url=EDU,
        headers=cam_headers,
    ).status_code == 202
    assert cam_client.post(
        f'/api/desk/sessions/{sid}/draft-frame',
        data={'file': (BytesIO(jpg), 'draft.jpg')},
        content_type='multipart/form-data',
        base_url=EDU,
        headers=cam_headers,
    ).status_code == 200
    assert cam_client.post(
        f'/api/desk/sessions/{sid}/observe',
        json={'event': 'visible'},
        base_url=EDU,
        headers=cam_headers,
    ).status_code == 200
    assert cam_client.post(
        f'/api/desk/sessions/{sid}/camera/bind',
        json={'device_name': '测试机位', 'client_type': 'ios-app'},
        base_url=EDU,
        headers=cam_headers,
    ).status_code == 201
    cam_cfg_resp = cam_client.post(
        f'/api/desk/sessions/{sid}/camera-settings',
        json={'rotation': 270, 'live_view': True},
        base_url=EDU,
        headers=cam_headers,
    )
    assert cam_cfg_resp.status_code == 200
    assert cam_cfg_resp.get_json()['camera_settings']['rotation'] == 270
    assert cam_cfg_resp.get_json()['camera_settings']['live_view'] is False

    # 4. 伪造或缺失相机令牌且无 Origin 时，依然 fail-closed 返回 403
    for bad_headers in ({}, {'X-Desk-Camera-Token': 'forged-token'}):
        assert cam_client.post(
            f'/api/desk/sessions/{sid}/live-frame',
            data={'file': (BytesIO(jpg), 'live.jpg')},
            content_type='multipart/form-data',
            base_url=EDU,
            headers=bad_headers,
        ).status_code == 403
        assert cam_client.post(
            f'/api/desk/sessions/{sid}/camera-telemetry',
            json={'battery_pct': 50},
            base_url=EDU,
            headers=bad_headers,
        ).status_code == 403
        assert cam_client.post(
            f'/api/desk/sessions/{sid}/camera-settings',
            json={'rotation': 90},
            base_url=EDU,
            headers=bad_headers,
        ).status_code == 403


def test_sso_preserves_safe_next_path_and_sets_persistent_session(configured):
    client, _ = configured
    start = client.get('/api/auth/health/start?next=%2Fdesk%3Ftab%3Dlive', base_url=EDU)
    assert start.status_code == 302
    state = parse_qs(urlsplit(start.location).query)['state'][0]
    response = complete(client, ticket(state))
    assert response.status_code == 303
    assert response.location == '/desk?tab=live'
    cookies = response.headers.getlist('Set-Cookie')
    session_cookie = next(c for c in cookies if c.startswith('session='))
    assert 'Max-Age=28800' in session_cookie or 'Expires=' in session_cookie


@pytest.mark.parametrize('unsafe_next', [
    '//evil.test/steal',
    'https://evil.test/steal',
    '/login?sso_error=retry',
    '/register',
    '/api/auth/logout',
    '/\\evil.test',
    '/' + 'a' * 200,
])
def test_sso_rejects_unsafe_next_paths(configured, unsafe_next):
    client, _ = configured
    start = client.get('/api/auth/health/start', query_string={'next': unsafe_next}, base_url=EDU)
    assert start.status_code == 302
    state = parse_qs(urlsplit(start.location).query)['state'][0]
    response = complete(client, ticket(state))
    assert response.status_code == 303
    assert response.location == '/'


def test_sso_browser_html_callback_error_redirects_cleanly_without_mutating_session(configured):
    client, user = configured
    state = begin(client)
    proof = ticket(state)
    # First submission succeeds and creates a valid session
    first = client.post(
        '/api/auth/health/callback',
        data={'ticket': proof},
        headers={'Origin': HEALTH, 'Accept': 'text/html,application/xhtml+xml'},
        base_url=EDU,
    )
    assert first.status_code == 303
    assert first.location == '/'
    # Duplicate browser submission redirects to /login?sso_error=retry instead of raw JSON 400
    # and never clears the already-valid session
    dup = client.post(
        '/api/auth/health/callback',
        data={'ticket': proof},
        headers={'Origin': HEALTH, 'Accept': 'text/html,application/xhtml+xml'},
        base_url=EDU,
    )
    assert dup.status_code == 303
    assert dup.location == '/login?sso_error=retry'
    assert client.get('/api/auth/me', base_url=EDU).json['user']['id'] == user['id']

    # Unauthenticated browser hitting expired/replayed callback gets friendly redirect and NO session
    other = client.application.test_client()
    other_state = begin(other)
    from db import db
    with db() as conn:
        conn.execute('UPDATE health_sso_pending SET expires_at=0')
    expired = other.post(
        '/api/auth/health/callback',
        data={'ticket': ticket(other_state)},
        headers={'Origin': HEALTH, 'Accept': 'text/html'},
        base_url=EDU,
    )
    assert expired.status_code == 303
    assert expired.location == '/login?sso_error=retry'
    assert other.get('/api/auth/me', base_url=EDU).json['user'] is None

    # Invalid Origin STILL returns 400 even for HTML Accept and does not clear flow cookie
    other_state2 = begin(other)
    bad_origin = other.post(
        '/api/auth/health/callback',
        data={'ticket': ticket(other_state2)},
        headers={'Origin': 'https://evil.test', 'Accept': 'text/html'},
        base_url=EDU,
    )
    assert bad_origin.status_code == 400
    assert complete(other, ticket(other_state2)).status_code == 303


def test_sso_tolerates_minor_clock_skew(configured):
    client, _ = configured
    state = begin(client)
    now = int(time.time())
    assert complete(client, ticket(state, iat=now + 2, exp=now + 60)).status_code == 303


def test_init_db_concurrent_migration_is_idempotent(tmp_path, monkeypatch):
    """回归保护: 多 Gunicorn worker 并发调用 init_db 加列时不得因 duplicate column name 崩溃."""
    import sqlite3
    from concurrent.futures import ThreadPoolExecutor
    import db as db_mod

    db_file = tmp_path / "concurrent.db"
    monkeypatch.setattr(db_mod, "DB_PATH", db_file)
    # 先创建缺 next_path 列的旧版 health_sso_pending 表
    conn = sqlite3.connect(db_file)
    conn.execute(
        "CREATE TABLE health_sso_pending ("
        "state_hash TEXT PRIMARY KEY, browser_hash TEXT NOT NULL, expires_at INTEGER NOT NULL)"
    )
    conn.commit()
    conn.close()

    with ThreadPoolExecutor(max_workers=6) as pool:
        futures = [pool.submit(db_mod.init_db) for _ in range(6)]
        for f in futures:
            f.result()

    with db_mod.db() as verify_conn:
        assert db_mod._column_exists(verify_conn, "health_sso_pending", "next_path")
        # 重复调用 _add_column_if_missing 也必须幂等返回 False
        assert db_mod._add_column_if_missing(
            verify_conn, "health_sso_pending", "next_path", "TEXT NOT NULL DEFAULT '/'"
        ) is False


def test_auth_me_exposes_health_session_metadata_and_no_store(configured):
    client, user = configured
    anon = client.get('/api/auth/me', base_url=EDU)
    assert anon.headers['Cache-Control'] == 'no-store'
    assert anon.json == {'user': None, 'auth_provider': 'health'}

    now = int(time.time())
    assert complete(client, ticket(begin(client))).status_code == 303
    me = client.get('/api/auth/me', base_url=EDU)
    assert me.headers['Cache-Control'] == 'no-store'
    assert me.json['user']['id'] == user['id']
    assert me.json['auth_provider'] == 'health'
    assert me.json['health_issuer'] == HEALTH
    assert now + 8 * 3600 - 15 <= me.json['session_expires_at'] <= now + 8 * 3600 + 15


def test_review_demo_account_strictly_isolated_under_health_sso(client, helpers, monkeypatch):
    from werkzeug.security import generate_password_hash
    from db import db

    owner = helpers.register_student(client, username='real_owner', name='Real Student')
    helpers.logout(client)
    demo = helpers.register_student(client, username='appreview_demo', name='示例学生')
    helpers.logout(client)

    with db() as conn:
        conn.execute(
            "INSERT INTO exams (owner_user_id, exam_name, stage, total, sort_order) VALUES (?,?,?,?,?)",
            (owner['id'], 'Owner Private Exam', '初三上', 580, 1),
        )
        conn.execute(
            "INSERT INTO exams (owner_user_id, exam_name, stage, total, sort_order) VALUES (?,?,?,?,?)",
            (demo['id'], 'Demo Sample Exam', '初二下', 520, 1),
        )

    for key, value in dict(
        EDU_HEALTH_SSO_ENABLED='1',
        EDU_HEALTH_SSO_SECRET=SECRET,
        EDU_HEALTH_SSO_ISSUER=HEALTH,
        EDU_HEALTH_SSO_ORIGIN=EDU,
        EDU_HEALTH_SSO_SUBJECT='7',
        EDU_HEALTH_SSO_USER_ID=str(owner['id']),
        EDU_REVIEW_DEMO_USERNAME='appreview@executor.life',
        EDU_REVIEW_DEMO_PASSWORD_HASH=generate_password_hash('DemoPass!2026'),
        EDU_REVIEW_DEMO_USER_ID=str(demo['id']),
    ).items():
        monkeypatch.setenv(key, value)

    # Wrong password returns 401 and never touches upstream Health
    bad = client.post(
        '/api/auth/token-login',
        json={'username': 'appreview@executor.life', 'password': 'wrong'},
        base_url=EDU,
    )
    assert bad.status_code == 401
    assert bad.json['error'] == 'invalid_credentials'

    # Valid demo password returns isolated review_demo bearer token
    ok = client.post(
        '/api/auth/token-login',
        json={'username': '  AppReview@Executor.Life ', 'password': 'DemoPass!2026'},
        base_url=EDU,
    )
    assert ok.status_code == 200
    assert ok.headers['Cache-Control'] == 'no-store'
    assert ok.json['user']['id'] == demo['id']
    token = ok.json['token']
    headers = {'Authorization': f'Bearer {token}'}

    # Demo token resolves /api/auth/me with session expiry and sees ONLY demo's exams
    me = client.get('/api/auth/me', headers=headers, base_url=EDU)
    assert me.status_code == 200
    assert me.json['user']['id'] == demo['id']
    assert me.json['session_expires_at'] is not None

    exams = client.get('/api/exams', headers=headers, base_url=EDU).json
    assert [e['exam_name'] for e in exams] == ['Demo Sample Exam']

    # Demo token can perform native writes scoped strictly to demo account (no CSRF origin needed)
    created = client.post(
        '/api/exams',
        json={'exam_name': 'Demo New Exam', 'stage': '初二下', 'scores': {'数学': 112}},
        headers=headers,
        base_url=EDU,
    )
    assert created.status_code in (200, 201)

    # Fail-closed guard: if demo user ID ever collides with real owner ID, review demo disables itself
    monkeypatch.setenv('EDU_REVIEW_DEMO_USER_ID', str(owner['id']))
    blocked_me = client.get('/api/auth/me', headers=headers, base_url=EDU)
    assert blocked_me.json['user'] is None
