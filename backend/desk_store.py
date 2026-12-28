"""跨 Gunicorn 多 Worker 共享的纯内存 tmpfs 伴学会话存储与状态机 (下一笔 v2.0).

隐私与多进程并发设计原则:
- Linux 生产环境使用 /dev/shm/edu_desk_ephemeral.db (纯内存 tmpfs, 绝不落磁盘, 重启即消失);
  本地 macOS 开发/测试使用临时目录隔离文件 (chmod 0600).
- 所有图片字节 (clean_frame, draft_frames) 与后台预解蓝图 (problem_blueprint) 绝不写入持久化 edu.db,
  也不打印到日志; 暂停、换题、结束会话或超时后立即 DELETE 清除.
- 每次状态变更递增 state_version, 任一 Gunicorn worker 产生的更新都能在 <1s 内通过有界 SSE 推给 iPad.
- 所有写操作使用 SQLite BEGIN IMMEDIATE 原子事务, 避免多 worker 竞态 (一次性配对码重复消费 / 过期提示覆盖).
"""
from __future__ import annotations

import datetime as dt
import ipaddress
import json
import os
import random
import re
import secrets
import sqlite3
import tempfile
import threading
import time
import urllib.parse
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

PAIR_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
PAIR_CODE_TTL_SEC = 10 * 60       # 一次性配对码 10 分钟失效
PAIR_RATE_WINDOW_SEC = 5 * 60     # 配对暴力破解防刷时间窗 (5 分钟)
PAIR_RATE_MAX_FAILS = 15          # 单 IP 5 分钟内最多允许 15 次无效配对尝试
CAMERA_CMD_TTL_SEC = 45           # iPad 远程快门指令 45 秒内有效
SESSION_TTL_SEC = 4 * 3600        # 4 小时无活动自动清理
INVITE_COOLDOWN_SEC = 3 * 60      # 拒绝/忽略后至少 3 分钟不再询问
STALL_WINDOW_SEC = 150            # 近 2.5 分钟无实质新增笔迹视为停滞候选
SLEEP_GUARD_HOUR = 22             # 22:00 后自动收紧单题上限
SLEEP_GUARD_LATE_MIN = 9          # 睡眠守护模式下默认收尾时间 (分钟)
MAX_HINTS_PER_PROBLEM = 2
MAX_DRAFT_FRAMES = 3

PRESET_MINUTES: dict[str, tuple[int, int]] = {
    "standard": (4, 10),   # 常规/中档题: 4m 保护, 10m 收尾提醒
    "challenge": (6, 14),  # 压轴/综合题: 6m 保护, 14m 收尾提醒
}

EPHEMERAL_SCHEMA = """
CREATE TABLE IF NOT EXISTS desk_sessions (
    session_id      TEXT PRIMARY KEY,
    owner_user_id   INTEGER NOT NULL,
    pair_code       TEXT,
    ended           INTEGER NOT NULL DEFAULT 0,
    state_version   INTEGER NOT NULL DEFAULT 1,
    last_event_type TEXT    NOT NULL DEFAULT 'init',
    updated_at      REAL    NOT NULL,
    payload_json    TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_desk_sessions_owner ON desk_sessions(owner_user_id, ended);
CREATE INDEX IF NOT EXISTS idx_desk_sessions_pair  ON desk_sessions(pair_code);

CREATE TABLE IF NOT EXISTS desk_frames (
    session_id  TEXT    NOT NULL,
    problem_id  TEXT    NOT NULL,
    kind        TEXT    NOT NULL,  -- 'clean' | 'draft'
    seq         INTEGER NOT NULL,
    data        BLOB    NOT NULL,
    PRIMARY KEY (session_id, problem_id, kind, seq)
);

CREATE TABLE IF NOT EXISTS desk_pair_attempts (
    client_ip   TEXT    NOT NULL,
    attempted_at REAL   NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_desk_pair_attempts_ip ON desk_pair_attempts(client_ip, attempted_at);
"""


def _now() -> float:
    return time.time()


def _is_sleep_guard_time(
    now_dt: dt.datetime | None = None, enabled: bool = True, hour: int = SLEEP_GUARD_HOUR
) -> bool:
    if not enabled:
        return False
    cur = now_dt or dt.datetime.now()
    return cur.hour >= hour or cur.hour < 5


def default_runtime_db_path() -> Path:
    explicit = os.environ.get("EDU_DESK_RUNTIME_DB", "").strip()
    if explicit:
        return Path(explicit)
    if os.environ.get("EDU_TEST_MODE") == "1":
        return Path(tempfile.gettempdir()) / f"edu_desk_test_{os.getpid()}.db"
    shm = Path("/dev/shm")
    if shm.is_dir() and os.access(shm, os.W_OK):
        return shm / "edu_desk_ephemeral.db"
    return Path(tempfile.gettempdir()) / "edu_desk_ephemeral.db"


@dataclass
class ProblemState:
    problem_id: str
    label: str = "第 1 题"
    subject: str = "数学"
    preset: str = "standard"
    early_min: int = 4
    late_min: int = 10
    max_hints: int = MAX_HINTS_PER_PROBLEM
    source_mistake_id: int | None = None
    source_log_id: int | None = None
    plan_item_id: str | None = None
    redo_mode: str = ""
    started_at: float = field(default_factory=_now)
    active_elapsed_sec: float = 0.0
    last_tick_at: float = field(default_factory=_now)

    has_clean_frame: bool = False
    clean_revision: int = 0
    draft_frame_count: int = 0
    draft_seq: int = 0
    draft_revision: int = 0
    last_progress_at: float = field(default_factory=_now)
    erase_events: int = 0

    problem_extract: dict[str, Any] | None = None
    blueprint: dict[str, Any] | None = None
    blueprint_status: str = "idle"
    last_draft_analysis: dict[str, Any] | None = None
    cached_draft_revision: int = -1
    last_preanalyze_at: float = 0.0

    hints_given: list[dict[str, Any]] = field(default_factory=list)
    misread_count: int = 0
    invite_count: int = 0
    pending_invite: dict[str, Any] | None = None
    slip_alert: dict[str, Any] | None = None
    last_verification: dict[str, Any] | None = None
    last_slip_key: str = ""
    cooldown_until: float = 0.0
    late_reminded: bool = False
    early_slip_reminded: bool = False
    last_request_seq: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "problem_id": self.problem_id,
            "label": self.label,
            "subject": self.subject,
            "preset": self.preset,
            "early_min": self.early_min,
            "late_min": self.late_min,
            "max_hints": self.max_hints,
            "source_mistake_id": self.source_mistake_id,
            "source_log_id": self.source_log_id,
            "plan_item_id": self.plan_item_id,
            "redo_mode": self.redo_mode,
            "started_at": self.started_at,
            "active_elapsed_sec": self.active_elapsed_sec,
            "last_tick_at": self.last_tick_at,
            "has_clean_frame": self.has_clean_frame,
            "clean_revision": self.clean_revision,
            "draft_frame_count": self.draft_frame_count,
            "draft_seq": self.draft_seq,
            "draft_revision": self.draft_revision,
            "last_progress_at": self.last_progress_at,
            "erase_events": self.erase_events,
            "problem_extract": self.problem_extract,
            "blueprint": self.blueprint,
            "blueprint_status": self.blueprint_status,
            "last_draft_analysis": self.last_draft_analysis,
            "cached_draft_revision": self.cached_draft_revision,
            "last_preanalyze_at": self.last_preanalyze_at,
            "hints_given": self.hints_given,
            "misread_count": self.misread_count,
            "invite_count": self.invite_count,
            "pending_invite": self.pending_invite,
            "slip_alert": self.slip_alert,
            "last_verification": self.last_verification,
            "last_slip_key": self.last_slip_key,
            "cooldown_until": self.cooldown_until,
            "late_reminded": self.late_reminded,
            "early_slip_reminded": self.early_slip_reminded,
            "last_request_seq": self.last_request_seq,
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "ProblemState":
        return cls(**{k: d[k] for k in cls.__dataclass_fields__ if k in d})

    def wipe_ephemeral(self) -> None:
        self.has_clean_frame = False
        self.draft_frame_count = 0
        self.blueprint = None
        self.last_draft_analysis = None
        self.cached_draft_revision = -1
        self.pending_invite = None
        self.slip_alert = None
        self.last_verification = None


