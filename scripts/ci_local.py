#!/usr/bin/env python3
"""Parallel local / Mac Studio CI runner for `edu` (下一笔 / EduMobile) with tree-SHA receipts.

Usage:
    python3 scripts/ci_local.py --scoped [--base origin/main]
    python3 scripts/ci_local.py --full
    python3 scripts/ci_local.py --lanes backend,mobile,frontend,deploy
    python3 scripts/ci_local.py --check
"""
from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parent.parent
CACHE_DIR = Path(os.environ.get("EDU_CI_LOCAL_HOME", str(Path.home() / ".cache" / "edu" / "ci-local")))
RECEIPTS_DIR = CACHE_DIR / "receipts"
LOGS_DIR = CACHE_DIR / "logs"

ALL_LANES = ("backend", "frontend", "mobile", "deploy")


def _git(*args: str) -> str:
    return subprocess.check_output(["git", "-C", str(REPO), *args], text=True).strip()


def _detect_python() -> str:
    for cand in (
        REPO / "backend" / ".venv" / "bin" / "python",
        REPO / ".venv" / "bin" / "python",
        REPO / "venv" / "bin" / "python",
    ):
        if cand.is_file():
            return str(cand)
    return sys.executable or shutil.which("python3") or "python3"


def _changed_files(base: str) -> list[str]:
    files: set[str] = set()
    try:
        out = _git("diff", "--name-only", f"{base}...HEAD")
        files.update(line.strip() for line in out.splitlines() if line.strip())
    except Exception:
        pass
    try:
        out = _git("status", "--porcelain")
        for line in out.splitlines():
            if len(line) > 3:
                files.add(line[3:].strip().split(" -> ")[-1])
    except Exception:
        pass
    return sorted(files)


def _select_scoped_lanes(base: str) -> list[str]:
    changed = _changed_files(base)
    if not changed:
        return list(ALL_LANES)
    lanes: list[str] = []
    if any(f.startswith("backend/") for f in changed):
        lanes.append("backend")
    if any(f.startswith("frontend/") for f in changed):
        lanes.append("frontend")
    if any(f.startswith("mobile/") for f in changed):
        lanes.append("mobile")
    if any(f.startswith("deploy/") or f == "mobile/ios/EduMobile/Info.plist" for f in changed):
        lanes.append("deploy")
    return lanes or ["backend"]


def _build_env() -> dict[str, str]:
    env = os.environ.copy()
    extra_paths = [
        "/opt/homebrew/opt/ruby@3.3/bin",
        "/opt/homebrew/bin",
        str(Path.home() / ".volta" / "bin"),
        "/usr/local/bin",
    ]
    cur = env.get("PATH", "")
    env["PATH"] = ":".join([p for p in extra_paths if os.path.isdir(p)] + [cur])
    return env


