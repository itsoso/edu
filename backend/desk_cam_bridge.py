#!/usr/bin/env python3
"""下一笔 (Desk Copilot) 独立硬件摄像头边缘桥接器 (USB 4K AF 高拍仪 / RTSP 中焦摄像头).

用途:
- 让「1 台独立硬件摄像头 + 1 台手机观测台」即可完整运行智能家教伴学（彻底省去第二台灯杆手机）。
- 复用生产 `camera_token` + `trusted_device_token` 安全协议与 `/dev/shm` 纯内存隔离边界。
- 内置边缘视觉预处理：数字变焦裁切、0/90/180/270 旋转、抗反光/提亮曝光与铅笔对比度增强、
  可选 OpenCV 四点文档拉直、48x36 灰度帧差（2s 停笔自动推草稿 / 手部遮挡 / 6x4 区域反复涂改检测）。
- 仅在观测台主动开启 `camera_settings.live_view` 时推 1~2fps 轻量 720p 实时帧（隐屏时零带宽消耗）；
  可选本地局域网 MJPEG 预览服务 (`--lan-port`)。

示例:
    # 首次用 6 位配对码绑定 USB 摄像头（自动记住为固定书桌机位）
    python3 backend/desk_cam_bridge.py --server https://edu.executor.life --source usb:0 --code 123456

    # 接入局域网 RTSP 中焦摄像头，后续每晚开机免扫码自动静默待机连接
    python3 backend/desk_cam_bridge.py --server https://edu.executor.life --source rtsp://user:pass@192.168.1.88:554/stream1
"""
from __future__ import annotations

import argparse
import base64
import html
import http.client
import json
import logging
import os
import secrets
import shlex
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from typing import Any, Callable
from xml.sax.saxutils import escape as xml_escape

from PIL import Image, ImageEnhance, ImageOps

logger = logging.getLogger("desk_cam_bridge")

EXPOSURE_BRIGHTNESS_FACTOR: dict[str, float] = {
    "anti_glare": 0.88,
    "standard": 1.0,
    "bright": 1.16,
}


@dataclass
class MotionAnalysisResult:
    """单帧运动/遮挡/停笔/反复擦改分析结论."""

    mean_diff: float = 0.0
    changed_ratio: float = 0.0
    hand_occluded: bool = False
    events: list[str] = field(default_factory=list)
    settled_stroke: bool = False