@dataclass
class DeskSession:
    session_id: str
    owner_user_id: int
    experiment_mode: str = "A_timer"
    default_subject: str = "数学"
    sleep_guard_enabled: bool = True
    sleep_guard_hour: int = SLEEP_GUARD_HOUR
    slip_sentinel_enabled: bool = True
    created_at: float = field(default_factory=_now)
    updated_at: float = field(default_factory=_now)

    pair_code: str = ""
    pair_code_expires_at: float = 0.0
    camera_token: str | None = None
    camera_connected: bool = False
    camera_last_seen: float = 0.0
    camera_client: str = ""
    camera_settings: dict[str, Any] = field(
        default_factory=lambda: {
            "zoom": 1,
            "rotation": 0,
            "dim_screen": False,
            "exposure": "standard",
            "live_view": False,
        }
    )
    camera_telemetry: dict[str, Any] | None = None
    has_preview_frame: bool = False
    preview_revision: int = 0
    has_live_frame: bool = False
    live_revision: int = 0
    live_frame_rotation: int = 0
    has_sheet_frame: bool = False
    sheet_revision: int = 0
    sheet_items: list[dict[str, Any]] = field(default_factory=list)
    pending_camera_cmd: dict[str, Any] | None = None
    pending_clean_crop: dict[str, Any] | None = None
    rtc_signal: dict[str, Any] = field(default_factory=dict)
    translate_state: dict[str, Any] = field(default_factory=dict)

    paused: bool = False
    occluded: bool = False
    ended: bool = False
    problem_seq: int = 0
    state_version: int = 1
    last_event_type: str = "init"
    problem: ProblemState | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "session_id": self.session_id,
            "owner_user_id": self.owner_user_id,
            "experiment_mode": self.experiment_mode,
            "default_subject": self.default_subject,
            "sleep_guard_enabled": self.sleep_guard_enabled,
            "sleep_guard_hour": self.sleep_guard_hour,
            "slip_sentinel_enabled": self.slip_sentinel_enabled,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "pair_code": self.pair_code,
            "pair_code_expires_at": self.pair_code_expires_at,
            "camera_token": self.camera_token,
            "camera_connected": self.camera_connected,
            "camera_last_seen": self.camera_last_seen,
            "camera_client": self.camera_client,
            "camera_settings": dict(self.camera_settings),
            "camera_telemetry": dict(self.camera_telemetry) if self.camera_telemetry else None,
            "has_preview_frame": self.has_preview_frame,
            "preview_revision": self.preview_revision,
            "has_live_frame": self.has_live_frame,
            "live_revision": self.live_revision,
            "live_frame_rotation": self.live_frame_rotation,
            "has_sheet_frame": self.has_sheet_frame,
            "sheet_revision": self.sheet_revision,
            "sheet_items": list(self.sheet_items),
            "pending_camera_cmd": self.pending_camera_cmd,
            "pending_clean_crop": self.pending_clean_crop,
            "rtc_signal": dict(self.rtc_signal) if self.rtc_signal else {},
            "translate_state": dict(self.translate_state) if self.translate_state else {},
            "paused": self.paused,
            "occluded": self.occluded,
            "ended": self.ended,
            "problem_seq": self.problem_seq,
            "state_version": self.state_version,
            "last_event_type": self.last_event_type,
            "problem": self.problem.to_dict() if self.problem else None,
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "DeskSession":
        prob_d = d.get("problem")
        fields = {k: d[k] for k in cls.__dataclass_fields__ if k in d and k != "problem"}
        fields["problem"] = ProblemState.from_dict(prob_d) if isinstance(prob_d, dict) else None
        return cls(**fields)

    def effective_elapsed_sec(self, now_ts: float | None = None) -> float:
        if not self.problem:
            return 0.0
        now_ts = now_ts or _now()
        if self.paused or self.occluded or self.ended:
            return self.problem.active_elapsed_sec
        return self.problem.active_elapsed_sec + max(0.0, now_ts - self.problem.last_tick_at)

    def sync_clock(self, now_ts: float | None = None) -> float:
        if not self.problem:
            return 0.0
        now_ts = now_ts or _now()
        if not (self.paused or self.occluded or self.ended):
            self.problem.active_elapsed_sec += max(0.0, now_ts - self.problem.last_tick_at)
        self.problem.last_tick_at = now_ts
        return self.problem.active_elapsed_sec

    def effective_late_min(self, now_dt: dt.datetime | None = None) -> int:
        base = self.problem.late_min if self.problem else 10
        if _is_sleep_guard_time(now_dt, self.sleep_guard_enabled, self.sleep_guard_hour):
            return min(base, SLEEP_GUARD_LATE_MIN)
        return base

    def public_problem_view(
        self, now_ts: float | None = None, now_dt: dt.datetime | None = None
    ) -> dict[str, Any] | None:
        """面向学生的安全视图: 绝对不包含 blueprint / internal_solution / final_answer_tokens."""
        p = self.problem
        if not p:
            return None
        extract_pub = None
        if p.problem_extract:
            extract_pub = {
                "subject": p.problem_extract.get("subject", p.subject),
                "topic_tag": p.problem_extract.get("topic_tag", ""),
                "difficulty_tier": p.problem_extract.get("difficulty_tier", p.preset),
                "problem_text": p.problem_extract.get("problem_text", ""),
                "given_conditions": p.problem_extract.get("given_conditions", []),
                "target_question": p.problem_extract.get("target_question", ""),
                "condition_regions": p.problem_extract.get("condition_regions", []),
                "legible": bool(p.problem_extract.get("legible", True)),
            }
        return {
            "problem_id": p.problem_id,
            "label": p.label,
            "subject": p.subject,
            "preset": p.preset,
            "early_min": p.early_min,
            "late_min": p.late_min,
            "effective_late_min": self.effective_late_min(now_dt),
            "elapsed_sec": int(self.effective_elapsed_sec(now_ts)),
            "has_clean_frame": p.has_clean_frame,
            "clean_revision": p.clean_revision,
            "draft_frame_count": p.draft_frame_count,
            "draft_revision": p.draft_revision,
            "draft_analysis_warm": (
                p.last_draft_analysis is not None and p.cached_draft_revision == p.draft_revision
            ),
            "draft_legible": (
                bool(p.last_draft_analysis.get("legible", True))
                and not bool(p.last_draft_analysis.get("occluded", False))
                if isinstance(p.last_draft_analysis, dict)
                else True
            ),
            "blueprint_status": p.blueprint_status,
            "problem_extract": extract_pub,
            "hints_given": list(p.hints_given),
            "hints_used": len(p.hints_given),
            "max_hints": p.max_hints,
            "source_mistake_id": p.source_mistake_id,
            "source_log_id": p.source_log_id,
            "plan_item_id": p.plan_item_id,
            "redo_mode": p.redo_mode,
            "misread_count": p.misread_count,
            "pending_invite": p.pending_invite,
            "slip_alert": p.slip_alert,
            "last_verification": p.last_verification,
            "late_reminded": p.late_reminded,
        }

    def public_state(
        self, now_ts: float | None = None, now_dt: dt.datetime | None = None
    ) -> dict[str, Any]:
        now_ts = now_ts or _now()
        sleep_active = _is_sleep_guard_time(now_dt, self.sleep_guard_enabled, self.sleep_guard_hour)
        cmd = self.pending_camera_cmd
        if cmd and (now_ts - float(cmd.get("ts", 0))) > CAMERA_CMD_TTL_SEC:
            cmd = None
        last_seen_age = (
            max(0, int(now_ts - self.camera_last_seen))
            if (self.camera_connected and self.camera_last_seen > 0)
            else None
        )
        return {
            "session_id": self.session_id,
            "experiment_mode": self.experiment_mode,
            "default_subject": self.default_subject,
            "sleep_guard_enabled": self.sleep_guard_enabled,
            "sleep_guard_hour": self.sleep_guard_hour,
            "sleep_guard_active": sleep_active,
            "slip_sentinel_enabled": self.slip_sentinel_enabled,
            "pair_code": self.pair_code if (self.pair_code and now_ts < self.pair_code_expires_at) else None,
            "pair_code_expires_in": max(0, int(self.pair_code_expires_at - now_ts)) if self.pair_code else 0,
            "camera_connected": self.camera_connected,
            "camera_client": self.camera_client,
            "camera_last_seen_age_sec": last_seen_age,
            "camera_settings": {
                "zoom": 1,
                "rotation": 0,
                "dim_screen": False,
                "exposure": "standard",
                "live_view": False,
                **dict(self.camera_settings or {}),
            },
            "camera_telemetry": dict(self.camera_telemetry) if self.camera_telemetry else None,
            "has_preview_frame": self.has_preview_frame,
            "preview_revision": self.preview_revision,
            "has_live_frame": bool(self.has_live_frame and not self.paused and not self.ended),
            "live_revision": self.live_revision,
            "has_sheet_frame": self.has_sheet_frame,
            "sheet_revision": self.sheet_revision,
            "sheet_items": list(self.sheet_items),
            "pending_camera_cmd": cmd,
            "paused": self.paused,
            "occluded": self.occluded,
            "ended": self.ended,
            "state_version": self.state_version,
            "problem": self.public_problem_view(now_ts, now_dt),
        }