def _run_step(name: str, cmd: list[str], cwd: Path, env: dict[str, str], log_path: Path) -> dict[str, Any]:
    t0 = time.monotonic()
    proc = subprocess.run(cmd, cwd=str(cwd), env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    dur = round(time.monotonic() - t0, 2)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_text(proc.stdout or "", encoding="utf-8")
    return {
        "name": name,
        "cmd": cmd,
        "exit_code": proc.returncode,
        "duration_sec": dur,
        "log": str(log_path),
        "tail": "\n".join((proc.stdout or "").splitlines()[-20:]) if proc.returncode != 0 else "",
    }


def _run_lane(lane: str, run_id: str, env: dict[str, str]) -> dict[str, Any]:
    py = _detect_python()
    steps: list[tuple[str, list[str], Path]] = []
    if lane == "backend":
        steps = [
            ("backend-pytest", [py, "-m", "pytest", "-q"], REPO / "backend"),
        ]
    elif lane == "frontend":
        if (REPO / "frontend" / "node_modules").is_dir():
            steps = [
                ("frontend-test", ["npm", "test", "--", "--run"], REPO / "frontend"),
                ("frontend-build", ["npm", "run", "build"], REPO / "frontend"),
            ]
        else:
            return {"lane": lane, "ok": True, "skipped": True, "reason": "frontend/node_modules not installed", "steps": []}
    elif lane == "mobile":
        if (REPO / "mobile" / "node_modules").is_dir():
            steps = [
                ("mobile-tsc", ["npx", "tsc", "--noEmit"], REPO / "mobile"),
                ("mobile-jest", ["npm", "test", "--", "--watchAll=false"], REPO / "mobile"),
            ]
        else:
            return {"lane": lane, "ok": True, "skipped": True, "reason": "mobile/node_modules not installed", "steps": []}
    elif lane == "deploy":
        steps = [
            ("testflight-config", ["bash", "deploy/test_testflight_config.sh"], REPO),
            ("push-config", ["bash", "deploy/test_push_config.sh"], REPO),
        ]

    results = []
    ok = True
    for sname, cmd, cwd in steps:
        log_path = LOGS_DIR / f"{run_id}-{sname}.log"
        res = _run_step(sname, cmd, cwd, env, log_path)
        results.append(res)
        if res["exit_code"] != 0:
            ok = False
            break
    return {"lane": lane, "ok": ok, "skipped": False, "steps": results}


def _tree_fingerprint() -> tuple[str, str, bool]:
    head = _git("rev-parse", "HEAD")
    tree = _git("rev-parse", "HEAD^{tree}")
    dirty = bool(_git("status", "--porcelain"))
    if dirty:
        h = hashlib.sha256()
        h.update(tree.encode())
        h.update(_git("diff").encode("utf-8", errors="ignore"))
        tree = f"dirty-{h.hexdigest()[:16]}"
    return head, tree, dirty


def main() -> int:
    parser = argparse.ArgumentParser(description="Parallel local / Mac Studio CI for edu")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--scoped", action="store_true", help="Run only lanes touched since --base")
    group.add_argument("--full", action="store_true", help="Run all lanes (backend, frontend, mobile, deploy)")
    group.add_argument("--lanes", default="", help="Comma-separated explicit lane list")
    group.add_argument("--check", action="store_true", help="Check if clean HEAD tree already has a passed receipt")
    parser.add_argument("--base", default="origin/main", help="Base ref for --scoped diff")
    parser.add_argument("--wait", action="store_true", help="Accepted for cluster-ctl compatibility")
    args = parser.parse_args()

    head, tree, dirty = _tree_fingerprint()
    RECEIPTS_DIR.mkdir(parents=True, exist_ok=True)
    receipt_path = RECEIPTS_DIR / f"{tree}.json"

    if args.check:
        if not dirty and receipt_path.is_file():
            rec = json.loads(receipt_path.read_text(encoding="utf-8"))
            if rec.get("ok"):
                print(json.dumps(rec, ensure_ascii=False, indent=2))
                return 0
        print(f"No passing receipt for tree {tree}")
        return 1

    if args.lanes:
        lanes = [x.strip() for x in args.lanes.split(",") if x.strip() in ALL_LANES]
    elif args.scoped:
        lanes = _select_scoped_lanes(args.base)
    else:
        lanes = list(ALL_LANES)

    run_id = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    env = _build_env()
    t0 = time.monotonic()
    print(f"==> edu ci_local [{platform.node()}] lanes={','.join(lanes)} head={head[:8]} dirty={dirty}", flush=True)

    lane_results: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(lanes) or 1) as pool:
        futs = {pool.submit(_run_lane, lane, run_id, env): lane for lane in lanes}
        for fut in concurrent.futures.as_completed(futs):
            lr = fut.result()
            lane_results.append(lr)
            status = "SKIP" if lr.get("skipped") else ("PASS" if lr["ok"] else "FAIL")
            dur = sum(s["duration_sec"] for s in lr.get("steps", []))
            print(f"  [{status}] {lr['lane']} ({dur:.1f}s)", flush=True)
            if not lr["ok"]:
                for s in lr.get("steps", []):
                    if s["exit_code"] != 0:
                        print(f"--- {s['name']} (exit {s['exit_code']}) ---\n{s['tail']}", flush=True)

    all_ok = all(r["ok"] for r in lane_results)
    total_sec = round(time.monotonic() - t0, 2)
    receipt = {
        "schema": "edu-ci-local-receipt/v1",
        "ok": all_ok,
        "host": platform.node(),
        "head": head,
        "tree": tree,
        "dirty": dirty,
        "lanes": sorted(lanes),
        "duration_sec": total_sec,
        "created_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "results": sorted(lane_results, key=lambda r: r["lane"]),
    }
    if all_ok and not dirty and set(lanes) >= {"backend", "mobile", "deploy"}:
        receipt_path.write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"==> edu ci_local {'PASSED' if all_ok else 'FAILED'} in {total_sec}s", flush=True)
    return 0 if all_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