class DeskFrameProcessor:
    """边缘视觉预处理与 48x36 灰度帧差状态机（纯 Pillow 可运行，安装 OpenCV 时自动启用四点拉直）."""

    def __init__(
        self,
        motion_threshold: float = 5.5,
        settle_sec: float = 2.0,
        occlusion_ratio: float = 0.42,
        repeat_window_sec: float = 45.0,
    ) -> None:
        self.motion_threshold = motion_threshold
        self.settle_sec = settle_sec
        self.occlusion_ratio = occlusion_ratio
        self.repeat_window_sec = repeat_window_sec
        self._prev_grid: list[int] | None = None
        self._writing_active = False
        self._last_motion_ts = 0.0
        self._occluded = False
        self._cell_hits: dict[tuple[int, int], list[float]] = {}
        self._last_repeat_emit_ts = 0.0

    def reset_motion(self) -> None:
        self._prev_grid = None
        self._writing_active = False
        self._last_motion_ts = 0.0
        self._occluded = False
        self._cell_hits.clear()

    def apply_camera_settings(
        self,
        image: Image.Image,
        *,
        zoom: float = 1.0,
        rotation: int = 0,
        exposure: str = "standard",
        deskew: bool = False,
        pencil_boost: bool = False,
        max_edge: int = 1600,
    ) -> Image.Image:
        """按观测台远程参数处理图像：旋转 -> 数字变焦 -> 可选四点拉直 -> 缩放 -> 曝光/铅笔增锐."""
        img = image.convert("RGB")
        rot = int(rotation or 0) % 360
        if rot == 90:
            img = img.transpose(Image.Transpose.ROTATE_270)
        elif rot == 180:
            img = img.transpose(Image.Transpose.ROTATE_180)
        elif rot == 270:
            img = img.transpose(Image.Transpose.ROTATE_90)

        z = max(1.0, min(2.5, float(zoom or 1.0)))
        if z > 1.02:
            w, h = img.size
            cw = max(1, int(round(w / z)))
            ch = max(1, int(round(h / z)))
            left = max(0, (w - cw) // 2)
            top = max(0, (h - ch) // 2)
            img = img.crop((left, top, left + cw, top + ch))

        if deskew:
            img = self._try_opencv_deskew(img)

        w, h = img.size
        long_edge = max(w, h)
        if max_edge > 0 and long_edge > max_edge:
            scale = max_edge / float(long_edge)
            img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.Resampling.LANCZOS)

        b_factor = EXPOSURE_BRIGHTNESS_FACTOR.get(str(exposure or "standard"), 1.0)
        if abs(b_factor - 1.0) > 0.01:
            img = ImageEnhance.Brightness(img).enhance(b_factor)

        if pencil_boost:
            img = ImageOps.autocontrast(img, cutoff=1)
            img = ImageEnhance.Contrast(img).enhance(1.12)
            img = ImageEnhance.Sharpness(img).enhance(1.3)
        return img

    @staticmethod
    def _try_opencv_deskew(img: Image.Image) -> Image.Image:
        """若运行环境安装了 opencv-python 与 numpy，则尝试检测纸张最大四边形并做四点透视拉直."""
        try:
            import cv2  # type: ignore
            import numpy as np  # type: ignore
        except Exception:
            return img
        try:
            arr = np.array(img)
            h, w = arr.shape[:2]
            if w < 120 or h < 120:
                return img
            gray = cv2.cvtColor(arr, cv2.COLOR_RGB2GRAY)
            blurred = cv2.GaussianBlur(gray, (5, 5), 0)
            edges = cv2.Canny(blurred, 40, 140)
            contours, _ = cv2.findContours(edges, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
            contours = sorted(contours, key=cv2.contourArea, reverse=True)[:5]
            quad = None
            min_area = 0.25 * w * h
            for c in contours:
                area = cv2.contourArea(c)
                if area < min_area:
                    continue
                peri = cv2.arcLength(c, True)
                approx = cv2.approxPolyDP(c, 0.02 * peri, True)
                if len(approx) == 4:
                    quad = approx.reshape(4, 2).astype("float32")
                    break
            if quad is None:
                return img
            s = quad.sum(axis=1)
            diff = np.diff(quad, axis=1)
            ordered = np.array(
                [
                    quad[np.argmin(s)],
                    quad[np.argmin(diff)],
                    quad[np.argmax(s)],
                    quad[np.argmax(diff)],
                ],
                dtype="float32",
            )
            tl, tr, br, bl = ordered
            max_w = int(max(np.linalg.norm(br - bl), np.linalg.norm(tr - tl)))
            max_h = int(max(np.linalg.norm(tr - br), np.linalg.norm(tl - bl)))
            if max_w < 100 or max_h < 100:
                return img
            dst = np.array([[0, 0], [max_w - 1, 0], [max_w - 1, max_h - 1], [0, max_h - 1]], dtype="float32")
            m = cv2.getPerspectiveTransform(ordered, dst)
            warped = cv2.warpPerspective(arr, m, (max_w, max_h))
            return Image.fromarray(warped)
        except Exception:
            return img

    @staticmethod
    def encode_jpeg(img: Image.Image, quality: int = 82) -> bytes:
        buf = BytesIO()
        img.convert("RGB").save(buf, format="JPEG", quality=max(35, min(95, int(quality))), optimize=True)
        return buf.getvalue()

    @staticmethod
    def compute_sharpness_score(image: Image.Image) -> float:
        """128x96 灰度梯度平均能量（越高越清晰，用于防对焦虚化抓拍）."""
        w, h = 128, 96
        small = image.convert("L").resize((w, h), Image.Resampling.BILINEAR)
        buf = small.tobytes()
        grad_sum = 0
        count = 0
        for y in range(1, h - 1):
            row = y * w
            for x in range(1, w - 1):
                idx = row + x
                grad_sum += abs(buf[idx + 1] - buf[idx - 1]) + abs(buf[idx + w] - buf[idx - w])
                count += 1
        return grad_sum / float(max(1, count))

    @classmethod
    def pick_sharpest_frame(cls, frames: list[Image.Image]) -> Image.Image:
        """从连采的多帧中挑出清晰度最高的一帧（避开 USB/RTSP 自动对焦抖动）."""
        if len(frames) == 1:
            return frames[0]
        return max(frames, key=cls.compute_sharpness_score)

    def analyze_motion(self, image: Image.Image, now_ts: float | None = None) -> MotionAnalysisResult:
        """48x36 灰度网格帧差分析：检测落笔、手部大面积遮挡、2s 停笔结算与 6x4 局部反复擦改."""
        ts = float(now_ts if now_ts is not None else time.monotonic())
        small = image.convert("L").resize((48, 36), Image.Resampling.BILINEAR)
        grid = list(small.tobytes())

        if self._prev_grid is None:
            self._prev_grid = grid
            return MotionAnalysisResult()

        prev = self._prev_grid
        self._prev_grid = grid

        total_diff = 0
        changed_pixels = 0
        cell_diffs = [[0 for _ in range(6)] for _ in range(4)]

        for idx, (a, b) in enumerate(zip(prev, grid)):
            d = abs(a - b)
            total_diff += d
            if d >= 14:
                changed_pixels += 1
            x = idx % 48
            y = idx // 48
            cell_diffs[min(3, y // 9)][min(5, x // 8)] += d

        n_px = len(grid)
        mean_diff = total_diff / float(n_px)
        changed_ratio = changed_pixels / float(n_px)

        res = MotionAnalysisResult(mean_diff=mean_diff, changed_ratio=changed_ratio)

        # 1. 手部或大物体突然遮挡画面 (>42% 区域剧烈变化)
        if changed_ratio >= self.occlusion_ratio:
            res.hand_occluded = True
            if not self._occluded:
                self._occluded = True
                res.events.append("hand_occluded")
            self._last_motion_ts = ts
            return res

        if self._occluded and mean_diff < self.motion_threshold:
            self._occluded = False
            res.events.append("visible")

        # 2. 正常落笔动作与局部反复擦改检测
        if mean_diff >= self.motion_threshold:
            if not self._writing_active:
                self._writing_active = True
                res.events.append("new_stroke")
            self._last_motion_ts = ts

            # 找出变化最大的 6x4 网格单元（每格 8x9=72 像素）
            best_cell = (0, 0)
            best_val = 0
            for r in range(4):
                for c in range(6):
                    if cell_diffs[r][c] > best_val:
                        best_val = cell_diffs[r][c]
                        best_cell = (r, c)
            if (best_val / 72.0) >= max(8.0, self.motion_threshold * 1.4):
                hits = self._cell_hits.setdefault(best_cell, [])
                hits.append(ts)
                cutoff = ts - self.repeat_window_sec
                hits[:] = [t for t in hits if t >= cutoff]
                if len(hits) >= 4 and (ts - self._last_repeat_emit_ts) >= 20.0:
                    self._last_repeat_emit_ts = ts
                    res.events.append("repeated_erase")
        elif self._writing_active and (ts - self._last_motion_ts) >= self.settle_sec:
            # 手移开且画面连续静止 >= 2s -> 触发停笔高清草稿帧抓拍
            self._writing_active = False
            res.settled_stroke = True

        return res


class _LanMjpegServer:
    """可选的轻量局域网 MJPEG 预览与免命令行本地配置页 (/setup)."""

    def __init__(
        self,
        host: str,
        port: int,
        token: str,
        status_provider: Callable[[], dict[str, Any]] | None = None,
        pair_handler: Callable[[str], tuple[bool, str]] | None = None,
        cameras_provider: Callable[[], list[dict[str, Any]]] | None = None,
    ) -> None:
        self.host = host
        self.port = port
        self.token = token
        self._status_provider = status_provider
        self._pair_handler = pair_handler
        self._cameras_provider = cameras_provider
        self._lock = threading.Lock()
        self._latest_jpeg: bytes | None = None
        self._revision = 0
        self._active = False
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def set_frame(self, jpeg_bytes: bytes | None, active: bool) -> None:
        with self._lock:
            self._active = active
            self._latest_jpeg = jpeg_bytes if active else None
            if active and jpeg_bytes:
                self._revision += 1

    def _render_setup_html(self) -> bytes:
        st = self._status_provider() if self._status_provider else {}
        tok_esc = html.escape(self.token, quote=True)
        dev_name = html.escape(str(st.get("device_name") or "书桌俯拍摄像头"))
        src = html.escape(str(st.get("source") or ""))
        srv = html.escape(str(st.get("server") or ""))
        sess = html.escape(str(st.get("session_id") or "待机（等待观测台开题）"))
        connected_label = "已连接伴学会话" if st.get("connected") else "待机中"
        trusted_label = "已绑定固定机位" if st.get("has_trusted_device") else "尚未绑定"
        uptime_sec = int(st.get("uptime_sec") or 0)
        cam_cfg = st.get("camera_settings") if isinstance(st.get("camera_settings"), dict) else {}
        diag_label = html.escape(
            f"变焦 {cam_cfg.get('zoom', 1)}× · 旋转 {cam_cfg.get('rotation', 0)}° · 曝光 {cam_cfg.get('exposure', 'standard')} · 运行 {uptime_sec}s"
        )
        page = f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>下一笔 · 摄像头本地配置台</title>
<style>
body{{margin:0;padding:24px;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;background:#0c1f1b;color:#f3f5ec}}
.card{{max-width:560px;margin:0 auto;background:#122d27;border:1px solid #265247;border-radius:20px;padding:22px}}
h1{{margin:0 0 6px;font-size:20px}}
.sub{{color:#8fb8a6;font-size:13px;margin:0 0 16px}}
.meta{{display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:12px;margin-bottom:16px}}
.pill{{background:#0d211d;border:1px solid #1f453c;border-radius:12px;padding:8px 10px}}
.pill b{{display:block;color:#a8cab9;font-weight:600;margin-bottom:2px}}
.row{{display:flex;gap:8px;margin-top:8px}}
input{{flex:1;min-height:42px;border-radius:12px;border:1px solid #2d5d51;background:#0b1c18;color:#f3f5ec;padding:0 12px;font-size:16px;letter-spacing:3px;text-transform:uppercase}}
button{{min-height:42px;border:0;border-radius:12px;background:#daf1ce;color:#11392e;font-weight:700;padding:0 16px;cursor:pointer}}
button.sec{{background:#194238;color:#d6f0e1;border:1px solid #2d5d51}}
.msg{{margin-top:10px;font-size:13px;color:#a7f3d0;min-height:20px}}
pre{{background:#081613;border-radius:12px;padding:10px;font-size:12px;overflow:auto;color:#cde8da}}
img{{width:100%;max-height:260px;object-fit:contain;border-radius:12px;background:#000;margin-top:12px}}
</style></head><body><div class="card">
<h1>📷 下一笔 · 摄像头本地配置台</h1>
<p class="sub">免命令行输入 6 位配对码即可绑定书桌机位；绑定后每晚自动静默上线。</p>
<div class="meta">
  <div class="pill"><b>运行状态</b><span id="st-conn">{connected_label}</span></div>
  <div class="pill"><b>机位绑定</b><span id="st-trust">{trusted_label}</span></div>
  <div class="pill"><b>机位名称</b>{dev_name}</div>
  <div class="pill"><b>当前会话</b><span id="st-sess">{sess}</span></div>
  <div class="pill"><b>采集源</b>{src}</div>
  <div class="pill"><b>后端地址</b>{srv}</div>
  <div class="pill" style="grid-column:span 2"><b>相机参数 / 运行时长</b><span id="st-diag">{diag_label}</span></div>
</div>
<form id="pair-form" class="row">
  <input id="code" maxlength="10" placeholder="6位配对码" autocomplete="off" />
  <button type="submit">立即绑定配对</button>
</form>
<div class="row">
  <button type="button" class="sec" id="btn-cams">探测本机 USB 摄像头</button>
  <button type="button" class="sec" id="btn-refresh">刷新状态</button>
</div>
<div class="msg" id="msg"></div>
<pre id="cams" hidden></pre>
<img id="preview" alt="实时画面预览" src="/frame.jpg?token={tok_esc}" onerror="this.hidden=true" />
</div>
<script>
const tok = {json.dumps(self.token)};
const msg = document.getElementById('msg');
async function refresh() {{
  try {{
    const r = await fetch('/status.json?token=' + encodeURIComponent(tok));
    if (!r.ok) return;
    const d = await r.json();
    document.getElementById('st-conn').textContent = d.connected ? '已连接伴学会话' : '待机中';
    document.getElementById('st-trust').textContent = d.has_trusted_device ? '已绑定固定机位' : '尚未绑定';
    document.getElementById('st-sess').textContent = d.session_id || '待机（等待观测台开题）';
    const c = d.camera_settings || {{}};
    document.getElementById('st-diag').textContent =
      '变焦 ' + (c.zoom || 1) + '× · 旋转 ' + (c.rotation || 0) + '° · 曝光 ' + (c.exposure || 'standard') + ' · 运行 ' + (d.uptime_sec || 0) + 's';
    const img = document.getElementById('preview');
    if (d.live_active) {{ img.hidden = false; img.src = '/frame.jpg?token=' + encodeURIComponent(tok) + '&t=' + Date.now(); }}
  }} catch (e) {{}}
}}
document.getElementById('pair-form').addEventListener('submit', async (e) => {{
  e.preventDefault();
  const code = document.getElementById('code').value.trim();
  if (!code) {{ msg.textContent = '请输入 6 位配对码'; return; }}
  msg.textContent = '正在配对…';
  try {{
    const r = await fetch('/setup/pair?token=' + encodeURIComponent(tok), {{
      method: 'POST',
      headers: {{ 'Content-Type': 'application/json' }},
      body: JSON.stringify({{ code }}),
    }});
    const d = await r.json();
    msg.textContent = d.ok ? ('✓ ' + (d.message || '配对成功')) : ('✗ ' + (d.error || '配对失败'));
    refresh();
  }} catch (err) {{
    msg.textContent = '请求失败，请确认桥接服务仍在运行';
  }}
}});
document.getElementById('btn-cams').addEventListener('click', async () => {{
  const pre = document.getElementById('cams');
  pre.hidden = false;
  pre.textContent = '探测中…';
  try {{
    const r = await fetch('/cameras.json?token=' + encodeURIComponent(tok));
    const list = await r.json();
    pre.textContent = list.length ? JSON.stringify(list, null, 2) : '未检测到 USB 摄像头';
  }} catch (e) {{
    pre.textContent = '探测失败';
  }}
}});
document.getElementById('btn-refresh').addEventListener('click', refresh);
setInterval(refresh, 4000);
</script></body></html>"""
        return page.encode("utf-8")

    def start(self) -> None:
        parent = self

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                return

            def _check_auth(self, parsed: urllib.parse.ParseResult) -> bool:
                qs = urllib.parse.parse_qs(parsed.query)
                got_tok = (qs.get("token") or [""])[0]
                if not got_tok or not secrets.compare_digest(got_tok, parent.token):
                    self.send_response(401)
                    self.end_headers()
                    return False
                return True

            def _send_json(self, code: int, obj: Any) -> None:
                body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:  # noqa: N802
                parsed = urllib.parse.urlparse(self.path)
                if not self._check_auth(parsed):
                    return
                if parsed.path == "/setup":
                    body = parent._render_setup_html()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if parsed.path == "/status.json":
                    st = parent._status_provider() if parent._status_provider else {}
                    with parent._lock:
                        live_active = parent._active
                    self._send_json(200, {**st, "live_active": live_active})
                    return
                if parsed.path == "/cameras.json":
                    cams = parent._cameras_provider() if parent._cameras_provider else []
                    self._send_json(200, cams)
                    return
                if parsed.path == "/frame.jpg":
                    with parent._lock:
                        raw = parent._latest_jpeg if parent._active else None
                    if not raw:
                        self.send_response(503)
                        self.end_headers()
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "image/jpeg")
                    self.send_header("Content-Length", str(len(raw)))
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Access-Control-Allow-Origin", "*")
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                if parsed.path in ("/stream.mjpg", "/stream.mjpeg"):
                    self.send_response(200)
                    self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=eduframe")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Access-Control-Allow-Origin", "*")
                    self.end_headers()
                    last_rev = -1
                    try:
                        while True:
                            with parent._lock:
                                active = parent._active
                                rev = parent._revision
                                raw = parent._latest_jpeg
                            if not active:
                                break
                            if raw and rev != last_rev:
                                last_rev = rev
                                hdr = (
                                    f"--eduframe\r\nContent-Type: image/jpeg\r\n"
                                    f"Content-Length: {len(raw)}\r\n\r\n"
                                ).encode("ascii")
                                self.wfile.write(hdr + raw + b"\r\n")
                                self.wfile.flush()
                            time.sleep(0.035)
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        pass
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self) -> None:  # noqa: N802
                parsed = urllib.parse.urlparse(self.path)
                if not self._check_auth(parsed):
                    return
                if parsed.path == "/setup/pair":
                    if not parent._pair_handler:
                        self._send_json(400, {"ok": False, "error": "pair_handler_not_configured"})
                        return
                    length = int(self.headers.get("Content-Length") or "0")
                    if length <= 0 or length > 4096:
                        self._send_json(400, {"ok": False, "error": "invalid_payload_size"})
                        return
                    try:
                        payload = json.loads(self.rfile.read(length).decode("utf-8"))
                    except (ValueError, UnicodeDecodeError):
                        self._send_json(400, {"ok": False, "error": "invalid_json"})
                        return
                    code = str(payload.get("code") or "").strip().upper()
                    if not code:
                        self._send_json(400, {"ok": False, "error": "配对码不能为空"})
                        return
                    ok, msg = parent._pair_handler(code)
                    if ok:
                        self._send_json(200, {"ok": True, "message": msg})
                    else:
                        self._send_json(400, {"ok": False, "error": msg})
                    return
                self.send_response(404)
                self.end_headers()

        self._httpd = ThreadingHTTPServer((self.host, self.port), _Handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self.set_frame(None, active=False)
        if self._httpd:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None


class DeskCameraBridgeClient:
    """统一硬件摄像头云端协议客户端（可注入自定义 http_request 以便单元测试）."""

    def __init__(
        self,
        server_url: str,
        *,
        device_name: str = "书桌硬件摄像头",
        client_kind: str = "hw-bridge",
        state_path: Path | None = None,
        processor: DeskFrameProcessor | None = None,
        http_request: Callable[..., tuple[int, dict[str, str], bytes]] | None = None,
    ) -> None:
        self.server_url = server_url.rstrip("/")
        self.device_name = device_name
        self.client_kind = client_kind[:24]
        self.state_path = state_path or (Path.home() / ".edu_desk_bridge.json")
        self.processor = processor or DeskFrameProcessor()
        self._http = http_request or self._default_http_request

        self.device_token: str | None = None
        self.session_id: str | None = None
        self.camera_token: str | None = None
        self.camera_settings: dict[str, Any] = {
            "zoom": 1,
            "rotation": 0,
            "dim_screen": False,
            "exposure": "standard",
            "live_view": False,
        }
        self.paused: bool = False
        self.ended: bool = False
        self.has_active_problem: bool = False
        self._status_etag: str | None = None
        self._last_ack_cmd_id: str | None = None
        self._load_state()

    @staticmethod
    def _default_http_request(
        method: str,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 12.0,
    ) -> tuple[int, dict[str, str], bytes]:
        req = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                return resp.status, resp_headers, resp.read()
        except urllib.error.HTTPError as e:
            resp_headers = {k.lower(): v for k, v in (e.headers.items() if e.headers else [])}
            return e.code, resp_headers, e.read()
        except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as e:
            logger.warning("HTTP %s %s 网络异常（自动重试）: %s", method, url, e)
            return 0, {}, b""

    def _load_state(self) -> None:
        if not self.state_path.is_file():
            return
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
            tok = str(data.get("device_token") or "").strip()
            if tok:
                self.device_token = tok
        except Exception:
            pass

    def _save_state(self) -> None:
        if not self.device_token:
            return
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "server": self.server_url,
            "device_name": self.device_name,
            "device_token": self.device_token,
        }
        self.state_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        try:
            os.chmod(self.state_path, 0o600)
        except OSError:
            pass

    def _json_post(
        self, path: str, payload: dict[str, Any], extra_headers: dict[str, str] | None = None
    ) -> tuple[int, dict[str, Any]]:
        hdrs = {"Content-Type": "application/json"}
        if self.camera_token:
            hdrs["X-Desk-Camera-Token"] = self.camera_token
        if extra_headers:
            hdrs.update(extra_headers)
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        status, _rh, body = self._http("POST", f"{self.server_url}{path}", headers=hdrs, body=raw)
        try:
            data = json.loads(body.decode("utf-8")) if body else {}
        except Exception:
            data = {}
        return status, data

    def pair_with_code(self, code: str, remember_device: bool = True) -> bool:
        clean_code = "".join(ch for ch in str(code or "").upper() if ch.isalnum())
        if len(clean_code) < 4:
            return False
        status, data = self._json_post(
            "/api/desk/pair",
            {
                "code": clean_code,
                "client": self.client_kind,
                "remember_device": remember_device,
                "device_name": self.device_name,
            },
        )
        if status != 200 or not data.get("session_id") or not data.get("camera_token"):
            logger.warning("Pair failed: HTTP %s (%s)", status, data.get("error"))
            return False
        self.session_id = str(data["session_id"])
        self.camera_token = str(data["camera_token"])
        self.camera_settings = {**self.camera_settings, **dict(data.get("camera_settings") or {})}
        self.has_active_problem = bool(data.get("problem"))
        self.paused = False
        self.ended = False
        self._status_etag = None
        td = data.get("trusted_device")
        if isinstance(td, dict) and td.get("device_token"):
            self.device_token = str(td["device_token"])
            self._save_state()
        return True

    def auto_connect(self) -> bool:
        if not self.device_token:
            return False
        status, data = self._json_post(
            "/api/desk/camera/auto-connect",
            {"client": self.client_kind},
            extra_headers={"X-Desk-Device-Token": self.device_token},
        )
        if status == 401:
            logger.warning("Saved trusted device token was revoked; please re-pair with --code.")
            self.device_token = None
            return False
        if status != 200 or data.get("waiting") or not data.get("session_id"):
            return False
        self.session_id = str(data["session_id"])
        self.camera_token = str(data["camera_token"])
        self.camera_settings = {**self.camera_settings, **dict(data.get("camera_settings") or {})}
        self.has_active_problem = bool(data.get("problem"))
        self.paused = False
        self.ended = False
        self._status_etag = None
        return True

    def poll_status(self) -> dict[str, Any] | None:
        """轮询观测台状态与远程快门指令 (支持 ETag/304 零负载)."""
        if not self.session_id or not self.camera_token:
            return None
        qs = f"?ack_cmd_id={urllib.parse.quote(self._last_ack_cmd_id)}" if self._last_ack_cmd_id else ""
        hdrs = {"X-Desk-Camera-Token": self.camera_token}
        if self._status_etag and not self._last_ack_cmd_id:
            hdrs["If-None-Match"] = self._status_etag
        status, rh, body = self._http(
            "GET", f"{self.server_url}/api/desk/sessions/{self.session_id}/camera-status{qs}", headers=hdrs
        )
        self._last_ack_cmd_id = None
        if status == 304:
            return None
        if status == 401:
            self.session_id = None
            self.camera_token = None
            self.ended = True
            return None
        if status != 200:
            return None
        if rh.get("etag"):
            self._status_etag = rh["etag"]
        try:
            data = json.loads(body.decode("utf-8")) if body else {}
        except Exception:
            return None
        self.paused = bool(data.get("paused", False))
        self.ended = bool(data.get("ended", False))
        self.has_active_problem = bool(data.get("problem"))
        if isinstance(data.get("camera_settings"), dict):
            self.camera_settings = {**self.camera_settings, **data["camera_settings"]}
        if self.ended:
            self.session_id = None
            self.camera_token = None
            return None
        cmd = data.get("pending_command")
        return cmd if isinstance(cmd, dict) else None

    def upload_frame(
        self,
        endpoint: str,
        jpeg_bytes: bytes,
        extra: dict[str, Any] | None = None,
        frame_rotation: int | None = None,
    ) -> bool:
        if not self.session_id or not self.camera_token:
            return False
        payload: dict[str, Any] = {
            "image_b64": base64.b64encode(jpeg_bytes).decode("ascii"),
        }
        if extra:
            payload.update(extra)
        qs = f"?frame_rotation={int(frame_rotation) % 360}" if frame_rotation is not None else ""
        status, _data = self._json_post(f"/api/desk/sessions/{self.session_id}/{endpoint}{qs}", payload)
        return status in (200, 202)

    def send_observation(self, event: str) -> bool:
        if not self.session_id or not self.camera_token:
            return False
        status, _data = self._json_post(
            f"/api/desk/sessions/{self.session_id}/observe?slim=1",
            {"event": event},
        )
        return status == 200

    def send_telemetry(self, lan_preview_url: str | None = None) -> bool:
        """上报硬件摄像头桥接状态及可选局域网直连地址，供观测台同 Wi-Fi 下开启 5fps 低延迟直连."""
        if not self.session_id or not self.camera_token:
            return False
        payload: dict[str, Any] = {
            "battery_pct": None,
            "charging": True,
            "thermal": "nominal",
        }
        if lan_preview_url:
            payload["lan_preview_url"] = lan_preview_url
        status, _data = self._json_post(
            f"/api/desk/sessions/{self.session_id}/camera-telemetry",
            payload,
        )
        return status == 200

    def execute_command(self, cmd: dict[str, Any], raw_image: Image.Image) -> bool:
        action = str(cmd.get("action") or "")
        cmd_id = str(cmd.get("id") or "")
        zoom, rot, exp = self._safe_cam_params()

        if action == "capture_clean":
            img = self.processor.apply_camera_settings(
                raw_image, zoom=zoom, rotation=rot, exposure=exp, deskew=True, pencil_boost=True, max_edge=1800
            )
            ok = self.upload_frame(
                "clean-frame", self.processor.encode_jpeg(img, quality=86), frame_rotation=rot
            )
            self.processor.reset_motion()
        elif action == "capture_sheet":
            img = self.processor.apply_camera_settings(
                raw_image, zoom=zoom, rotation=rot, exposure=exp, deskew=True, pencil_boost=True, max_edge=2200
            )
            ok = self.upload_frame(
                "sheet-frame", self.processor.encode_jpeg(img, quality=88), frame_rotation=rot
            )
        elif action == "capture_draft":
            img = self.processor.apply_camera_settings(
                raw_image, zoom=zoom, rotation=rot, exposure=exp, deskew=False, pencil_boost=True, max_edge=1600
            )
            ok = self.upload_frame(
                "draft-frame",
                self.processor.encode_jpeg(img, quality=84),
                extra={"has_new_stroke": True},
                frame_rotation=rot,
            )
        elif action == "capture_preview":
            img = self.processor.apply_camera_settings(
                raw_image, zoom=zoom, rotation=rot, exposure=exp, deskew=False, pencil_boost=False, max_edge=960
            )
            ok = self.upload_frame(
                "preview-frame", self.processor.encode_jpeg(img, quality=72), frame_rotation=rot
            )
        else:
            ok = False

        if cmd_id:
            self._last_ack_cmd_id = cmd_id
        return ok

    def upload_live_frame_raw(self, jpeg_bytes: bytes, frame_rotation: int | None = None) -> bool:
        """以裸二进制 image/jpeg 直传实时预览帧，省去 33% Base64 膨胀与编解码 CPU."""
        if not self.session_id or not self.camera_token or not jpeg_bytes:
            return False
        hdrs = {
            "Content-Type": "image/jpeg",
            "X-Desk-Camera-Token": self.camera_token,
        }
        if frame_rotation is not None:
            hdrs["X-Desk-Frame-Rotation"] = str(int(frame_rotation) % 360)
        status, _rh, _body = self._http(
            "POST",
            f"{self.server_url}/api/desk/sessions/{self.session_id}/live-frame",
            headers=hdrs,
            body=jpeg_bytes,
        )
        return status == 200

    def _safe_cam_params(self) -> tuple[float, int, str]:
        cfg = self.camera_settings or {}
        try:
            zoom = float(cfg.get("zoom") or 1.0)
        except (TypeError, ValueError):
            zoom = 1.0
        try:
            rot = int(cfg.get("rotation") or 0)
        except (TypeError, ValueError):
            rot = 0
        exp = str(cfg.get("exposure") or "standard")
        return zoom, rot, exp

    def push_live_frame_if_enabled(self, raw_image: Image.Image) -> bytes | None:
        """仅当观测台打开实时取景时，推送 720p 轻量裸 JPEG 到 /live-frame 并返回字节供局域网复用."""
        if self.paused or self.ended or not self.session_id:
            return None
        if not bool(self.camera_settings.get("live_view", False)):
            return None
        zoom, rot, exp = self._safe_cam_params()
        img = self.processor.apply_camera_settings(
            raw_image,
            zoom=zoom,
            rotation=rot,
            exposure=exp,
            deskew=False,
            pencil_boost=False,
            max_edge=720,
        )
        jpg = self.processor.encode_jpeg(img, quality=60)
        self.upload_live_frame_raw(jpg, frame_rotation=rot)
        return jpg


class LatestFrameGrabber:
    """独立低延迟后台抽帧线程：持续排空 OpenCV USB/RTSP 内部缓冲队列，确保每次读取都是实时最新帧（消除 3~8 秒延迟）."""

    def __init__(self, source: str) -> None:
        self.source = source
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._latest_pil: Image.Image | None = None
        self._frame_seq = 0
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="desk-frame-grabber", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=2.0)
            self._thread = None
        with self._lock:
            self._latest_pil = None

    def get_latest(self, wait_timeout: float = 1.0) -> Image.Image | None:
        deadline = time.monotonic() + max(0.0, wait_timeout)
        while True:
            with self._lock:
                if self._latest_pil is not None:
                    return self._latest_pil
            if time.monotonic() >= deadline or self._stop.is_set():
                return None
            time.sleep(0.03)

    def sample_sharpest(self, samples: int = 3, interval_sec: float = 0.12) -> Image.Image | None:
        """连采多帧并按清晰度择优，用于 T0 原题与整页切题防虚化."""
        collected: list[Image.Image] = []
        last_seq = -1
        for i in range(max(1, samples)):
            if i > 0:
                time.sleep(interval_sec)
            with self._lock:
                if self._latest_pil is not None and self._frame_seq != last_seq:
                    collected.append(self._latest_pil)
                    last_seq = self._frame_seq
        if not collected:
            return self.get_latest(wait_timeout=2.0)
        return DeskFrameProcessor.pick_sharpest_frame(collected)

    def _run(self) -> None:
        backoff = 1.0
        cap = None
        try:
            while not self._stop.is_set():
                if cap is None:
                    try:
                        cap = _open_video_source(self.source)
                        backoff = 1.0
                        logger.info("低延迟采集线程已接入: %s", self.source)
                    except Exception as e:
                        logger.warning("打开摄像头失败（%.1fs 后重试）: %s", backoff, e)
                        self._stop.wait(backoff)
                        backoff = min(8.0, backoff * 1.8)
                        continue
                img = _read_pil_frame(cap)
                if img is None:
                    logger.warning("采集帧中断，重连摄像头...")
                    cap.release()
                    cap = None
                    self._stop.wait(0.8)
                    continue
                with self._lock:
                    self._latest_pil = img
                    self._frame_seq += 1
        finally:
            if cap is not None:
                cap.release()


def _configure_rtsp_capture_options() -> str:
    """为 RTSP 摄像头强制启用 TCP 传输与低延迟无缓冲参数，避免家庭 Wi-Fi 下 UDP 丢包花屏."""
    default_opts = "rtsp_transport;tcp|fflags;nobuffer|flags;low_delay|stimeout;5000000"
    return os.environ.setdefault("OPENCV_FFMPEG_CAPTURE_OPTIONS", default_opts)


def list_usb_cameras(max_index: int = 6) -> list[dict[str, Any]]:
    """探测本机可用的 USB 摄像头索引与默认分辨率，方便快速定位 4K 高拍仪."""
    try:
        import cv2  # type: ignore
    except ImportError as e:
        raise RuntimeError(
            "缺少 opencv-python 依赖，请先执行: pip install opencv-python-headless pillow"
        ) from e
    found: list[dict[str, Any]] = []
    for idx in range(max(1, int(max_index))):
        cap = cv2.VideoCapture(idx)
        try:
            if cap.isOpened():
                w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
                h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
                fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
                found.append({"source": f"usb:{idx}", "width": w, "height": h, "fps": round(fps, 1)})
        finally:
            cap.release()
    return found


def _open_video_source(source: str) -> Any:
    """打开 USB (usb:0 / 0) 或 RTSP (rtsp://...) 摄像头流（启用低延迟单帧缓冲与 RTSP TCP 抗花屏）."""
    try:
        import cv2  # type: ignore
    except ImportError as e:
        raise RuntimeError(
            "缺少 opencv-python 依赖，请先执行: pip install opencv-python-headless pillow"
        ) from e

    src: Any = source
    is_rtsp = isinstance(source, str) and source.lower().startswith("rtsp://")
    if source.startswith("usb:"):
        src = int(source.split(":", 1)[1])
    elif source.isdigit():
        src = int(source)
    if is_rtsp:
        _configure_rtsp_capture_options()
        cap = cv2.VideoCapture(src, cv2.CAP_FFMPEG)
        if not cap.isOpened():
            cap.release()
            cap = cv2.VideoCapture(src)
    else:
        cap = cv2.VideoCapture(src)
    if not cap.isOpened():
        raise RuntimeError(f"无法打开摄像头采集源: {source}")
    try:
        cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
    except Exception:
        pass
    if isinstance(src, int):
        # 优先请求 4K / 1080p MJPG 自动对焦模式，清晰识别 2B 铅笔细字
        cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))
        cap.set(cv2.CAP_PROP_FRAME_WIDTH, 2560)
        cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 1440)
        cap.set(cv2.CAP_PROP_AUTOFOCUS, 1)
    return cap


def _detect_lan_ipv4() -> str | None:
    """探测本机局域网 IPv4（纯本地路由表查询，不向外发包）."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("192.0.2.1", 80))
        ip = sock.getsockname()[0]
        return ip if ip and not ip.startswith("127.") else None
    except OSError:
        return None
    finally:
        sock.close()


def _read_pil_frame(cap: Any) -> Image.Image | None:
    import cv2  # type: ignore

    ok, frame = cap.read()
    if not ok or frame is None:
        return None
    rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
    return Image.fromarray(rgb)


LAUNCHD_LABEL = "life.executor.edu.desk-cam-bridge"


def _launchd_plist_path() -> Path:
    return Path.home() / "Library" / "LaunchAgents" / f"{LAUNCHD_LABEL}.plist"


def build_launchd_plist_xml(python_bin: str, script_path: str, args: argparse.Namespace) -> str:
    """生成 macOS LaunchAgent plist XML（绝不写入一次性 --code）."""
    lan_port = int(args.lan_port) if int(args.lan_port or 0) > 0 else 8765
    prog_args = [
        str(python_bin),
        str(script_path),
        "--server",
        str(args.server),
        "--source",
        str(args.source),
        "--device-name",
        str(args.device_name),
        "--state",
        str(Path(args.state).expanduser()),
        "--live-fps",
        str(args.live_fps),
        "--lan-host",
        str(args.lan_host),
        "--lan-port",
        str(lan_port),
    ]
    if getattr(args, "lan_only_live", False):
        prog_args.append("--lan-only-live")
    args_xml = "\n".join(f"    <string>{xml_escape(a)}</string>" for a in prog_args)
    log_path = str(Path.home() / "Library" / "Logs" / "edu-desk-cam-bridge.log")
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{xml_escape(LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
{args_xml}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>{xml_escape(log_path)}</string>
  <key>StandardErrorPath</key>
  <string>{xml_escape(log_path)}</string>
</dict>
</plist>
"""


def install_launchd_agent(args: argparse.Namespace) -> int:
    if sys.platform != "darwin":
        print("--install-launchd 仅支持 macOS。")
        return 1
    plist_path = _launchd_plist_path()
    plist_path.parent.mkdir(parents=True, exist_ok=True)
    log_dir = Path.home() / "Library" / "Logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    xml = build_launchd_plist_xml(sys.executable, str(Path(__file__).resolve()), args)
    plist_path.write_text(xml, encoding="utf-8")
    uid = os.getuid()
    subprocess.run(["launchctl", "bootout", f"gui/{uid}", str(plist_path)], check=False, capture_output=True)
    res = subprocess.run(["launchctl", "bootstrap", f"gui/{uid}", str(plist_path)], capture_output=True, text=True)
    if res.returncode != 0:
        print(f"LaunchAgent 注册失败: {res.stderr.strip() or res.stdout.strip()}", file=sys.stderr)
        return 1
    print(f"已安装并启动开机自启服务: {plist_path}")
    print("日志查看: tail -f ~/Library/Logs/edu-desk-cam-bridge.log")
    return 0


def uninstall_launchd_agent() -> int:
    if sys.platform != "darwin":
        print("--uninstall-launchd 仅支持 macOS。")
        return 1
    plist_path = _launchd_plist_path()
    uid = os.getuid()
    subprocess.run(["launchctl", "bootout", f"gui/{uid}", str(plist_path)], check=False, capture_output=True)
    if plist_path.exists():
        plist_path.unlink()
    print(f"已卸载服务: {LAUNCHD_LABEL}")
    return 0


def status_launchd_agent() -> int:
    if sys.platform != "darwin":
        print("--status-launchd 仅支持 macOS。")
        return 1
    plist_path = _launchd_plist_path()
    uid = os.getuid()
    res = subprocess.run(
        ["launchctl", "print", f"gui/{uid}/{LAUNCHD_LABEL}"],
        capture_output=True,
        text=True,
    )
    print(f"plist: {plist_path} ({'存在' if plist_path.exists() else '不存在'})")
    if res.returncode == 0:
        print(f"服务状态: 运行中/已加载 ({LAUNCHD_LABEL})")
        return 0
    print(f"服务状态: 未加载 ({LAUNCHD_LABEL})")
    return 1


SYSTEMD_UNIT_NAME = "edu-desk-cam-bridge.service"


def _systemd_unit_path() -> Path:
    return Path.home() / ".config" / "systemd" / "user" / SYSTEMD_UNIT_NAME


def build_systemd_unit_text(python_bin: str, script_path: str, args: argparse.Namespace) -> str:
    """生成 Linux / 树莓派 user-level systemd unit 文件（免 sudo，绝不写入一次性 --code）."""
    lan_port = int(args.lan_port) if int(args.lan_port or 0) > 0 else 8765
    prog_args = [
        str(python_bin),
        str(script_path),
        "--server",
        str(args.server),
        "--source",
        str(args.source),
        "--device-name",
        str(args.device_name),
        "--state",
        str(Path(args.state).expanduser()),
        "--live-fps",
        str(args.live_fps),
        "--lan-host",
        str(args.lan_host),
        "--lan-port",
        str(lan_port),
    ]
    if getattr(args, "lan_only_live", False):
        prog_args.append("--lan-only-live")
    sanitized_args = [
        a.replace("\r", " ").replace("\n", " ").replace("%", "%%")
        for a in prog_args
    ]
    exec_start = " ".join(shlex.quote(a) for a in sanitized_args)
    return f"""[Unit]
Description=Next-Stroke (Edu Desk) Hardware Camera Bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart={exec_start}
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
"""


def install_systemd_service(args: argparse.Namespace) -> int:
    if not sys.platform.startswith("linux"):
        print("--install-systemd 仅支持 Linux / 树莓派。")
        return 1
    unit_path = _systemd_unit_path()
    unit_path.parent.mkdir(parents=True, exist_ok=True)
    unit_path.write_text(
        build_systemd_unit_text(sys.executable, str(Path(__file__).resolve()), args),
        encoding="utf-8",
    )
    subprocess.run(["systemctl", "--user", "daemon-reload"], check=False, capture_output=True)
    res = subprocess.run(
        ["systemctl", "--user", "enable", "--now", SYSTEMD_UNIT_NAME],
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        print(f"systemd 服务启动失败: {res.stderr.strip() or res.stdout.strip()}", file=sys.stderr)
        return 1
    print(f"已安装并启动开机自启服务: {unit_path}")
    print(f"日志查看: journalctl --user -u {SYSTEMD_UNIT_NAME} -f")
    return 0


def uninstall_systemd_service() -> int:
    if not sys.platform.startswith("linux"):
        print("--uninstall-systemd 仅支持 Linux / 树莓派。")
        return 1
    unit_path = _systemd_unit_path()
    subprocess.run(
        ["systemctl", "--user", "disable", "--now", SYSTEMD_UNIT_NAME],
        check=False,
        capture_output=True,
    )
    if unit_path.exists():
        unit_path.unlink()
    subprocess.run(["systemctl", "--user", "daemon-reload"], check=False, capture_output=True)
    print(f"已卸载服务: {SYSTEMD_UNIT_NAME}")
    return 0


def status_systemd_service() -> int:
    if not sys.platform.startswith("linux"):
        print("--status-systemd 仅支持 Linux / 树莓派。")
        return 1
    unit_path = _systemd_unit_path()
    res = subprocess.run(
        ["systemctl", "--user", "is-active", SYSTEMD_UNIT_NAME],
        capture_output=True,
        text=True,
    )
    print(f"unit: {unit_path} ({'存在' if unit_path.exists() else '不存在'})")
    state_label = res.stdout.strip() or "inactive"
    print(f"服务状态: {state_label} ({SYSTEMD_UNIT_NAME})")
    return 0 if res.returncode == 0 else 1


def run_bridge_loop(args: argparse.Namespace) -> int:
    started_at = time.monotonic()
    stop_flag = False

    def _on_signal(_sig: int, _frame: Any) -> None:
        nonlocal stop_flag
        stop_flag = True

    signal.signal(signal.SIGINT, _on_signal)
    signal.signal(signal.SIGTERM, _on_signal)

    client_lock = threading.Lock()
    client = DeskCameraBridgeClient(
        server_url=args.server,
        device_name=args.device_name,
        client_kind="rtsp-bridge" if str(args.source).startswith("rtsp://") else "usb-bridge",
        state_path=Path(args.state).expanduser(),
    )

    lan_srv: _LanMjpegServer | None = None
    lan_advertised_url: str | None = None
    if args.lan_port > 0:
        tok = secrets.token_urlsafe(12)

        def _status_provider() -> dict[str, Any]:
            with client_lock:
                return {
                    "connected": bool(client.session_id),
                    "device_name": client.device_name,
                    "source": str(args.source),
                    "server": str(args.server),
                    "session_id": client.session_id or "",
                    "paused": bool(client.paused),
                    "has_trusted_device": bool(client.device_token),
                    "live_fps": float(args.live_fps),
                    "uptime_sec": int(max(0, time.monotonic() - started_at)),
                    "camera_settings": dict(client.camera_settings or {}),
                }

        def _pair_handler(code: str) -> tuple[bool, str]:
            with client_lock:
                ok = client.pair_with_code(code, remember_device=True)
                if ok:
                    client.send_telemetry(lan_preview_url=lan_advertised_url)
                    return True, f"已绑定并接入会话 {client.session_id}"
                return False, "配对码无效或已过期，请在观测台重新查看 6 位配对码。"

        lan_srv = _LanMjpegServer(
            args.lan_host,
            args.lan_port,
            tok,
            status_provider=_status_provider,
            pair_handler=_pair_handler,
            cameras_provider=list_usb_cameras,
        )
        lan_srv.start()
        pub_ip = _detect_lan_ipv4() if args.lan_host == "0.0.0.0" else args.lan_host
        if pub_ip and not pub_ip.startswith("127."):
            lan_advertised_url = f"http://{pub_ip}:{args.lan_port}/frame.jpg?token={tok}"
        logger.info(
            "局域网低延迟预览已就绪: http://%s:%d/stream.mjpg?token=%s",
            pub_ip or args.lan_host,
            args.lan_port,
            tok,
        )
        logger.info(
            "本地免命令行配置台已就绪: http://127.0.0.1:%d/setup?token=%s",
            args.lan_port,
            tok,
        )

    if args.code:
        with client_lock:
            paired_ok = client.pair_with_code(args.code, remember_device=True)
        if not paired_ok:
            logger.error("配对码无效或已过期，请在手机观测台重新查看 6 位配对码。")
            if lan_srv:
                lan_srv.stop()
            return 1
        logger.info("配对成功，已绑定固定书桌机位 (%s)", client.state_path)
        with client_lock:
            client.send_telemetry(lan_preview_url=lan_advertised_url)

    grabber: LatestFrameGrabber | None = None
    live_interval = 1.0 / max(0.5, min(3.0, float(args.live_fps)))
    lan_only_live = bool(getattr(args, "lan_only_live", False) and lan_srv and lan_advertised_url)
    last_status_ts = 0.0
    last_live_ts = 0.0
    last_lan_ts = 0.0
    last_motion_ts = 0.0
    last_idle_ts = 0.0
    last_telemetry_ts = time.monotonic()

    try:
        while not stop_flag:
            with client_lock:
                has_sess = bool(client.session_id)
                has_dev_tok = bool(client.device_token)
            if not has_sess:
                if lan_srv:
                    lan_srv.set_frame(None, active=False)
                if grabber is not None:
                    grabber.stop()
                    grabber = None
                if not has_dev_tok:
                    if lan_srv:
                        logger.info("尚未绑定设备，可在本地配置台 /setup 输入 6 位配对码（按 Ctrl+C 退出）。")
                        time.sleep(2.0)
                        continue
                    logger.error("尚未绑定设备，请使用 --code <6位配对码> 完成首次配对。")
                    return 1
                with client_lock:
                    connected = client.auto_connect()
                    sid = client.session_id
                    if connected:
                        client.send_telemetry(lan_preview_url=lan_advertised_url)
                if connected:
                    logger.info("检测到观测台已开启伴学会话 %s，自动唤醒摄像头！", sid)
                    last_telemetry_ts = time.monotonic()
                else:
                    time.sleep(3.0)
                    continue

            if grabber is None:
                grabber = LatestFrameGrabber(args.source)
                grabber.start()

            now = time.monotonic()
            if (now - last_telemetry_ts) >= 60.0:
                try:
                    ok_tel = client.send_telemetry(lan_preview_url=lan_advertised_url)
                    last_telemetry_ts = now if ok_tel else (now - 50.0)
                except Exception as e:
                    last_telemetry_ts = now - 50.0
                    logger.warning("定时上报遥测失败（10s 后重试）: %s", e)

            if (now - last_status_ts) >= 0.65:
                last_status_ts = now
                try:
                    cmd = client.poll_status()
                except Exception as e:
                    logger.warning("状态轮询异常（自动重试）: %s", e)
                    cmd = None
                if not client.session_id:
                    logger.info("伴学会话已结束，进入静默待机（摄像头已关闭）。")
                    continue
                if cmd and not client.paused:
                    action = str(cmd.get("action") or "")
                    img = (
                        grabber.sample_sharpest(samples=3, interval_sec=0.12)
                        if action in ("capture_clean", "capture_sheet")
                        else grabber.get_latest(wait_timeout=1.0)
                    )
                    if img is not None:
                        try:
                            ok = client.execute_command(cmd, img)
                            logger.info("执行远程快门指令 %s -> %s", action, "成功" if ok else "失败")
                        except Exception as e:
                            logger.warning("执行远程快门 %s 异常: %s", action, e)
                        continue
                    logger.warning("远程快门 %s 暂未取到摄像头画面，等待下次轮询重试", action)
                    continue

            if client.paused:
                if lan_srv:
                    lan_srv.set_frame(None, active=False)
                time.sleep(0.5)
                continue

            img = grabber.get_latest(wait_timeout=0.5)
            if img is None:
                time.sleep(0.2)
                continue

            now = time.monotonic()
            # 1. 按需推送实时预览帧：局域网 LAN 服务以 ~5fps 极速刷新，云中继按 live_fps 节流推送（异常隔离防崩溃）
            live_on = bool(client.camera_settings.get("live_view", False))
            if live_on:
                if lan_srv and (now - last_lan_ts) >= 0.2:
                    last_lan_ts = now
                    try:
                        z, rot, exp = client._safe_cam_params()
                        lan_img = client.processor.apply_camera_settings(
                            img,
                            zoom=z,
                            rotation=rot,
                            exposure=exp,
                            deskew=False,
                            pencil_boost=False,
                            max_edge=840,
                        )
                        lan_srv.set_frame(client.processor.encode_jpeg(lan_img, quality=68), active=True)
                    except Exception as e:
                        logger.warning("局域网预览帧编码失败，已跳过本帧: %s", e)
                if not lan_only_live and (now - last_live_ts) >= live_interval:
                    last_live_ts = now
                    try:
                        client.push_live_frame_if_enabled(img)
                    except Exception as e:
                        logger.warning("云端实时预览推帧失败，已跳过本帧: %s", e)
            elif lan_srv:
                lan_srv.set_frame(None, active=False)

            # 2. 本地 1fps 停笔 / 遮挡 / 反复擦改检测
            if client.has_active_problem and (now - last_motion_ts) >= 1.0:
                last_motion_ts = now
                try:
                    mres = client.processor.analyze_motion(img, now_ts=now)
                    for ev in mres.events:
                        client.send_observation(ev)
                    if mres.settled_stroke:
                        z, rot, exp = client._safe_cam_params()
                        sharp_img = grabber.sample_sharpest(samples=2, interval_sec=0.1) or img
                        draft_img = client.processor.apply_camera_settings(
                            sharp_img,
                            zoom=z,
                            rotation=rot,
                            exposure=exp,
                            deskew=False,
                            pencil_boost=True,
                            max_edge=1600,
                        )
                        client.upload_frame(
                            "draft-frame",
                            client.processor.encode_jpeg(draft_img, quality=84),
                            extra={"has_new_stroke": True},
                        )
                        logger.info("检测到停笔 2 秒，已自动上传高清草稿帧")
                    elif (now - last_idle_ts) >= 12.0:
                        last_idle_ts = now
                        client.send_observation("idle_tick")
                except Exception as e:
                    logger.warning("运动检测或草稿上报异常（自动恢复）: %s", e)

            time.sleep(0.06)
    finally:
        if grabber is not None:
            grabber.stop()
        if lan_srv is not None:
            lan_srv.stop()
    return 0


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="下一笔 (Desk Copilot) 独立硬件摄像头边缘桥接器")
    p.add_argument("--server", default="https://edu.executor.life", help="后端服务地址")
    p.add_argument("--source", default="usb:0", help="采集源: usb:0 / 0 / rtsp://user:pass@ip:554/stream")
    p.add_argument("--code", default="", help="首次配对的 6 位配对码（配对后自动保存信任凭证）")
    p.add_argument("--device-name", default="书桌俯拍摄像头", help="在手机观测台显示的机位名称")
    p.add_argument("--state", default="~/.edu_desk_bridge.json", help="本地信任凭证保存路径")
    p.add_argument("--live-fps", type=float, default=1.5, help="实时预览推送帧率 (0.5~3.0)")
    p.add_argument("--lan-host", default="127.0.0.1", help="局域网 MJPEG 服务监听地址 (0.0.0.0 供同网手机访问)")
    p.add_argument("--lan-port", type=int, default=0, help="局域网 MJPEG 预览端口 (默认 0 关闭)")
    p.add_argument(
        "--lan-only-live",
        action="store_true",
        help="开启局域网预览后仅走局域网 5fps 直连，省去云端实时预览帧上行带宽",
    )
    p.add_argument(
        "--list-cameras",
        action="store_true",
        help="探测本机可用 USB 摄像头索引与分辨率并退出",
    )
    p.add_argument(
        "--install-launchd",
        action="store_true",
        help="安装并启动 macOS LaunchAgent 开机自启守护服务（搭配本地 /setup 免命令行配置台）",
    )
    p.add_argument(
        "--uninstall-launchd",
        action="store_true",
        help="停止并卸载 macOS LaunchAgent 守护服务",
    )
    p.add_argument(
        "--status-launchd",
        action="store_true",
        help="查看 macOS LaunchAgent 守护服务状态",
    )
    p.add_argument(
        "--install-systemd",
        action="store_true",
        help="安装并启动 Linux / 树莓派 user-level systemd 自启守护服务（免 sudo）",
    )
    p.add_argument(
        "--uninstall-systemd",
        action="store_true",
        help="停止并卸载 Linux / 树莓派 systemd 守护服务",
    )
    p.add_argument(
        "--status-systemd",
        action="store_true",
        help="查看 Linux / 树莓派 systemd 守护服务状态",
    )
    return p


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="[%(asctime)s] %(levelname)s %(message)s")
    args = build_arg_parser().parse_args(argv)
    if args.install_launchd:
        return install_launchd_agent(args)
    if args.uninstall_launchd:
        return uninstall_launchd_agent()
    if args.status_launchd:
        return status_launchd_agent()
    if args.install_systemd:
        return install_systemd_service(args)
    if args.uninstall_systemd:
        return uninstall_systemd_service()
    if args.status_systemd:
        return status_systemd_service()
    if args.list_cameras:
        cams = list_usb_cameras()
        if not cams:
            print("未检测到可用的 USB 摄像头（请检查连接或系统摄像头权限）。")
        else:
            for c in cams:
                print(f"{c['source']}  ({c['width']}x{c['height']} @ {c['fps']}fps)")
        return 0
    return run_bridge_loop(args)


if __name__ == "__main__":
    sys.exit(main())