class DeskSessionStore:
    """线程安全且跨 Gunicorn 多 Worker 共享的 RAM-tmpfs SQLite 伴学会话管理器."""

    def __init__(self, db_path: Path | None = None):
        self._lock = threading.RLock()
        self._db_path = db_path or default_runtime_db_path()
        self._initialized = False

    def _ensure_init_locked(self) -> None:
        if self._initialized and self._db_path.exists():
            return
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        last_err: Exception | None = None
        for attempt in range(4):
            conn = sqlite3.connect(self._db_path, timeout=5.0, isolation_level=None)
            try:
                conn.execute("PRAGMA auto_vacuum = INCREMENTAL")
                conn.execute("PRAGMA journal_mode = WAL")
                conn.execute("PRAGMA synchronous = OFF")  # 纯易失内存 tmpfs, 零刷盘延迟
                conn.execute("PRAGMA busy_timeout = 5000")
                conn.execute("BEGIN IMMEDIATE")
                try:
                    for stmt in EPHEMERAL_SCHEMA.split(";"):
                        sql = stmt.strip()
                        if sql:
                            conn.execute(sql)
                    conn.execute("COMMIT")
                except Exception:
                    try:
                        conn.execute("ROLLBACK")
                    except Exception:
                        pass
                    raise
                last_err = None
                break
            except sqlite3.OperationalError as e:
                last_err = e
                msg = str(e).lower()
                if ("locked" in msg or "busy" in msg) and attempt < 3:
                    time.sleep(0.05 * (attempt + 1) + random.uniform(0.01, 0.06))
                    continue
                raise
            finally:
                conn.close()
        if last_err is not None:
            raise last_err
        try:
            os.chmod(self._db_path, 0o600)
        except OSError:
            pass
        self._initialized = True

    @contextmanager
    def _tx(self, write: bool = True):
        with self._lock:
            self._ensure_init_locked()
            conn = sqlite3.connect(self._db_path, timeout=5.0, isolation_level=None)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA busy_timeout = 5000")
            try:
                begin_sql = "BEGIN IMMEDIATE" if write else "BEGIN"
                for attempt in range(4):
                    try:
                        conn.execute(begin_sql)
                        break
                    except sqlite3.OperationalError as e:
                        msg = str(e).lower()
                        if ("locked" in msg or "busy" in msg) and attempt < 3:
                            time.sleep(0.04 * (attempt + 1) + random.uniform(0.01, 0.05))
                            continue
                        raise
                yield conn
                conn.execute("COMMIT")
            except Exception:
                try:
                    conn.execute("ROLLBACK")
                except Exception:
                    pass
                raise
            finally:
                conn.close()

    def _load(self, conn: sqlite3.Connection, session_id: str) -> DeskSession | None:
        row = conn.execute(
            "SELECT payload_json FROM desk_sessions WHERE session_id = ?", (session_id,)
        ).fetchone()
        if not row:
            return None
        return DeskSession.from_dict(json.loads(row["payload_json"]))

    def _save(self, conn: sqlite3.Connection, s: DeskSession, event_type: str | None = None) -> None:
        if event_type:
            s.state_version += 1
            s.last_event_type = event_type
        pair_val = s.pair_code if (s.pair_code and not s.ended) else None
        conn.execute(
            """INSERT INTO desk_sessions
               (session_id, owner_user_id, pair_code, ended, state_version, last_event_type, updated_at, payload_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(session_id) DO UPDATE SET
                   pair_code = excluded.pair_code,
                   ended = excluded.ended,
                   state_version = excluded.state_version,
                   last_event_type = excluded.last_event_type,
                   updated_at = excluded.updated_at,
                   payload_json = excluded.payload_json""",
            (
                s.session_id,
                s.owner_user_id,
                pair_val,
                1 if s.ended else 0,
                s.state_version,
                s.last_event_type,
                s.updated_at,
                json.dumps(s.to_dict(), ensure_ascii=False),
            ),
        )

    def _cleanup_expired(self, conn: sqlite3.Connection, now_ts: float) -> None:
        cutoff = now_ts - SESSION_TTL_SEC
        expired = [
            r["session_id"]
            for r in conn.execute(
                "SELECT session_id FROM desk_sessions WHERE updated_at < ?", (cutoff,)
            ).fetchall()
        ]
        for sid in expired:
            conn.execute("DELETE FROM desk_frames WHERE session_id = ?", (sid,))
            conn.execute("DELETE FROM desk_sessions WHERE session_id = ?", (sid,))
        conn.execute(
            "DELETE FROM desk_pair_attempts WHERE attempted_at < ?",
            (now_ts - PAIR_RATE_WINDOW_SEC,),
        )
        if expired:
            try:
                conn.execute("PRAGMA incremental_vacuum(64)")
            except sqlite3.Error:
                pass

    def _gen_pair_code(self, conn: sqlite3.Connection) -> str:
        for _ in range(20):
            code = "".join(secrets.choice(PAIR_CODE_ALPHABET) for _ in range(6))
            if not conn.execute(
                "SELECT 1 FROM desk_sessions WHERE pair_code = ?", (code,)
            ).fetchone():
                return code
        return secrets.token_hex(4).upper()

    def _sid(self, session_or_id: DeskSession | str) -> str:
        return session_or_id.session_id if isinstance(session_or_id, DeskSession) else str(session_or_id)

    def clear_all(self) -> None:
        with self._tx(write=True) as conn:
            conn.execute("DELETE FROM desk_frames")
            conn.execute("DELETE FROM desk_sessions")
            conn.execute("DELETE FROM desk_pair_attempts")

    def is_pair_rate_limited(self, client_ip: str, now_ts: float | None = None) -> bool:
        """跨 worker 校验公网配对端点暴力猜码频控."""
        ip = (client_ip or "unknown").strip()[:64]
        now_ts = now_ts or _now()
        cutoff = now_ts - PAIR_RATE_WINDOW_SEC
        with self._tx(write=False) as conn:
            cnt = conn.execute(
                "SELECT COUNT(*) FROM desk_pair_attempts WHERE client_ip = ? AND attempted_at >= ?",
                (ip, cutoff),
            ).fetchone()[0]
            return cnt >= PAIR_RATE_MAX_FAILS

    def record_pair_failure(self, client_ip: str, now_ts: float | None = None) -> int:
        ip = (client_ip or "unknown").strip()[:64]
        now_ts = now_ts or _now()
        cutoff = now_ts - PAIR_RATE_WINDOW_SEC
        with self._tx(write=True) as conn:
            conn.execute("DELETE FROM desk_pair_attempts WHERE attempted_at < ?", (cutoff,))
            conn.execute(
                "INSERT INTO desk_pair_attempts (client_ip, attempted_at) VALUES (?, ?)",
                (ip, now_ts),
            )
            return conn.execute(
                "SELECT COUNT(*) FROM desk_pair_attempts WHERE client_ip = ? AND attempted_at >= ?",
                (ip, cutoff),
            ).fetchone()[0]

    def clear_pair_failures(self, client_ip: str) -> None:
        ip = (client_ip or "unknown").strip()[:64]
        with self._tx(write=True) as conn:
            conn.execute("DELETE FROM desk_pair_attempts WHERE client_ip = ?", (ip,))

    def get_state_version(self, session_id: str, owner_user_id: int) -> tuple[int, str, dict[str, Any]] | None:
        """供有界 SSE 读取跨 worker 最新版本号与公开状态."""
        with self._tx(write=False) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id:
                return None
            return s.state_version, s.last_event_type, s.public_state()

    # -------- 会话生命周期 --------

    def create_session(
        self,
        owner_user_id: int,
        experiment_mode: str = "A_timer",
        sleep_guard_enabled: bool = True,
        sleep_guard_hour: int = SLEEP_GUARD_HOUR,
        slip_sentinel_enabled: bool = True,
        default_subject: str = "数学",
        initial_camera_settings: dict[str, Any] | None = None,
    ) -> DeskSession:
        now_ts = _now()
        mode = experiment_mode if experiment_mode in ("A_timer", "B_vision") else "A_timer"
        subj = "科学" if str(default_subject or "").strip() == "科学" else "数学"
        cam_cfg: dict[str, Any] = {
            "zoom": 1,
            "rotation": 0,
            "dim_screen": False,
            "exposure": "standard",
            "live_view": False,
        }
        if isinstance(initial_camera_settings, dict):
            if initial_camera_settings.get("zoom") is not None:
                try:
                    z = float(initial_camera_settings["zoom"])
                except (TypeError, ValueError):
                    z = 1.0
                cam_cfg["zoom"] = 2 if z >= 1.8 else (1.5 if z >= 1.25 else 1)
            if initial_camera_settings.get("rotation") is not None:
                try:
                    rot = int(initial_camera_settings["rotation"]) % 360
                except (TypeError, ValueError):
                    rot = 0
                cam_cfg["rotation"] = rot if rot in (0, 90, 180, 270) else 0
            if initial_camera_settings.get("dim_screen") is not None:
                cam_cfg["dim_screen"] = bool(initial_camera_settings["dim_screen"])
            exp = str(initial_camera_settings.get("exposure") or "").strip()
            if exp in ("anti_glare", "standard", "bright"):
                cam_cfg["exposure"] = exp
        with self._tx(write=True) as conn:
            self._cleanup_expired(conn, now_ts)
            # 结束该学生之前的未关闭会话
            rows = conn.execute(
                "SELECT session_id FROM desk_sessions WHERE owner_user_id = ? AND ended = 0",
                (owner_user_id,),
            ).fetchall()
            for r in rows:
                old = self._load(conn, r["session_id"])
                if old:
                    self._end_session_in_tx(conn, old)

            sid = f"desk_{secrets.token_urlsafe(12)}"
            code = self._gen_pair_code(conn)
            s = DeskSession(
                session_id=sid,
                owner_user_id=owner_user_id,
                experiment_mode=mode,
                default_subject=subj,
                sleep_guard_enabled=bool(sleep_guard_enabled),
                sleep_guard_hour=max(18, min(23, int(sleep_guard_hour))),
                slip_sentinel_enabled=bool(slip_sentinel_enabled),
                camera_settings=cam_cfg,
                live_frame_rotation=int(cam_cfg["rotation"]),
                created_at=now_ts,
                updated_at=now_ts,
                pair_code=code,
                pair_code_expires_at=now_ts + PAIR_CODE_TTL_SEC,
            )
            self._save(conn, s, "session_created")
            return s

    @staticmethod
    def _sanitize_lan_preview_url(raw_url: Any) -> str | None:
        """严格校验硬件摄像头上报的局域网直连地址：仅允许 RFC1918 私有 IPv4 + 非特权端口 + /frame.jpg?token=..."""
        if not isinstance(raw_url, str):
            return None
        url = raw_url.strip()
        if not url or len(url) > 200:
            return None
        try:
            parsed = urllib.parse.urlparse(url)
        except ValueError:
            return None
        if parsed.scheme != "http" or parsed.path != "/frame.jpg":
            return None
        host = parsed.hostname or ""
        try:
            ip = ipaddress.IPv4Address(host)
        except ValueError:
            return None
        if not ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast:
            return None
        port = parsed.port
        if port is None or not (1024 <= port <= 65535):
            return None
        qs = urllib.parse.parse_qs(parsed.query)
        tok = (qs.get("token") or [""])[0]
        if not tok or len(tok) > 64 or not re.fullmatch(r"[A-Za-z0-9_-]+", tok):
            return None
        return f"http://{host}:{port}/frame.jpg?token={tok}"

    @staticmethod
    def _sanitize_crop_region(raw: Any) -> dict[str, float] | None:
        if not isinstance(raw, dict):
            return None
        try:
            x1 = float(raw["x1"])
            y1 = float(raw["y1"])
            x2 = float(raw["x2"])
            y2 = float(raw["y2"])
        except (KeyError, TypeError, ValueError):
            return None
        if not all(0.0 <= c <= 1.0 for c in (x1, y1, x2, y2)):
            return None
        lx1, lx2 = min(x1, x2), max(x1, x2)
        ly1, ly2 = min(y1, y2), max(y1, y2)
        if (lx2 - lx1) < 0.08 or (ly2 - ly1) < 0.08:
            return None
        return {"x1": round(lx1, 4), "y1": round(ly1, 4), "x2": round(lx2, 4), "y2": round(ly2, 4)}

    @staticmethod
    def _reset_rtc_state(s: DeskSession) -> None:
        prev_epoch = int((s.rtc_signal or {}).get("epoch") or 0)
        s.rtc_signal = {
            "epoch": prev_epoch + 1,
            "offer": None,
            "answer": None,
            "mode": "",
            "camera_ice": [],
            "viewer_ice": [],
            "viewer_wanted_at": 0.0,
            "camera_ready_at": 0.0,
        }

    def post_rtc_signal(
        self,
        session: DeskSession | str,
        role: str,
        msg_type: str,
        *,
        epoch: int | None = None,
        sdp: str | None = None,
        candidate: dict[str, Any] | None = None,
        mode: str | None = None,
    ) -> dict[str, Any] | None:
        """纯内存 WebRTC LAN P2P 轻量信令交换（不落主库、暂停/隐屏/结束即清空）."""
        if role not in ("camera", "viewer"):
            return None
        now_ts = _now()
        sid = self._sid(session)
        with self._tx(write=True) as conn:
            s = self._load(conn, sid)
            if not s or s.ended or s.paused:
                return None
            if not (s.camera_settings or {}).get("live_view", False) and msg_type != "reset":
                return None
            rtc = dict(s.rtc_signal or {})
            cur_epoch = int(rtc.get("epoch") or 0)
            if not rtc:
                rtc = {
                    "epoch": cur_epoch,
                    "offer": None,
                    "answer": None,
                    "mode": "",
                    "camera_ice": [],
                    "viewer_ice": [],
                    "viewer_wanted_at": 0.0,
                    "camera_ready_at": 0.0,
                }

            if msg_type == "reset":
                self._reset_rtc_state(s)
                rtc = dict(s.rtc_signal)
            elif msg_type == "viewer_ready" and role == "viewer":
                # 观测台发起新一轮 WebRTC 握手：推进 epoch 并清空旧 SDP/ICE，通知摄像头端发 Offer
                new_epoch = cur_epoch + 1
                rtc = {
                    "epoch": new_epoch,
                    "offer": None,
                    "answer": None,
                    "mode": "",
                    "camera_ice": [],
                    "viewer_ice": [],
                    "viewer_wanted_at": now_ts,
                    "camera_ready_at": 0.0,
                }
                s.rtc_signal = rtc
            elif msg_type == "offer" and role == "camera":
                clean_sdp = str(sdp or "").strip()
                if not clean_sdp or len(clean_sdp) > 24000:
                    return None
                target_epoch = int(epoch) if isinstance(epoch, int) and epoch > 0 else (cur_epoch or 1)
                if cur_epoch > 0 and target_epoch < cur_epoch:
                    return {"stale": True, "epoch": cur_epoch}
                clean_mode = "datachannel" if mode == "datachannel" else "video"
                rtc["epoch"] = target_epoch
                rtc["offer"] = clean_sdp
                rtc["answer"] = None
                rtc["mode"] = clean_mode
                rtc["camera_ice"] = []
                rtc["viewer_ice"] = []
                rtc["camera_ready_at"] = now_ts
                s.rtc_signal = rtc
            elif msg_type == "answer" and role == "viewer":
                clean_sdp = str(sdp or "").strip()
                if not clean_sdp or len(clean_sdp) > 24000:
                    return None
                if epoch is not None and int(epoch) != cur_epoch:
                    return {"stale": True, "epoch": cur_epoch}
                rtc["answer"] = clean_sdp
                rtc["viewer_wanted_at"] = now_ts
                s.rtc_signal = rtc
            elif msg_type == "ice":
                if not isinstance(candidate, dict):
                    return None
                cand_str = str(candidate.get("candidate") or "")[:512]
                if not cand_str:
                    return None
                if epoch is not None and int(epoch) != cur_epoch:
                    return {"stale": True, "epoch": cur_epoch}
                sanitized = {
                    "candidate": cand_str,
                    "sdpMid": str(candidate.get("sdpMid") or "")[:32] if candidate.get("sdpMid") is not None else None,
                    "sdpMLineIndex": int(candidate["sdpMLineIndex"]) if isinstance(candidate.get("sdpMLineIndex"), int) else None,
                }
                key = "camera_ice" if role == "camera" else "viewer_ice"
                arr = list(rtc.get(key) or [])
                if len(arr) < 48:
                    arr.append(sanitized)
                rtc[key] = arr
                if role == "viewer":
                    rtc["viewer_wanted_at"] = now_ts
                else:
                    rtc["camera_ready_at"] = now_ts
                s.rtc_signal = rtc
            else:
                return None

            s.updated_at = now_ts
            self._save(conn, s)
            return {
                "ok": True,
                "epoch": int(rtc.get("epoch") or 0),
                "mode": str(rtc.get("mode") or ""),
            }

    def get_rtc_signal(
        self,
        session: DeskSession | str,
        role: str,
        since_ice: int = 0,
    ) -> dict[str, Any] | None:
        if role not in ("camera", "viewer"):
            return None
        now_ts = _now()
        sid = self._sid(session)
        with self._tx(write=False) as conn:
            s = self._load(conn, sid)
            if not s:
                return None
            rtc = s.rtc_signal or {}
            live_on = bool((s.camera_settings or {}).get("live_view", False))
            remote_key = "viewer_ice" if role == "camera" else "camera_ice"
            all_remote = list(rtc.get(remote_key) or [])
            start_idx = max(0, min(int(since_ice or 0), len(all_remote)))
            viewer_wanted = (now_ts - float(rtc.get("viewer_wanted_at") or 0.0)) <= 25.0
            return {
                "epoch": int(rtc.get("epoch") or 0),
                "offer": rtc.get("offer") if (live_on and not s.paused and not s.ended) else None,
                "answer": rtc.get("answer") if (live_on and not s.paused and not s.ended) else None,
                "mode": str(rtc.get("mode") or ""),
                "viewer_wanted": bool(viewer_wanted and live_on and not s.paused and not s.ended),
                "camera_ready": bool(rtc.get("offer") and live_on and not s.paused and not s.ended),
                "remote_ice": all_remote[start_idx:] if (live_on and not s.paused and not s.ended) else [],
                "next_ice_idx": len(all_remote),
                "live_view": live_on,
                "paused": s.paused,
                "ended": s.ended,
            }

    def probe_translate_motion(
        self,
        session_id: str,
        owner_user_id: int,
        fp: list[int] | None,
        *,
        force: bool = False,
    ) -> str | None:
        """翻页自动实时翻译门控：2ms 指纹判定画面是在移动('moving')、未翻页('unchanged')还是已静止翻到新页('translate')."""
        from desk_models import fingerprint_mean_diff

        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or s.paused:
                return None
            ts = dict(s.translate_state or {})
            if force or not fp:
                if fp:
                    ts["probe_fp"] = fp
                    ts["probe_at"] = now_ts
                    s.translate_state = ts
                    self._save(conn, s)
                return "translate"

            prev_probe = ts.get("probe_fp")
            last_fp = ts.get("last_fp")
            if isinstance(prev_probe, list) and fingerprint_mean_diff(fp, prev_probe) > 9.5:
                ts["probe_fp"] = fp
                ts["probe_at"] = now_ts
                s.translate_state = ts
                self._save(conn, s)
                return "moving"

            ts["probe_fp"] = fp
            ts["probe_at"] = now_ts
            s.translate_state = ts
            self._save(conn, s)

            if isinstance(last_fp, list) and fingerprint_mean_diff(fp, last_fp) <= 10.5:
                return "unchanged"
            return "translate"

    def probe_check_motion(
        self,
        session_id: str,
        owner_user_id: int,
        fp: list[int] | None,
        *,
        force: bool = False,
    ) -> str | None:
        """写完自动检局部笔迹门控：2ms 判定落笔移动('writing')、未添新笔迹('unchanged')还是停笔可核对('check')."""
        from desk_models import fingerprint_local_diff

        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or s.paused:
                return None
            ts = dict(s.translate_state or {})
            if force:
                if fp:
                    ts["check_probe_fp"] = fp
                    ts["check_probe_at"] = now_ts
                    s.translate_state = ts
                    self._save(conn, s)
                return "check"
            if not fp:
                return "unchanged"

            prev_probe = ts.get("check_probe_fp")
            last_fp = ts.get("check_last_fp")
            if isinstance(prev_probe, list) and fingerprint_local_diff(fp, prev_probe) > 9.5:
                ts["check_probe_fp"] = fp
                ts["check_probe_at"] = now_ts
                s.translate_state = ts
                self._save(conn, s)
                return "writing"

            ts["check_probe_fp"] = fp
            ts["check_probe_at"] = now_ts
            s.translate_state = ts
            self._save(conn, s)

            if isinstance(last_fp, list) and fingerprint_local_diff(fp, last_fp) <= 13.0:
                return "unchanged"
            return "check"

    def save_translation_snapshot(
        self,
        session_id: str,
        owner_user_id: int,
        fp: list[int] | None,
        result: dict[str, Any],
        frame_bytes: bytes | None = None,
        *,
        check_fp: list[int] | None = None,
    ) -> bool:
        """纯内存记录最近一次实时翻译/核对结果与页面指纹，供自动翻页/写完自动检去重与追问上下文使用（暂停/结束即清）."""
        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or s.paused:
                return False
            ts = dict(s.translate_state or {})
            if fp:
                ts["last_fp"] = fp
                ts["probe_fp"] = fp
            if check_fp:
                ts["check_last_fp"] = check_fp
                ts["check_probe_fp"] = check_fp
            ts["last_result"] = result
            ts["updated_at"] = now_ts
            s.translate_state = ts
            if frame_bytes and len(frame_bytes) <= 2 * 1024 * 1024:
                conn.execute(
                    "DELETE FROM desk_frames WHERE session_id = ? AND kind = 'translate'",
                    (session_id,),
                )
                conn.execute(
                    "INSERT INTO desk_frames (session_id, problem_id, kind, seq, data) VALUES (?, '__translate__', 'translate', 1, ?)",
                    (session_id, sqlite3.Binary(frame_bytes)),
                )
            self._save(conn, s)
            return True

    def get_translation_context(
        self, session_id: str, owner_user_id: int
    ) -> tuple[dict[str, Any] | None, bytes | None]:
        with self._tx(write=False) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or s.paused:
                return None, None
            ts = s.translate_state or {}
            last_res = ts.get("last_result") if isinstance(ts.get("last_result"), dict) else None
            row = conn.execute(
                "SELECT data FROM desk_frames WHERE session_id = ? AND kind = 'translate' ORDER BY seq DESC LIMIT 1",
                (session_id,),
            ).fetchone()
            return last_res, (bytes(row["data"]) if row else None)

    def update_camera_telemetry(
        self,
        session: DeskSession | str,
        battery_pct: int | None = None,
        charging: bool = False,
        thermal: str = "nominal",
        lan_preview_url: str | None = None,
    ) -> bool:
        """记录灯杆手机电量/温控状态或硬件摄像头局域网直连地址."""
        now_ts = _now()
        sid = self._sid(session)
        clean_thermal = thermal if thermal in ("nominal", "fair", "serious", "critical") else "nominal"
        clean_bat = max(0, min(100, int(battery_pct))) if isinstance(battery_pct, (int, float)) else None
        clean_lan = self._sanitize_lan_preview_url(lan_preview_url)
        with self._tx(write=True) as conn:
            s = self._load(conn, sid)
            if not s or s.ended:
                return False
            prev_lan = (s.camera_telemetry or {}).get("lan_preview_url")
            tel: dict[str, Any] = {
                "battery_pct": clean_bat,
                "charging": bool(charging),
                "thermal": clean_thermal,
                "updated_at": int(now_ts * 1000),
            }
            if lan_preview_url is not None:
                if clean_lan:
                    tel["lan_preview_url"] = clean_lan
            elif prev_lan:
                tel["lan_preview_url"] = prev_lan
            s.camera_telemetry = tel
            s.camera_last_seen = now_ts
            s.camera_connected = True
            s.updated_at = now_ts
            self._save(conn, s, "camera_telemetry")
            return True

    def update_preferences(
        self,
        session_id: str,
        owner_user_id: int,
        slip_sentinel_enabled: bool | None = None,
    ) -> DeskSession | None:
        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended:
                return None
            if slip_sentinel_enabled is not None:
                s.slip_sentinel_enabled = bool(slip_sentinel_enabled)
                if not s.slip_sentinel_enabled and s.problem:
                    s.problem.slip_alert = None
            s.updated_at = now_ts
            self._save(conn, s, "preferences_updated")
            return s

    def refresh_pair_code(self, session_id: str, owner_user_id: int) -> DeskSession | None:
        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended:
                return None
            s.pair_code = self._gen_pair_code(conn)
            s.pair_code_expires_at = now_ts + PAIR_CODE_TTL_SEC
            s.updated_at = now_ts
            self._save(conn, s, "pair_code_refreshed")
            return s

    def pair_camera(self, code: str, client_kind: str = "web") -> dict[str, Any] | None:
        """原子消费一次性配对码 (跨多 worker 绝不重复消费)."""
        paired, _err = self.pair_camera_atomic(code, client_kind=client_kind, client_ip=None)
        return paired

    def pair_camera_atomic(
        self,
        code: str,
        client_kind: str = "web",
        client_ip: str | None = None,
    ) -> tuple[dict[str, Any] | None, str | None]:
        """在同一 BEGIN IMMEDIATE 事务内原子完成 IP 频控校验、一次性配对码消费与失败记账 (消除 TOCTOU)."""
        now_ts = _now()
        norm = (code or "").strip().upper()
        ip = (client_ip or "").strip()[:64] if client_ip else None
        cutoff = now_ts - PAIR_RATE_WINDOW_SEC

        with self._tx(write=True) as conn:
            self._cleanup_expired(conn, now_ts)
            if ip:
                cnt = conn.execute(
                    "SELECT COUNT(*) FROM desk_pair_attempts WHERE client_ip = ? AND attempted_at >= ?",
                    (ip, cutoff),
                ).fetchone()[0]
                if cnt >= PAIR_RATE_MAX_FAILS:
                    return None, "too_many_pair_attempts"

            if not norm:
                if ip:
                    conn.execute(
                        "INSERT INTO desk_pair_attempts (client_ip, attempted_at) VALUES (?, ?)",
                        (ip, now_ts),
                    )
                return None, "invalid_or_expired_pair_code"

            row = conn.execute(
                "SELECT session_id FROM desk_sessions WHERE pair_code = ? AND ended = 0",
                (norm,),
            ).fetchone()
            if not row:
                if ip:
                    conn.execute(
                        "INSERT INTO desk_pair_attempts (client_ip, attempted_at) VALUES (?, ?)",
                        (ip, now_ts),
                    )
                return None, "invalid_or_expired_pair_code"

            s = self._load(conn, row["session_id"])
            if not s or s.ended or now_ts >= s.pair_code_expires_at:
                if s:
                    s.pair_code = ""
                    s.pair_code_expires_at = 0.0
                    self._save(conn, s, "pair_code_expired")
                if ip:
                    conn.execute(
                        "INSERT INTO desk_pair_attempts (client_ip, attempted_at) VALUES (?, ?)",
                        (ip, now_ts),
                    )
                return None, "invalid_or_expired_pair_code"

            s.pair_code = ""
            s.pair_code_expires_at = 0.0
            s.camera_token = secrets.token_urlsafe(32)
            s.camera_connected = True
            s.camera_last_seen = now_ts
            s.camera_client = (client_kind or "web")[:24]
            s.updated_at = now_ts
            self._save(conn, s, "camera_paired")
            if ip:
                conn.execute("DELETE FROM desk_pair_attempts WHERE client_ip = ?", (ip,))
            return {
                "session_id": s.session_id,
                "owner_user_id": s.owner_user_id,
                "camera_token": s.camera_token,
                "experiment_mode": s.experiment_mode,
                "problem": s.public_problem_view(now_ts),
                "camera_settings": dict(s.camera_settings),
            }, None

    def attach_trusted_camera(
        self, owner_user_id: int, client_kind: str = "ios-app"
    ) -> dict[str, Any] | None:
        """固定灯杆观察眼自动接入该学生当前已开启的活跃伴学会话 (无活跃会话时返回 None, 绝不私自建会话)."""
        now_ts = _now()
        cutoff = now_ts - SESSION_TTL_SEC
        with self._tx(write=True) as conn:
            self._cleanup_expired(conn, now_ts)
            row = conn.execute(
                """SELECT session_id FROM desk_sessions
                   WHERE owner_user_id = ? AND ended = 0 AND updated_at >= ?
                   ORDER BY updated_at DESC LIMIT 1""",
                (owner_user_id, cutoff),
            ).fetchone()
            if not row:
                return None
            s = self._load(conn, row["session_id"])
            if not s or s.ended:
                return None
            s.pair_code = ""
            s.pair_code_expires_at = 0.0
            s.camera_token = secrets.token_urlsafe(32)
            s.camera_connected = True
            s.camera_last_seen = now_ts
            s.camera_client = (client_kind or "ios-app")[:24]
            s.updated_at = now_ts
            self._save(conn, s, "camera_auto_connected")
            return {
                "session_id": s.session_id,
                "camera_token": s.camera_token,
                "experiment_mode": s.experiment_mode,
                "problem": s.public_problem_view(now_ts),
                "camera_settings": dict(s.camera_settings),
            }

    def disconnect_camera_for_student(self, owner_user_id: int) -> None:
        """解绑固定机位时立即失效当前活跃会话的相机 token."""
        now_ts = _now()
        with self._tx(write=True) as conn:
            rows = conn.execute(
                "SELECT session_id FROM desk_sessions WHERE owner_user_id = ? AND ended = 0",
                (owner_user_id,),
            ).fetchall()
            for r in rows:
                s = self._load(conn, r["session_id"])
                if not s or s.ended:
                    continue
                s.camera_token = None
                s.camera_connected = False
                s.camera_telemetry = None
                s.pending_camera_cmd = None
                s.pending_clean_crop = None
                s.has_live_frame = False
                cfg = dict(s.camera_settings or {})
                cfg["live_view"] = False
                s.camera_settings = cfg
                self._reset_rtc_state(s)
                conn.execute(
                    "DELETE FROM desk_frames WHERE session_id = ? AND kind = 'live'",
                    (s.session_id,),
                )
                s.updated_at = now_ts
                self._save(conn, s, "camera_revoked")

    def get_session_for_student(self, session_id: str, owner_user_id: int) -> DeskSession | None:
        with self._tx(write=False) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id:
                return None
            return s

    def get_active_session_for_student(self, owner_user_id: int) -> DeskSession | None:
        """恢复学生当前未结束的活跃伴学会话 (iPad 刷新/切页回来免重新扫码)."""
        now_ts = _now()
        cutoff = now_ts - SESSION_TTL_SEC
        with self._tx(write=False) as conn:
            row = conn.execute(
                """SELECT session_id FROM desk_sessions
                   WHERE owner_user_id = ? AND ended = 0 AND updated_at >= ?
                   ORDER BY updated_at DESC LIMIT 1""",
                (owner_user_id, cutoff),
            ).fetchone()
            if not row:
                return None
            s = self._load(conn, row["session_id"])
            if not s or s.ended:
                return None
            return s

    def issue_camera_command(
        self,
        session_id: str,
        owner_user_id: int,
        action: str,
        crop_region: Any = None,
    ) -> dict[str, Any] | None:
        """由观测台发出远程快门指令 (capture_clean / capture_draft / capture_preview / capture_sheet), 可附带实时画面点选裁切区."""
        if action not in ("capture_clean", "capture_draft", "capture_preview", "capture_sheet"):
            return None
        now_ts = _now()
        clean_crop = self._sanitize_crop_region(crop_region) if action == "capture_clean" else None
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or s.paused:
                return None
            cmd = {
                "id": f"cmd_{secrets.token_hex(4)}",
                "action": action,
                "ts": now_ts,
            }
            s.pending_camera_cmd = cmd
            if action == "capture_clean":
                s.pending_clean_crop = {**clean_crop, "ts": now_ts} if clean_crop else None
            s.updated_at = now_ts
            self._save(conn, s, "camera_cmd_issued")
            return cmd

    def consume_pending_clean_crop(self, session_id: str) -> dict[str, float] | None:
        """原子取出并清空 25 秒内有效的单题定格裁切区，供 clean-frame 高清入库前自动直裁."""
        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.ended or not s.pending_clean_crop:
                return None
            crop = dict(s.pending_clean_crop)
            s.pending_clean_crop = None
            self._save(conn, s)
            if (now_ts - float(crop.get("ts", 0))) > 25.0:
                return None
            return {k: float(crop[k]) for k in ("x1", "y1", "x2", "y2") if k in crop}

    def update_camera_settings(
        self,
        session_id: str,
        owner_user_id: int,
        zoom: Any = None,
        rotation: Any = None,
        dim_screen: Any = None,
        exposure: Any = None,
        live_view: Any = None,
        trigger_preview: bool = False,
    ) -> DeskSession | None:
        """从观测台远程调整摄像头变焦/旋转/防发热罩/曝光/实时预览开关, 可选顺手拍一张零成本取景预览."""
        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended:
                return None
            cfg = {
                "zoom": 1,
                "rotation": 0,
                "dim_screen": False,
                "exposure": "standard",
                "live_view": False,
                **dict(s.camera_settings or {}),
            }
            old_rot = int(cfg.get("rotation", 0) or 0) % 360
            if zoom is not None:
                try:
                    z = float(zoom)
                except (TypeError, ValueError):
                    z = 1.0
                cfg["zoom"] = 2 if z >= 1.8 else (1.5 if z >= 1.25 else 1)
            if rotation is not None:
                try:
                    rot = int(rotation) % 360
                except (TypeError, ValueError):
                    rot = 0
                cfg["rotation"] = rot if rot in (0, 90, 180, 270) else 0
            if dim_screen is not None:
                cfg["dim_screen"] = bool(dim_screen)
            if exposure is not None:
                exp = str(exposure).strip()
                if exp in ("anti_glare", "standard", "bright"):
                    cfg["exposure"] = exp
            if live_view is not None:
                lv = bool(live_view)
                cfg["live_view"] = lv
                if not lv:
                    conn.execute(
                        "DELETE FROM desk_frames WHERE session_id = ? AND kind = 'live'",
                        (session_id,),
                    )
                    s.has_live_frame = False
                    self._reset_rtc_state(s)
            s.camera_settings = cfg

            # 旋转角度变更时，立刻在内存中顺时针旋转已有实时帧与预览帧，让 iPad/Web ~200ms 立即看到转正后的画面
            new_rot = int(cfg.get("rotation", 0) or 0) % 360
            rot_delta = (new_rot - old_rot) % 360
            if rot_delta in (90, 180, 270) and not s.paused:
                from desk_models import rotate_jpeg_bytes

                if s.has_live_frame and cfg.get("live_view", False):
                    live_row = conn.execute(
                        "SELECT data FROM desk_frames WHERE session_id = ? AND kind = 'live' ORDER BY seq DESC LIMIT 1",
                        (session_id,),
                    ).fetchone()
                    if live_row:
                        live_delta = (new_rot - (int(s.live_frame_rotation) % 360)) % 360
                        rotated_live = (
                            rotate_jpeg_bytes(bytes(live_row["data"]), live_delta, quality=80)
                            if live_delta in (90, 180, 270)
                            else bytes(live_row["data"])
                        )
                        if rotated_live:
                            conn.execute(
                                "DELETE FROM desk_frames WHERE session_id = ? AND kind = 'live'",
                                (session_id,),
                            )
                            conn.execute(
                                "INSERT INTO desk_frames (session_id, problem_id, kind, seq, data) VALUES (?, '__live__', 'live', 1, ?)",
                                (session_id, sqlite3.Binary(rotated_live)),
                            )
                            s.live_revision += 1
                            s.live_frame_rotation = new_rot

                if s.has_preview_frame:
                    prev_row = conn.execute(
                        "SELECT data FROM desk_frames WHERE session_id = ? AND kind = 'preview' ORDER BY seq DESC LIMIT 1",
                        (session_id,),
                    ).fetchone()
                    if prev_row:
                        rotated_prev = rotate_jpeg_bytes(bytes(prev_row["data"]), rot_delta, quality=85)
                        if rotated_prev:
                            conn.execute(
                                "DELETE FROM desk_frames WHERE session_id = ? AND kind = 'preview'",
                                (session_id,),
                            )
                            conn.execute(
                                "INSERT INTO desk_frames (session_id, problem_id, kind, seq, data) VALUES (?, '__preview__', 'preview', 1, ?)",
                                (session_id, sqlite3.Binary(rotated_prev)),
                            )
                            s.preview_revision += 1

            if trigger_preview and not s.paused:
                s.pending_camera_cmd = {
                    "id": f"cmd_{secrets.token_hex(4)}",
                    "action": "capture_preview",
                    "ts": now_ts,
                }
            s.updated_at = now_ts
            self._save(conn, s, "camera_settings_updated")
            return s

    def set_live_frame(
        self,
        session: DeskSession | str,
        image_bytes: bytes,
        frame_rotation: int | None = None,
    ) -> int | None:
        """保存单槽纯内存实时预览帧 (/dev/shm, 循环覆盖绝不落盘; 仅首次上线时递增 state_version 避免轮询风暴)."""
        if not image_bytes or len(image_bytes) > 2 * 1024 * 1024:
            return None
        now_ts = _now()
        sid = self._sid(session)
        with self._tx(write=True) as conn:
            s = self._load(conn, sid)
            if not s or s.ended or s.paused:
                return None
            target_rot = int((s.camera_settings or {}).get("rotation", 0) or 0) % 360
            stored_bytes = image_bytes
            if frame_rotation is not None:
                applied = int(frame_rotation) % 360
                fix_delta = (target_rot - applied) % 360
                if fix_delta in (90, 180, 270):
                    from desk_models import rotate_jpeg_bytes

                    fixed = rotate_jpeg_bytes(image_bytes, fix_delta, quality=80)
                    if fixed:
                        stored_bytes = fixed
            conn.execute("DELETE FROM desk_frames WHERE session_id = ? AND kind = 'live'", (sid,))
            conn.execute(
                "INSERT INTO desk_frames (session_id, problem_id, kind, seq, data) VALUES (?, '__live__', 'live', 1, ?)",
                (sid, sqlite3.Binary(stored_bytes)),
            )
            was_live = s.has_live_frame
            was_connected = s.camera_connected
            s.has_live_frame = True
            s.live_revision += 1
            s.live_frame_rotation = target_rot
            s.camera_connected = True
            s.camera_last_seen = now_ts
            s.updated_at = now_ts
            self._save(conn, s, "live_frame_started" if (not was_live or not was_connected) else None)
            return s.live_revision

    def get_live_frame_meta(self, session_id: str, owner_user_id: int) -> dict[str, Any] | None:
        """极轻量只读查询实时画面修订号（供手机观测台零闪烁按需拉帧，绝不触发主屏重渲染）."""
        with self._tx(write=False) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id:
                return None
            cfg = dict(s.camera_settings or {})
            active = bool(s.has_live_frame and not s.paused and not s.ended)
            return {
                "has_live_frame": active,
                "live_revision": int(s.live_revision) if active else 0,
                "live_view": bool(cfg.get("live_view", False) and not s.paused and not s.ended),
                "camera_connected": bool(s.camera_connected),
                "paused": bool(s.paused),
                "ended": bool(s.ended),
                "rotation": int(s.live_frame_rotation) % 360,
            }

    def get_live_frame_with_revision(
        self, session_id: str, owner_user_id: int
    ) -> tuple[int, bytes | None, bool]:
        """读取当前实时帧及修订号；暂停/结束/无权限一律返回 (0, None, False)."""
        with self._tx(write=False) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or s.paused:
                return 0, None, False
            live_view_on = bool((s.camera_settings or {}).get("live_view", False))
            row = conn.execute(
                "SELECT data FROM desk_frames WHERE session_id = ? AND kind = 'live' ORDER BY seq DESC LIMIT 1",
                (session_id,),
            ).fetchone()
            return int(s.live_revision), (bytes(row["data"]) if row else None), live_view_on

    def set_preview_frame(self, session: DeskSession | str, image_bytes: bytes) -> int | None:
        """保存单张纯内存取景校准图 (/dev/shm, 不触发任何模型调用, 开题/暂停/结束即清)."""
        now_ts = _now()
        sid = self._sid(session)
        with self._tx(write=True) as conn:
            s = self._load(conn, sid)
            if not s or s.ended or s.paused:
                return None
            conn.execute("DELETE FROM desk_frames WHERE session_id = ? AND kind = 'preview'", (sid,))
            conn.execute(
                "INSERT INTO desk_frames (session_id, problem_id, kind, seq, data) VALUES (?, '__preview__', 'preview', 1, ?)",
                (sid, sqlite3.Binary(image_bytes)),
            )
            s.has_preview_frame = True
            s.preview_revision += 1
            if s.pending_camera_cmd and s.pending_camera_cmd.get("action") == "capture_preview":
                s.pending_camera_cmd = None
            s.updated_at = now_ts
            self._save(conn, s, "preview_frame_ready")
            return s.preview_revision

    def get_preview_frame_bytes(self, session_id: str, owner_user_id: int) -> bytes | None:
        with self._tx(write=False) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or s.paused:
                return None
            row = conn.execute(
                "SELECT data FROM desk_frames WHERE session_id = ? AND kind = 'preview' ORDER BY seq DESC LIMIT 1",
                (session_id,),
            ).fetchone()
            return bytes(row["data"]) if row else None

    def set_raw_sheet_frame(self, session: DeskSession | str, image_bytes: bytes) -> int | None:
        """保存头顶相机回传的高清四点拉直整页试卷底图 (/dev/shm 纯内存，供整页分诊与自动裁 T0)."""
        if not image_bytes or len(image_bytes) > 12 * 1024 * 1024:
            return None
        now_ts = _now()
        sid = self._sid(session)
        with self._tx(write=True) as conn:
            s = self._load(conn, sid)
            if not s or s.ended or s.paused:
                return None
            conn.execute("DELETE FROM desk_frames WHERE session_id = ? AND kind = 'sheet'", (sid,))
            conn.execute(
                "INSERT INTO desk_frames (session_id, problem_id, kind, seq, data) VALUES (?, '__sheet__', 'sheet', 1, ?)",
                (sid, sqlite3.Binary(image_bytes)),
            )
            s.has_sheet_frame = True
            s.sheet_revision += 1
            s.sheet_items = []
            if s.pending_camera_cmd and s.pending_camera_cmd.get("action") == "capture_sheet":
                s.pending_camera_cmd = None
            s.updated_at = now_ts
            self._save(conn, s, "sheet_frame_ready")
            return s.sheet_revision

    def set_sheet_frame(
        self,
        session_id: str,
        owner_user_id: int,
        image_bytes: bytes,
        sheet_items: list[dict[str, Any]],
    ) -> DeskSession | None:
        """保存整页试卷临时帧与切题题框列表 (/dev/shm 纯内存，跨切题复用，结束会话即销毁)."""
        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended:
                return None
            conn.execute("DELETE FROM desk_frames WHERE session_id = ? AND kind = 'sheet'", (session_id,))
            conn.execute(
                "INSERT INTO desk_frames (session_id, problem_id, kind, seq, data) VALUES (?, '__sheet__', 'sheet', 1, ?)",
                (session_id, sqlite3.Binary(image_bytes)),
            )
            s.has_sheet_frame = True
            s.sheet_revision += 1
            s.sheet_items = list(sheet_items)
            if s.pending_camera_cmd and s.pending_camera_cmd.get("action") == "capture_sheet":
                s.pending_camera_cmd = None
            s.updated_at = now_ts
            self._save(conn, s, "sheet_scanned")
            return s

    def mark_sheet_item_status(
        self, session_id: str, owner_user_id: int, item_id: str, status: str
    ) -> None:
        """做完/止损某题时同步更新整页题图上对应题框状态 (done / parked)."""
        if not item_id or status not in ("pending", "done", "parked"):
            return
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or not s.sheet_items:
                return
            changed = False
            for it in s.sheet_items:
                if it.get("id") == item_id:
                    it["status"] = status
                    changed = True
                    break
            if changed:
                s.updated_at = _now()
                self._save(conn, s, "sheet_item_updated")

    def get_sheet_frame_bytes(self, session_id: str, owner_user_id: int) -> bytes | None:
        with self._tx(write=False) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended:
                return None
            row = conn.execute(
                "SELECT data FROM desk_frames WHERE session_id = ? AND kind = 'sheet' ORDER BY seq DESC LIMIT 1",
                (session_id,),
            ).fetchone()
            return bytes(row["data"]) if row else None

    def get_pending_camera_command(self, session_id: str, ack_cmd_id: str | None = None) -> dict[str, Any] | None:
        """高频相机轮询优先走纯只读快路径；仅当需要 ack 或清理过期指令时才开写事务，消除 99% 的写锁竞争."""
        now_ts = _now()
        with self._tx(write=False) as conn:
            s = self._load(conn, session_id)
            if not s or s.ended:
                return None
            cmd = s.pending_camera_cmd
            if not cmd:
                return None
            expired = (now_ts - float(cmd.get("ts", 0))) > CAMERA_CMD_TTL_SEC
            should_clear = expired or (ack_cmd_id is not None and cmd.get("id") == ack_cmd_id)
            if not should_clear:
                return dict(cmd)

        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.ended:
                return None
            cmd = s.pending_camera_cmd
            if not cmd:
                return None
            if (now_ts - float(cmd.get("ts", 0))) > CAMERA_CMD_TTL_SEC or (
                ack_cmd_id and cmd.get("id") == ack_cmd_id
            ):
                s.pending_camera_cmd = None
                self._save(conn, s)
                return None
            return dict(cmd)

    def verify_camera_token(self, session_id: str, token: str | None) -> DeskSession | None:
        """只读校验 camera_token; 仅当心跳超过 15s 或离线重连时才开写事务更新 camera_last_seen (避免轮询写锁放大)."""
        if not token:
            return None
        now_ts = _now()
        with self._tx(write=False) as conn:
            s = self._load(conn, session_id)
            if not s or s.ended or not s.camera_token:
                return None
            if not secrets.compare_digest(s.camera_token, token):
                return None
            need_heartbeat_write = (not s.camera_connected) or ((now_ts - s.camera_last_seen) >= 15.0)
        if not need_heartbeat_write:
            return s
        with self._tx(write=True) as conn:
            fresh = self._load(conn, session_id)
            if not fresh or fresh.ended or not fresh.camera_token:
                return None
            if not secrets.compare_digest(fresh.camera_token, token):
                return None
            fresh.camera_last_seen = now_ts
            fresh.camera_connected = True
            self._save(conn, fresh)
            return fresh

    def _end_session_in_tx(self, conn: sqlite3.Connection, s: DeskSession) -> None:
        s.ended = True
        s.paused = True
        s.camera_connected = False
        s.camera_token = None
        s.camera_telemetry = None
        s.pending_camera_cmd = None
        s.pending_clean_crop = None
        s.has_preview_frame = False
        s.has_live_frame = False
        cfg = dict(s.camera_settings or {})
        cfg["live_view"] = False
        s.camera_settings = cfg
        s.has_sheet_frame = False
        s.sheet_items = []
        s.pair_code = ""
        s.pair_code_expires_at = 0.0
        self._reset_rtc_state(s)
        s.translate_state = {}
        if s.problem:
            s.problem.wipe_ephemeral()
        conn.execute("DELETE FROM desk_frames WHERE session_id = ?", (s.session_id,))
        self._save(conn, s, "session_ended")

    def end_session(self, session_id: str, owner_user_id: int) -> bool:
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id:
                return False
            self._end_session_in_tx(conn, s)
            return True

    # -------- 题目切换与暂停 --------

    def start_problem(
        self,
        session_id: str,
        owner_user_id: int,
        label: str = "",
        preset: str = "standard",
        early_min: int | None = None,
        late_min: int | None = None,
        max_hints: int | None = None,
        source_mistake_id: int | None = None,
        source_log_id: int | None = None,
        plan_item_id: str | None = None,
        redo_mode: str = "",
        subject: str | None = None,
    ) -> DeskSession | None:
        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended:
                return None
            conn.execute("DELETE FROM desk_frames WHERE session_id = ? AND kind NOT IN ('sheet', 'live')", (session_id,))
            s.has_preview_frame = False
            s.problem_seq += 1
            chosen_preset = preset if preset in PRESET_MINUTES else "standard"
            def_early, def_late = PRESET_MINUTES[chosen_preset]
            e_min = max(2, min(12, int(early_min))) if early_min is not None else def_early
            l_min = max(e_min + 2, min(25, int(late_min))) if late_min is not None else def_late
            eff_max_hints = (
                max(0, min(MAX_HINTS_PER_PROBLEM, int(max_hints)))
                if max_hints is not None
                else MAX_HINTS_PER_PROBLEM
            )
            eff_redo_mode = redo_mode if redo_mode in ("", "fading_1", "solo_0") else ""
            raw_sub = str(subject or s.default_subject or "数学").strip()
            eff_subject = "科学" if raw_sub == "科学" else "数学"
            s.default_subject = eff_subject
            prob_label = (label or "").strip()[:24] or f"第 {s.problem_seq} 题"
            s.problem = ProblemState(
                problem_id=f"p_{s.problem_seq}_{secrets.token_hex(4)}",
                label=prob_label,
                subject=eff_subject,
                preset=chosen_preset,
                early_min=e_min,
                late_min=l_min,
                max_hints=eff_max_hints,
                source_mistake_id=int(source_mistake_id) if source_mistake_id is not None else None,
                source_log_id=int(source_log_id) if source_log_id is not None else None,
                plan_item_id=(str(plan_item_id).strip()[:32] or None) if plan_item_id else None,
                redo_mode=eff_redo_mode,
                started_at=now_ts,
                last_tick_at=now_ts,
                last_progress_at=now_ts,
            )
            s.paused = False
            s.occluded = False
            s.updated_at = now_ts
            self._save(conn, s, "problem_started")
            return s

    def seed_problem_extract(
        self,
        session_id: str,
        problem_id: str,
        extract: dict[str, Any],
        *,
        start_solving: bool = False,
    ) -> bool:
        """无原图旧错题重做时直接预填题干上下文（不覆盖已有原题识别）."""
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.ended or not s.problem or s.problem.problem_id != problem_id:
                return False
            s.problem.problem_extract = extract
            if start_solving:
                s.problem.blueprint_status = "solving"
            s.updated_at = _now()
            self._save(conn, s, "problem_seeded")
            return True

    def set_paused(self, session_id: str, owner_user_id: int, paused: bool) -> DeskSession | None:
        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended:
                return None
            s.sync_clock(now_ts)
            s.paused = bool(paused)
            if s.paused:
                conn.execute(
                    "DELETE FROM desk_frames WHERE session_id = ? AND kind IN ('draft', 'preview', 'live', 'translate')",
                    (session_id,),
                )
                s.has_preview_frame = False
                s.has_live_frame = False
                s.pending_clean_crop = None
                cfg = dict(s.camera_settings or {})
                cfg["live_view"] = False
                s.camera_settings = cfg
                self._reset_rtc_state(s)
                s.translate_state = {}
            if s.problem:
                if s.paused:
                    s.problem.draft_frame_count = 0
                    s.problem.last_draft_analysis = None
                    s.problem.cached_draft_revision = -1
                    s.problem.pending_invite = None
                    s.problem.draft_revision += 1
                else:
                    s.problem.last_tick_at = now_ts
                    s.problem.last_progress_at = now_ts
            s.updated_at = now_ts
            self._save(conn, s, "paused" if s.paused else "resumed")
            return s

    def dismiss_invite(self, session_id: str, owner_user_id: int) -> DeskSession | None:
        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or not s.problem:
                return None
            s.problem.pending_invite = None
            s.problem.cooldown_until = now_ts + INVITE_COOLDOWN_SEC
            s.updated_at = now_ts
            self._save(conn, s, "invite_dismissed")
            return s

    def dismiss_slip_alert(self, session_id: str, owner_user_id: int) -> DeskSession | None:
        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or not s.problem:
                return None
            s.problem.slip_alert = None
            s.updated_at = now_ts
            self._save(conn, s, "slip_dismissed")
            return s

    def withdraw_last_hint(self, session_id: str, owner_user_id: int) -> DeskSession | None:
        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or not s.problem:
                return None
            if s.problem.hints_given:
                s.problem.hints_given.pop()
            s.problem.misread_count += 1
            s.problem.pending_invite = None
            s.problem.draft_revision += 1
            s.updated_at = now_ts
            self._save(conn, s, "hint_withdrawn")
            return s

    # -------- 帧与预解状态更新 --------

    def set_clean_frame(
        self,
        session: DeskSession | str,
        image_bytes: bytes,
        expected_problem_id: str | None = None,
    ) -> tuple[str, int] | None:
        now_ts = _now()
        sid = self._sid(session)
        with self._tx(write=True) as conn:
            s = self._load(conn, sid)
            if not s or s.ended or s.paused:
                return None
            if expected_problem_id is not None:
                if not s.problem or s.problem.problem_id != expected_problem_id:
                    return None
            if s.problem is None:
                s.problem_seq += 1
                s.problem = ProblemState(
                    problem_id=f"p_{s.problem_seq}_{secrets.token_hex(4)}",
                    label=f"第 {s.problem_seq} 题",
                    subject=s.default_subject,
                    started_at=now_ts,
                    last_tick_at=now_ts,
                    last_progress_at=now_ts,
                )
            p = s.problem
            conn.execute(
                "DELETE FROM desk_frames WHERE session_id = ? AND kind = 'clean'", (sid,)
            )
            conn.execute(
                "INSERT INTO desk_frames (session_id, problem_id, kind, seq, data) VALUES (?, ?, 'clean', 1, ?)",
                (sid, p.problem_id, sqlite3.Binary(image_bytes)),
            )
            p.has_clean_frame = True
            p.clean_revision += 1
            p.blueprint = None
            p.problem_extract = None
            p.blueprint_status = "extracting"
            p.draft_revision += 1
            if s.pending_camera_cmd and s.pending_camera_cmd.get("action") == "capture_clean":
                s.pending_camera_cmd = None
            s.updated_at = now_ts
            self._save(conn, s, "clean_frame_locked")
            return p.problem_id, p.draft_revision

    def update_problem_extract(self, session_id: str, problem_id: str, extract: dict[str, Any]) -> bool:
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.ended or s.paused or not s.problem or s.problem.problem_id != problem_id:
                return False
            s.problem.problem_extract = extract
            ext_sub = str(extract.get("subject") or "").strip()
            if ext_sub in ("数学", "科学"):
                s.problem.subject = ext_sub
            s.problem.blueprint_status = "solving"
            s.updated_at = _now()
            self._save(conn, s, "problem_extracted")
            return True

    def store_verification(
        self, session_id: str, owner_user_id: int, problem_id: str, verification: dict[str, Any]
    ) -> bool:
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or not s.problem:
                return False
            if s.problem.problem_id != problem_id:
                return False
            s.problem.last_verification = dict(verification)
            s.updated_at = _now()
            self._save(conn, s, "solution_verified")
            return True

    def update_blueprint(
        self, session_id: str, problem_id: str, blueprint: dict[str, Any] | None, ok: bool
    ) -> bool:
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.ended or not s.problem or s.problem.problem_id != problem_id:
                return False
            s.problem.blueprint = blueprint if ok else None
            s.problem.blueprint_status = "ready" if ok else "failed"
            s.updated_at = _now()
            self._save(conn, s, "blueprint_ready" if ok else "blueprint_failed")
            return True

    def push_draft_frame(
        self, session: DeskSession | str, image_bytes: bytes, has_new_stroke: bool = True
    ) -> int | None:
        now_ts = _now()
        sid = self._sid(session)
        with self._tx(write=True) as conn:
            s = self._load(conn, sid)
            if not s or s.ended or s.paused or not s.problem:
                return None
            p = s.problem
            p.draft_seq += 1
            conn.execute(
                "INSERT INTO desk_frames (session_id, problem_id, kind, seq, data) VALUES (?, ?, 'draft', ?, ?)",
                (sid, p.problem_id, p.draft_seq, sqlite3.Binary(image_bytes)),
            )
            # 仅保留最近 MAX_DRAFT_FRAMES 张草稿图
            conn.execute(
                """DELETE FROM desk_frames
                   WHERE session_id = ? AND problem_id = ? AND kind = 'draft'
                     AND seq NOT IN (
                         SELECT seq FROM desk_frames
                         WHERE session_id = ? AND problem_id = ? AND kind = 'draft'
                         ORDER BY seq DESC LIMIT ?
                     )""",
                (sid, p.problem_id, sid, p.problem_id, MAX_DRAFT_FRAMES),
            )
            p.draft_frame_count = conn.execute(
                "SELECT COUNT(*) FROM desk_frames WHERE session_id = ? AND problem_id = ? AND kind = 'draft'",
                (sid, p.problem_id),
            ).fetchone()[0]
            p.draft_revision += 1
            if has_new_stroke:
                p.last_progress_at = now_ts
                p.pending_invite = None
                p.slip_alert = None
                p.last_verification = None
            if s.pending_camera_cmd and s.pending_camera_cmd.get("action") == "capture_draft":
                s.pending_camera_cmd = None
            s.occluded = False
            s.updated_at = now_ts
            self._save(conn, s, "draft_stroke" if has_new_stroke else "draft_synced")
            return p.draft_revision

    def retry_presolve_snapshot(
        self, session_id: str, owner_user_id: int
    ) -> tuple[dict[str, Any] | None, str | None]:
        """复用 /dev/shm 中已锁定的干净原题图原地重跑 T0 识题与蓝图预解（无需重拍）."""
        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended:
                return None, "session_not_found"
            if s.paused:
                return None, "session_paused"
            p = s.problem
            if not p:
                return None, "no_active_problem"
            if p.blueprint_status in ("extracting", "solving"):
                return None, "presolve_in_progress"
            if p.blueprint_status == "ready" and (p.problem_extract or {}).get("legible", True) is not False:
                return None, "presolve_already_ready"
            row = conn.execute(
                "SELECT data FROM desk_frames WHERE session_id = ? AND problem_id = ? AND kind = 'clean' ORDER BY seq DESC LIMIT 1",
                (session_id, p.problem_id),
            ).fetchone()
            if not row:
                return None, "no_clean_frame"
            clean_bytes = bytes(row["data"])
            p.blueprint = None
            p.blueprint_status = "extracting"
            s.updated_at = now_ts
            self._save(conn, s, "presolve_retrying")
            return {
                "session_id": s.session_id,
                "problem_id": p.problem_id,
                "label": p.label,
                "clean_frame_bytes": clean_bytes,
                "state": s.public_state(now_ts),
            }, None

    def get_clean_frame_bytes(self, session_id: str, owner_user_id: int) -> bytes | None:
        with self._tx(write=False) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or not s.problem:
                return None
            row = conn.execute(
                "SELECT data FROM desk_frames WHERE session_id = ? AND problem_id = ? AND kind = 'clean' ORDER BY seq DESC LIMIT 1",
                (session_id, s.problem.problem_id),
            ).fetchone()
            return bytes(row["data"]) if row else None

    def get_latest_draft_frame_bytes(self, session_id: str, owner_user_id: int) -> bytes | None:
        with self._tx(write=False) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or s.paused or not s.problem:
                return None
            row = conn.execute(
                "SELECT data FROM desk_frames WHERE session_id = ? AND problem_id = ? AND kind = 'draft' ORDER BY seq DESC LIMIT 1",
                (session_id, s.problem.problem_id),
            ).fetchone()
            return bytes(row["data"]) if row else None

    def claim_draft_preanalyze(
        self, session: DeskSession | str, min_interval_sec: float = 12.0, now_ts: float | None = None
    ) -> dict[str, Any] | None:
        now_ts = now_ts or _now()
        sid = self._sid(session)
        with self._tx(write=True) as conn:
            s = self._load(conn, sid)
            if not s or s.ended or s.paused or s.occluded or not s.problem:
                return None
            p = s.problem
            if p.draft_frame_count <= 0:
                return None
            if (now_ts - p.last_preanalyze_at) < min_interval_sec:
                return None
            clean_row = conn.execute(
                "SELECT data FROM desk_frames WHERE session_id = ? AND problem_id = ? AND kind = 'clean' ORDER BY seq DESC LIMIT 1",
                (sid, p.problem_id),
            ).fetchone()
            draft_rows = conn.execute(
                "SELECT data FROM desk_frames WHERE session_id = ? AND problem_id = ? AND kind = 'draft' ORDER BY seq DESC LIMIT 2",
                (sid, p.problem_id),
            ).fetchall()
            if not draft_rows:
                return None
            p.last_preanalyze_at = now_ts
            self._save(conn, s)
            return {
                "session_id": s.session_id,
                "problem_id": p.problem_id,
                "subject": p.subject,
                "draft_revision": p.draft_revision,
                "clean_frame_bytes": bytes(clean_row["data"]) if clean_row else None,
                "draft_frames": [bytes(r["data"]) for r in reversed(draft_rows)],
                "problem_extract": dict(p.problem_extract) if p.problem_extract else {},
            }

    def store_draft_preanalysis(
        self,
        session_id: str,
        problem_id: str,
        revision: int,
        analysis: dict[str, Any],
        now_ts: float | None = None,
    ) -> bool:
        now_ts = now_ts or _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.ended or s.paused or not s.problem:
                return False
            p = s.problem
            if p.problem_id != problem_id or p.draft_revision != revision:
                return False
            p.last_draft_analysis = analysis
            p.cached_draft_revision = revision
            s.updated_at = now_ts

            slip = analysis.get("suspected_copy_or_sign_error") or {}
            elapsed = s.effective_elapsed_sec(now_ts)
            slip_found = isinstance(slip, dict) and slip.get("found") is True
            raw_conf = slip.get("confidence", 0.85) if isinstance(slip, dict) else 0.0
            try:
                slip_conf = float(raw_conf)
            except (TypeError, ValueError):
                slip_conf = 0.85

            event_type = "draft_analyzed"
            if slip_found and not s.occluded:
                line_ref = str(slip.get("line_ref") or "").strip()[:16]
                detail = str(slip.get("detail") or "").strip()[:36]
                slip_key = f"{line_ref}|{detail[:20]}"
                raw_bbox = slip.get("focus_bbox")
                clean_bbox = None
                if isinstance(raw_bbox, (list, tuple)) and len(raw_bbox) == 4:
                    try:
                        x1, y1, x2, y2 = [float(c) for c in raw_bbox]
                        if all(0.0 <= c <= 1.0 for c in (x1, y1, x2, y2)) and x2 > x1 and y2 > y1:
                            clean_bbox = [round(x1, 4), round(y1, 4), round(x2, 4), round(y2, 4)]
                    except (TypeError, ValueError):
                        clean_bbox = None

                # 防呆静默哨兵：高置信度低级算术/符号/抄错，20 秒后即可出顶部轻胶囊（不占提示次数，不打断思考）
                if (
                    s.slip_sentinel_enabled
                    and slip_conf >= 0.72
                    and elapsed >= 20
                    and slip_key != p.last_slip_key
                ):
                    p.last_slip_key = slip_key
                    if line_ref and detail:
                        capsule_msg = f"轻复核：{line_ref} 的{detail[:18]}"
                    elif line_ref:
                        capsule_msg = f"轻复核：草稿 {line_ref} 的符号或数字可再看一眼"
                    else:
                        capsule_msg = "轻复核：草稿里有个符号或抄题细节可再看一眼"
                    p.slip_alert = {
                        "id": f"slip_{revision}_{secrets.token_hex(3)}",
                        "line_ref": line_ref or "草稿疑点行",
                        "message": capsule_msg[:42],
                        "focus_bbox": clean_bbox,
                        "revision": revision,
                        "created_at": int(now_ts * 1000),
                    }
                    event_type = "slip_alert_ready"

                if (
                    elapsed >= 120
                    and not p.early_slip_reminded
                    and not p.pending_invite
                    and len(p.hints_given) < p.max_hints
                    and now_ts >= p.cooldown_until
                ):
                    p.early_slip_reminded = True
                    msg = (
                        f"{line_ref} 有个数字或符号细节，要核对一下吗？"
                        if line_ref
                        else "草稿前面有个数字或符号细节，要核对一下吗？"
                    )
                    p.pending_invite = {
                        "kind": "copy_slip",
                        "message": msg,
                        "created_at": int(now_ts * 1000),
                    }
                    event_type = "invite_ready"

            self._save(conn, s, event_type)
            return True

    # -------- 端侧观察状态机 (潜 Trigger) --------

    def record_observation(
        self,
        session: DeskSession | str,
        event: str,
        now_ts: float | None = None,
        now_dt: dt.datetime | None = None,
    ) -> dict[str, Any]:
        now_ts = now_ts or _now()
        sid = self._sid(session)
        with self._tx(write=True) as conn:
            s = self._load(conn, sid)
            if not s or s.ended or s.paused or not s.problem:
                return {"action": "noop", "reason": "inactive"}

            p = s.problem
            s.sync_clock(now_ts)
            s.updated_at = now_ts

            if event in ("hand_occluded", "paper_moved"):
                s.occluded = True
                self._save(conn, s, "occluded")
                return {"action": "freeze", "reason": event}

            if event == "new_stroke":
                s.occluded = False
                p.last_progress_at = now_ts
                p.pending_invite = None
                p.slip_alert = None
                p.last_verification = None
                p.draft_revision += 1
                self._save(conn, s, "progress_detected")
                return {"action": "progress"}

            if event == "visible":
                if s.occluded:
                    s.occluded = False
                    p.last_tick_at = now_ts
                    self._save(conn, s, "visible_restored")

            if event == "repeated_erase":
                s.occluded = False
                p.erase_events += 1

            if s.occluded:
                self._save(conn, s)
                return {"action": "freeze", "reason": "occluded"}

            elapsed = s.effective_elapsed_sec(now_ts)
            late_sec = s.effective_late_min(now_dt) * 60
            early_sec = p.early_min * 60

            if elapsed >= late_sec and not p.late_reminded:
                p.late_reminded = True
                p.pending_invite = {
                    "kind": "time_check",
                    "message": "留一点时间给后面的题，这题有新方向了吗？",
                    "created_at": int(now_ts * 1000),
                }
                self._save(conn, s, "invite_ready")
                return {"action": "invite", "kind": "time_check"}

            if elapsed < early_sec:
                self._save(conn, s)
                return {"action": "protect", "elapsed_sec": int(elapsed)}

            if p.pending_invite or len(p.hints_given) >= p.max_hints or now_ts < p.cooldown_until:
                self._save(conn, s)
                return {"action": "quiet"}

            if p.invite_count == 0:
                stalled_sec = now_ts - p.last_progress_at
                should_invite = (
                    s.experiment_mode == "A_timer"
                    or stalled_sec >= STALL_WINDOW_SEC
                    or p.erase_events >= 2
                )
                if should_invite:
                    p.invite_count += 1
                    p.pending_invite = {
                        "kind": "hint_invite",
                        "message": "要一点提示吗？",
                        "created_at": int(now_ts * 1000),
                    }
                    self._save(conn, s, "invite_ready")
                    return {"action": "invite", "kind": "hint_invite"}

            self._save(conn, s)
            return {"action": "quiet"}

    # -------- 提示请求快照与提交 (跨 worker 原子防竞态) --------

    def snapshot_for_hint(
        self,
        session_id: str,
        owner_user_id: int,
        problem_id: str | None,
        request_seq: int,
    ) -> tuple[dict[str, Any] | None, str | None]:
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended:
                return None, "session_not_found"
            if s.paused:
                return None, "session_paused"
            p = s.problem
            if not p:
                return None, "no_active_problem"
            if problem_id and p.problem_id != problem_id:
                return None, "problem_mismatch"
            if request_seq and request_seq <= p.last_request_seq:
                return None, "duplicate_request_seq"
            if len(p.hints_given) >= p.max_hints:
                return None, "hint_limit_reached"

            if request_seq:
                p.last_request_seq = request_seq
                self._save(conn, s)

            clean_row = conn.execute(
                "SELECT data FROM desk_frames WHERE session_id = ? AND problem_id = ? AND kind = 'clean' ORDER BY seq DESC LIMIT 1",
                (session_id, p.problem_id),
            ).fetchone()
            draft_rows = conn.execute(
                "SELECT data FROM desk_frames WHERE session_id = ? AND problem_id = ? AND kind = 'draft' ORDER BY seq ASC",
                (session_id, p.problem_id),
            ).fetchall()

            return {
                "session_id": s.session_id,
                "problem_id": p.problem_id,
                "subject": p.subject,
                "draft_revision": p.draft_revision,
                "clean_frame_bytes": bytes(clean_row["data"]) if clean_row else None,
                "draft_frames": [bytes(r["data"]) for r in draft_rows],
                "problem_extract": dict(p.problem_extract) if p.problem_extract else {},
                "blueprint": dict(p.blueprint) if p.blueprint else None,
                "blueprint_status": p.blueprint_status,
                "cached_draft_analysis": (
                    dict(p.last_draft_analysis)
                    if (p.last_draft_analysis and p.cached_draft_revision == p.draft_revision)
                    else None
                ),
                "previous_hints": [h["question"] for h in p.hints_given],
                "next_level": min(max(1, p.max_hints), len(p.hints_given) + 1),
                "max_hints": p.max_hints,
            }, None

    def get_problem_presolve_state(
        self, session_id: str, owner_user_id: int, problem_id: str
    ) -> tuple[str, dict[str, Any], dict[str, Any] | None]:
        """读取最新 T0 预解状态, 供求助接口在 T0 进行中短暂等待几秒以拿到完整蓝图."""
        with self._tx(write=False) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or not s.problem:
                return "inactive", {}, None
            p = s.problem
            if p.problem_id != problem_id:
                return "changed", {}, None
            return (
                p.blueprint_status,
                dict(p.problem_extract) if p.problem_extract else {},
                dict(p.blueprint) if p.blueprint else None,
            )

    def get_fresh_cached_draft_analysis(
        self, session_id: str, owner_user_id: int, problem_id: str, expected_revision: int
    ) -> dict[str, Any] | None:
        """在等待 T0 期间若后台草稿预分析恰好落盘，供求助链路二次命中缓存，省去重复视觉调用."""
        with self._tx(write=False) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or s.paused or not s.problem:
                return None
            p = s.problem
            if (
                p.problem_id == problem_id
                and p.draft_revision == expected_revision
                and p.last_draft_analysis is not None
                and p.cached_draft_revision == expected_revision
            ):
                return dict(p.last_draft_analysis)
            return None

    def commit_hint_if_fresh(
        self,
        session_id: str,
        owner_user_id: int,
        expected_problem_id: str,
        expected_revision: int,
        result: dict[str, Any],
    ) -> tuple[bool, dict[str, Any]]:
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or s.ended or s.paused or not s.problem:
                return False, {"action": "stale_discarded", "reason": "inactive_or_paused", "revision": expected_revision}
            p = s.problem
            if p.problem_id != expected_problem_id or p.draft_revision != expected_revision:
                return False, {
                    "action": "stale_discarded",
                    "reason": "draft_or_problem_changed",
                    "revision": p.draft_revision,
                }

            action = result.get("action", "ask_question")
            p.pending_invite = None
            if action == "ask_question":
                if len(p.hints_given) >= p.max_hints:
                    return False, {"action": "limit_reached", "revision": p.draft_revision}
                entry = {
                    "level": result["hint_level"],
                    "question": result["question"],
                    "reason_tag": result.get("reason_tag", ""),
                    "region": result.get("region"),
                    "draft_region": result.get("draft_region"),
                    "micro_board": result.get("micro_board"),
                    "show_clean_diagram": bool(result.get("show_clean_diagram", False)),
                    "source": result.get("source", "qwen"),
                    "ts": int(_now() * 1000),
                }
                p.hints_given.append(entry)
                result["hints_used"] = len(p.hints_given)
                result["max_hints"] = p.max_hints
                event_name = "hint_delivered"
            else:
                result["hints_used"] = len(p.hints_given)
                result["max_hints"] = p.max_hints
                event_name = "hint_response"

            result["revision"] = p.draft_revision
            s.updated_at = _now()
            self._save(conn, s, event_name)
            return True, result

    def finish_problem_snapshot(
        self,
        session_id: str,
        owner_user_id: int,
        include_clean_frame: bool = False,
    ) -> dict[str, Any] | None:
        now_ts = _now()
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if not s or s.owner_user_id != owner_user_id or not s.problem:
                return None
            elapsed = int(s.sync_clock(now_ts))
            p = s.problem
            extract = p.problem_extract or {}
            blueprint = p.blueprint or {}
            clean_bytes: bytes | None = None
            if include_clean_frame and p.has_clean_frame:
                row = conn.execute(
                    """SELECT data FROM desk_frames
                       WHERE session_id = ? AND problem_id = ? AND kind = 'clean'
                       ORDER BY seq DESC LIMIT 1""",
                    (session_id, p.problem_id),
                ).fetchone()
                if row and row["data"]:
                    clean_bytes = bytes(row["data"])
            snap = {
                "experiment_mode": s.experiment_mode,
                "problem_label": p.label,
                "subject": p.subject,
                "topic_tag": extract.get("topic_tag", ""),
                "problem_text": extract.get("problem_text", ""),
                "duration_sec": elapsed,
                "hints_count": len(p.hints_given),
                "hints_given": [str(h.get("question") or "") for h in p.hints_given if h.get("question")],
                "hint_reason_tags": [str(h.get("reason_tag") or "") for h in p.hints_given if h.get("reason_tag")],
                "misread_count": p.misread_count,
                "transfer_prompt": blueprint.get("transfer_prompt", ""),
                "clean_frame_bytes": clean_bytes,
                "source_mistake_id": p.source_mistake_id,
                "source_log_id": p.source_log_id,
                "plan_item_id": p.plan_item_id,
                "redo_mode": p.redo_mode,
                "max_hints": p.max_hints,
            }
            conn.execute("DELETE FROM desk_frames WHERE session_id = ? AND kind NOT IN ('sheet', 'live')", (session_id,))
            p.wipe_ephemeral()
            s.problem = None
            s.paused = False
            s.occluded = False
            s.updated_at = now_ts
            self._save(conn, s, "problem_finished")
            return snap

    def set_problem_elapsed_for_test(self, session_id: str, owner_user_id: int, elapsed_sec: float) -> None:
        """仅供单元测试推进活跃计时."""
        with self._tx(write=True) as conn:
            s = self._load(conn, session_id)
            if s and s.owner_user_id == owner_user_id and s.problem:
                s.problem.active_elapsed_sec = float(elapsed_sec)
                self._save(conn, s)


# 全局单例
desk_store = DeskSessionStore()
