"""全量异步 AI 任务僵尸自愈与过期 SSO 清理单测."""
import time
from db import db
from cleanup import recover_stuck_jobs


def test_recover_stuck_jobs_heals_stale_rows_and_preserves_fresh_ones(client, helpers):
    user = helpers.register_student(client, username="zombie_kid")
    uid = user["id"]
    stale_ts = "2020-01-01 00:00:00"
    now = int(time.time())

    with db() as conn:
        # 1. 陈旧僵尸任务（应全部自愈为 failed）
        conn.execute(
            "INSERT INTO essays (owner_user_id, title, content, source_type, status, created_at, updated_at) "
            "VALUES (?, '旧作文', 'abc', 'text', 'analyzing', ?, ?)",
            (uid, stale_ts, stale_ts),
        )
        conn.execute(
            "INSERT INTO practice_sets (owner_user_id, title, status, created_at) "
            "VALUES (?, '旧训练', 'generating', ?)",
            (uid, stale_ts),
        )
        conn.execute(
            "INSERT INTO monthly_reports (owner_user_id, month, content_md, status, created_at) "
            "VALUES (?, '2026-01', '', 'generating', ?)",
            (uid, stale_ts),
        )
        conn.execute(
            "INSERT INTO coach_reviews (owner_user_id, week_start, status, created_at) "
            "VALUES (?, '2026-01-05', 'generating', ?)",
            (uid, stale_ts),
        )
        conn.execute(
            "INSERT INTO daily_tips (owner_user_id, tip_date, status, created_at) "
            "VALUES (?, '2026-01-01', 'generating', ?)",
            (uid, stale_ts),
        )
        conn.execute(
            "INSERT INTO scan_solve_jobs (id, owner_user_id, file_path, status, created_at, updated_at) "
            "VALUES ('job-stale-scan', ?, 'x.jpg', 'processing', ?, ?)",
            (uid, stale_ts, stale_ts),
        )
        essay_id = conn.execute("SELECT id FROM essays WHERE owner_user_id=? LIMIT 1", (uid,)).fetchone()["id"]
        conn.execute(
            "INSERT INTO essay_model_jobs (id, owner_user_id, essay_id, status, created_at, updated_at) "
            "VALUES ('job-stale-model', ?, ?, 'processing', ?, ?)",
            (uid, essay_id, stale_ts, stale_ts),
        )
        conn.execute(
            "INSERT INTO journal_media (owner_user_id, media_type, file_path, analysis_status, created_at) "
            "VALUES (?, 'audio', 'a.m4a', 'analyzing', ?)",
            (uid, stale_ts),
        )

        # 2. 新鲜运行中任务（绝不得误杀）
        conn.execute(
            "INSERT INTO practice_sets (owner_user_id, title, status) VALUES (?, '新训练', 'generating')",
            (uid,),
        )
        conn.execute(
            "INSERT INTO scan_solve_jobs (id, owner_user_id, file_path, status) VALUES ('job-fresh', ?, 'y.jpg', 'processing')",
            (uid,),
        )

        # 3. 过期 vs 未过期 health_sso_pending
        conn.execute(
            "INSERT INTO health_sso_pending (state_hash, browser_hash, expires_at, next_path) VALUES ('s1', 'b1', ?, '/')",
            (now - 60,),
        )
        conn.execute(
            "INSERT INTO health_sso_pending (state_hash, browser_hash, expires_at, next_path) VALUES ('s2', 'b2', ?, '/')",
            (now + 600,),
        )

    res = recover_stuck_jobs()
    assert res["recovered_total"] == 8
    assert res["expired_sso_pruned"] == 1
    assert set(res["by_table"].keys()) == {
        "essays",
        "practice_sets",
        "monthly_reports",
        "coach_reviews",
        "daily_tips",
        "scan_solve_jobs",
        "essay_model_jobs",
        "journal_media",
    }

    with db() as conn:
        assert conn.execute("SELECT status FROM practice_sets WHERE title='新训练'").fetchone()["status"] == "generating"
        assert conn.execute("SELECT status FROM scan_solve_jobs WHERE id='job-fresh'").fetchone()["status"] == "processing"
        assert conn.execute("SELECT status, error_code FROM scan_solve_jobs WHERE id='job-stale-scan'").fetchone()["error_code"] == "job_interrupted"
        remaining_sso = [r["state_hash"] for r in conn.execute("SELECT state_hash FROM health_sso_pending").fetchall()]
        assert remaining_sso == ["s2"]
