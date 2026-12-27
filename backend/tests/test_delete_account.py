"""DELETE /api/auth/me 测试."""


def test_delete_me_requires_password(client, helpers):
    helpers.register_student(client, username="alice", password="alice1234")

    # 空 body 不应删除
    resp = client.delete("/api/auth/me", json={})
    assert resp.status_code == 401
    assert resp.get_json()["error"] == "wrong_password"

    # 错密码不应删除
    resp = client.delete("/api/auth/me", json={"password": "wrong"})
    assert resp.status_code == 401

    # 账号还能登录
    assert client.get("/api/auth/me").get_json()["user"] is not None


def test_delete_me_success(client, helpers):
    alice = helpers.register_student(client, username="alice", password="alice1234")
    # alice 建点数据
    client.post("/api/exams", json={"exam_name": "x", "scores": {"数学": 100}})
    client.post("/api/mistakes", json={"subject": "数学", "reason": "计算错"})

    # 删除账号
    resp = client.delete("/api/auth/me", json={"password": "alice1234"})
    assert resp.status_code == 200
    assert resp.get_json() == {"ok": True}

    # session 应该被清掉
    me = client.get("/api/auth/me").get_json()
    assert me["user"] is None

    # 无法用原密码重新登录 (账号不存在)
    resp = helpers.login(client, "alice", "alice1234")
    assert resp.status_code == 401


def test_delete_requires_login(client):
    resp = client.delete("/api/auth/me", json={"password": "whatever"})
    assert resp.status_code == 401


def test_delete_student_orphans_parent(client, helpers):
    """删学生后, 绑定该学生的家长 student_id 应变 NULL (因为 ON DELETE SET NULL)."""
    alice = helpers.register_student(client, username="alice", password="alice1234")
    code = alice["join_code"]
    helpers.logout(client)

    helpers.register_parent(client, join_code=code, username="alice_mom")
    helpers.logout(client)

    # alice 删自己账号
    helpers.login(client, "alice", "alice1234")
    resp = client.delete("/api/auth/me", json={"password": "alice1234"})
    assert resp.status_code == 200

    # mom 还能登录, 但 bound_student 应该为 None
    helpers.login(client, "alice_mom", "mom12345")
    me = client.get("/api/auth/me").get_json()
    assert me["user"]["username"] == "alice_mom"
    assert me["user"]["student_id"] is None
    assert "bound_student" not in me or me.get("bound_student") is None


def test_delete_me_purges_uploaded_files_on_disk_without_affecting_other_users(client, helpers, tmp_path, monkeypatch):
    """注销账号必须同步清理磁盘上的试卷、作文、日记媒体与错题原图，且绝不误删其他用户文件。"""
    import constants
    from db import db

    essay_dir = tmp_path / "essays"
    journal_dir = tmp_path / "journal"
    essay_dir.mkdir()
    journal_dir.mkdir()
    monkeypatch.setattr(constants, "ESSAY_UPLOAD_DIR", essay_dir)
    monkeypatch.setattr(constants, "JOURNAL_UPLOAD_DIR", journal_dir)

    alice = helpers.register_student(client, username="alice", password="alice1234")
    aid = alice["id"]
    # 创建 alice 的 4 类磁盘文件
    (constants.UPLOAD_DIR / str(aid)).mkdir(parents=True, exist_ok=True)
    alice_exam = constants.UPLOAD_DIR / str(aid) / "exam1.jpg"
    alice_exam.write_bytes(b"exam")
    (essay_dir / str(aid)).mkdir(parents=True, exist_ok=True)
    alice_essay = essay_dir / str(aid) / "essay1.jpg"
    alice_essay.write_bytes(b"essay")
    (journal_dir / str(aid)).mkdir(parents=True, exist_ok=True)
    alice_journal = journal_dir / str(aid) / "clip.mp4"
    alice_journal.write_bytes(b"video")
    (constants.UPLOAD_DIR / "mistakes" / str(aid)).mkdir(parents=True, exist_ok=True)
    alice_mistake = constants.UPLOAD_DIR / "mistakes" / str(aid) / "m1.jpg"
    alice_mistake.write_bytes(b"mistake")

    with db() as conn:
        conn.execute(
            """INSERT INTO mistakes (owner_user_id, subject, reason, image_path)
               VALUES (?, '数学', '计算错', ?)""",
            (aid, f"mistakes/{aid}/m1.jpg"),
        )

    # 再建一个 bob 的文件确保不被误删
    helpers.logout(client)
    bob = helpers.register_student(client, username="bob", password="bob12345", name="Bob")
    bid = bob["id"]
    (constants.UPLOAD_DIR / str(bid)).mkdir(parents=True, exist_ok=True)
    bob_exam = constants.UPLOAD_DIR / str(bid) / "bob_exam.jpg"
    bob_exam.write_bytes(b"bob")

    helpers.logout(client)
    helpers.login(client, "alice", "alice1234")
    resp = client.delete("/api/auth/me", json={"password": "alice1234"})
    assert resp.status_code == 200

    assert not alice_exam.exists()
    assert not alice_essay.exists()
    assert not alice_journal.exists()
    assert not alice_mistake.exists()
    assert bob_exam.exists()

