import React, { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { WebView, WebViewMessageEvent } from 'react-native-webview'
import { api } from '../lib/api'
import { deskCameraNative } from '../lib/deskCameraNative'

export type MobileRtcStatus = 'idle' | 'connecting' | 'connected' | 'fallback'

/**
 * 将 http://<ip>:<port>/frame.jpg?token=... 转为持续 15–20fps 局域网 MJPEG 流 URL
 */
export function toMobileLanMjpegUrl(frameUrl?: string | null): string | null {
  if (!frameUrl || !frameUrl.startsWith('http://')) return null
  if (frameUrl.includes('/stream.mjpeg') || frameUrl.includes('/stream.mjpg')) return frameUrl
  if (!frameUrl.includes('/frame.jpg')) return null
  return frameUrl.replace('/frame.jpg', '/stream.mjpeg')
}

function extractHttpOrigin(url: string): string {
  const m = url.match(/^(http:\/\/[^/]+)/i)
  return m ? m[1] : 'http://localhost'
}

type LanMjpegProps = {
  mjpegUrl: string
  onFrameReady: (width: number, height: number) => void
  onError: (reason?: 'timeout' | 'img_error') => void
}

/**
 * 同 Wi-Fi 零延迟 MJPEG 实时画面视图（15–20fps，<50ms，基于系统原生 WKWebView / Chromium MJPEG 解码器）。
 * 外层使用 pointerEvents="none"，不拦截观测台点击画面选单题裁剪手势。
 */
export const DeskLanMjpegView = React.memo(function DeskLanMjpegView({
  mjpegUrl,
  onFrameReady,
  onError,
}: LanMjpegProps) {
  const onFrameReadyRef = useRef(onFrameReady)
  const onErrorRef = useRef(onError)
  onFrameReadyRef.current = onFrameReady
  onErrorRef.current = onError

  const origin = useMemo(() => extractHttpOrigin(mjpegUrl), [mjpegUrl])
  const safeSrc = useMemo(() => JSON.stringify(mjpegUrl), [mjpegUrl])

  const html = useMemo(
    () => `<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>
  html,body{margin:0;padding:0;width:100%;height:100%;background:#050b09;overflow:hidden;display:flex;align-items:center;justify-content:center;}
  img{width:100%;height:100%;object-fit:contain;display:block;-webkit-user-select:none;user-select:none;}
</style>
</head>
<body>
<img id="s" alt="" />
<script>
(function(){
  var img = document.getElementById('s');
  var loaded = false;
  var lastW = 0, lastH = 0;
  function post(obj){
    try { window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify(obj)); } catch(e){}
  }
  function reportDims(){
    var w = img.naturalWidth || 0;
    var h = img.naturalHeight || 0;
    if (w > 0 && h > 0 && (!loaded || w !== lastW || h !== lastH)) {
      loaded = true;
      lastW = w;
      lastH = h;
      post({ type: 'ready', width: w, height: h });
    }
  }
  img.onload = reportDims;
  img.onerror = function(){ clearInterval(dimTimer); post({ type: 'error', reason: 'img_error' }); };
  img.src = ${safeSrc};
  var dimTimer = setInterval(reportDims, 600);
  setTimeout(function(){
    if (!loaded) {
      clearInterval(dimTimer);
      post({ type: 'error', reason: 'timeout' });
    }
  }, 3000);
})();
</script>
</body>
</html>`,
    [safeSrc]
  )

  const handleMessage = (ev: WebViewMessageEvent) => {
    try {
      const msg = JSON.parse(ev.nativeEvent.data)
      if (msg?.type === 'ready' && msg.width > 0 && msg.height > 0) {
        onFrameReadyRef.current(Number(msg.width), Number(msg.height))
      } else if (msg?.type === 'error') {
        onErrorRef.current(msg?.reason === 'timeout' ? 'timeout' : 'img_error')
      }
    } catch {
      /* ignore malformed message */
    }
  }

  return (
    <View pointerEvents="none" style={styles.fill}>
      <WebView
        source={{ html, baseUrl: origin }}
        originWhitelist={['*']}
        javaScriptEnabled
        scrollEnabled={false}
        bounces={false}
        showsHorizontalScrollIndicator={false}
        showsVerticalScrollIndicator={false}
        mixedContentMode="always"
        onMessage={handleMessage}
        onError={() => onErrorRef.current()}
        style={styles.webview}
      />
    </View>
  )
})

const RTC_VIEWER_HTML = `<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>
  html,body{margin:0;padding:0;width:100%;height:100%;background:#050b09;overflow:hidden;display:flex;align-items:center;justify-content:center;}
  video,img{width:100%;height:100%;object-fit:contain;display:none;}
</style>
</head>
<body>
<video id="v" autoplay playsinline muted></video>
<img id="f" alt="" />
<script>
(function(){
  var pc = null;
  var activeEpoch = 0;
  var pendingIce = [];
  var highestDone = 0;
  var pendingFrames = new Map();
  var prevBlobUrl = null;
  var latestJpegBytes = null;
  var v = document.getElementById('v');
  var f = document.getElementById('f');
  var lastW = 0, lastH = 0;

  function post(obj){
    try { window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify(obj)); } catch(e){}
  }

  function closePeer(){
    if (pc) {
      try { pc.close(); } catch(e){}
      pc = null;
    }
    pendingIce = [];
    pendingFrames.clear();
    highestDone = 0;
    latestJpegBytes = null;
    v.srcObject = null;
    v.style.display = 'none';
    f.style.display = 'none';
    if (prevBlobUrl) {
      try { URL.revokeObjectURL(prevBlobUrl); } catch(e){}
      prevBlobUrl = null;
    }
  }

  function reportDims(w, h){
    if (w > 0 && h > 0 && (w !== lastW || h !== lastH)) {
      lastW = w; lastH = h;
      post({ type: 'dims', width: w, height: h });
    }
  }
  v.onloadedmetadata = function(){ reportDims(v.videoWidth, v.videoHeight); };
  v.onresize = function(){ reportDims(v.videoWidth, v.videoHeight); };
  f.onload = function(){ reportDims(f.naturalWidth, f.naturalHeight); };

  function pushChunk(buf){
    var u8 = new Uint8Array(buf);
    if (u8.byteLength <= 8) return null;
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var fid = dv.getUint32(0, false);
    var idx = dv.getUint16(4, false);
    var total = dv.getUint16(6, false);
    if (total === 0 || total > 256 || idx >= total || fid <= highestDone) return null;
    if (total === 1) {
      highestDone = fid;
      pendingFrames.clear();
      return u8.slice(8);
    }
    var e = pendingFrames.get(fid);
    if (!e || e.total !== total) {
      e = { total: total, got: 0, parts: new Array(total) };
      pendingFrames.set(fid, e);
    }
    if (!e.parts[idx]) {
      e.parts[idx] = u8.slice(8);
      e.got++;
    }
    if (pendingFrames.size > 3) {
      var minK = Infinity;
      pendingFrames.forEach(function(_, k){ if (k < minK) minK = k; });
      if (minK !== Infinity) pendingFrames.delete(minK);
    }
    if (e.got < e.total) return null;
    var len = 0;
    for (var i=0;i<e.total;i++) len += e.parts[i].byteLength;
    var out = new Uint8Array(len);
    var off = 0;
    for (var j=0;j<e.total;j++) { out.set(e.parts[j], off); off += e.parts[j].byteLength; }
    highestDone = fid;
    pendingFrames.forEach(function(_, k){ if (k <= fid) pendingFrames.delete(k); });
    return out;
  }

  async function drainIce(){
    if (!pc || !pc.remoteDescription) return;
    while (pendingIce.length) {
      var c = pendingIce.shift();
      try { await pc.addIceCandidate(c); } catch(e){}
    }
  }

  window.__eduRtcCmd = async function(cmd){
    if (!cmd || !cmd.type) return;
    if (cmd.type === 'capture') {
      var reqId = cmd.reqId || 0;
      try {
        if (latestJpegBytes && f.style.display === 'block') {
          var reader = new FileReader();
          reader.onloadend = function(){
            post({ type: 'frame_b64', reqId: reqId, dataUrl: typeof reader.result === 'string' ? reader.result : null });
          };
          reader.onerror = function(){ post({ type: 'frame_b64', reqId: reqId, dataUrl: null }); };
          reader.readAsDataURL(new Blob([latestJpegBytes], { type: 'image/jpeg' }));
          return;
        }
        if (v.style.display === 'block' && v.videoWidth > 0 && v.videoHeight > 0) {
          var c = document.createElement('canvas');
          var longEdge = Math.max(v.videoWidth, v.videoHeight);
          var scale = longEdge > 1440 ? 1440 / longEdge : 1;
          c.width = Math.max(1, Math.round(v.videoWidth * scale));
          c.height = Math.max(1, Math.round(v.videoHeight * scale));
          var ctx = c.getContext('2d');
          if (ctx) {
            ctx.drawImage(v, 0, 0, c.width, c.height);
            post({ type: 'frame_b64', reqId: reqId, dataUrl: c.toDataURL('image/jpeg', 0.85) });
            return;
          }
        }
      } catch(e){}
      post({ type: 'frame_b64', reqId: reqId, dataUrl: null });
      return;
    }
    if (cmd.type === 'close') {
      closePeer();
      return;
    }
    if (cmd.type === 'ice') {
      if (cmd.epoch !== activeEpoch || !cmd.candidate) return;
      pendingIce.push(cmd.candidate);
      await drainIce();
      return;
    }
    if (cmd.type === 'offer') {
      if (typeof RTCPeerConnection !== 'function') {
        post({ type: 'state', state: 'fallback' });
        return;
      }
      closePeer();
      activeEpoch = cmd.epoch || 1;
      pc = new RTCPeerConnection({
        iceServers: [
          { urls: 'stun:stun.cloudflare.com:3478' },
          { urls: 'stun:stun.l.google.com:19302' }
        ]
      });
      var myEpoch = activeEpoch;
      pc.onicecandidate = function(ev){
        if (ev.candidate && ev.candidate.candidate) {
          post({
            type: 'ice',
            epoch: myEpoch,
            candidate: {
              candidate: ev.candidate.candidate,
              sdpMid: ev.candidate.sdpMid || null,
              sdpMLineIndex: typeof ev.candidate.sdpMLineIndex === 'number' ? ev.candidate.sdpMLineIndex : null
            }
          });
        }
      };
      pc.ontrack = function(ev){
        var st = (ev.streams && ev.streams[0]) ? ev.streams[0] : new MediaStream([ev.track]);
        f.style.display = 'none';
        v.style.display = 'block';
        v.srcObject = st;
        try { v.play(); } catch(e){}
        post({ type: 'connected', mode: 'video' });
      };
      pc.ondatachannel = function(ev){
        var ch = ev.channel;
        ch.binaryType = 'arraybuffer';
        ch.onmessage = function(m){
          if (!(m.data instanceof ArrayBuffer)) return;
          var jpg = pushChunk(m.data);
          if (!jpg) return;
          latestJpegBytes = jpg;
          var url = URL.createObjectURL(new Blob([jpg], { type: 'image/jpeg' }));
          var old = prevBlobUrl;
          prevBlobUrl = url;
          v.style.display = 'none';
          f.style.display = 'block';
          f.src = url;
          if (old) setTimeout(function(){ try { URL.revokeObjectURL(old); } catch(e){} }, 300);
          post({ type: 'connected', mode: 'datachannel' });
        };
        ch.onclose = function(){ post({ type: 'state', state: 'fallback' }); };
      };
      var onState = function(){
        if (!pc) return;
        var s = pc.connectionState || pc.iceConnectionState;
        if (s === 'failed' || s === 'closed') post({ type: 'state', state: 'fallback' });
      };
      pc.onconnectionstatechange = onState;
      pc.oniceconnectionstatechange = onState;
      try {
        await pc.setRemoteDescription({ type: 'offer', sdp: cmd.sdp });
        var ans = await pc.createAnswer();
        await pc.setLocalDescription(ans);
        post({ type: 'answer', epoch: myEpoch, sdp: ans.sdp });
        await drainIce();
      } catch(e) {
        post({ type: 'state', state: 'fallback' });
      }
    }
  };
  post({ type: 'bridge_ready' });
})();
</script>
</body>
</html>`

export type DeskWebRtcViewerHandle = {
  captureFrameB64: () => Promise<string | null>
}

type ViewerBridgeProps = {
  sessionId: string
  onConnected: (mode: 'video' | 'datachannel') => void
  onDimensions: (width: number, height: number) => void
  onFallback: () => void
}

/**
 * 观测台内置 OS WebRTC 接收桥（用于接收 Web 浏览器摄像头 20–30fps 视频流，或跨网 WebRTC DataChannel 流）。
 * 零鉴权 Token 进入 WebView：全部信令 HTTP 请求均在 React Native 层完成。
 */
export const DeskWebRtcViewerBridge = React.memo(
  forwardRef<DeskWebRtcViewerHandle, ViewerBridgeProps>(function DeskWebRtcViewerBridge(
    { sessionId, onConnected, onDimensions, onFallback },
    ref
  ) {
    const webRef = useRef<WebView | null>(null)
    const [bridgeReady, setBridgeReady] = useState(false)
    const epochRef = useRef(0)
    const connectedRef = useRef(false)
    const captureSeqRef = useRef(0)
    const pendingCapturesRef = useRef<
      Map<number, { resolve: (val: string | null) => void; timer: ReturnType<typeof setTimeout> }>
    >(new Map())
    const onConnectedRef = useRef(onConnected)
    const onDimensionsRef = useRef(onDimensions)
    const onFallbackRef = useRef(onFallback)
    onConnectedRef.current = onConnected
    onDimensionsRef.current = onDimensions
    onFallbackRef.current = onFallback

    const sendToWeb = (payload: Record<string, unknown>) => {
      const js = `window.__eduRtcCmd && window.__eduRtcCmd(${JSON.stringify(payload)}); true;`
      webRef.current?.injectJavaScript(js)
    }

    const flushPendingCaptures = () => {
      pendingCapturesRef.current.forEach((entry) => {
        clearTimeout(entry.timer)
        entry.resolve(null)
      })
      pendingCapturesRef.current.clear()
    }

    useImperativeHandle(
      ref,
      () => ({
        captureFrameB64: () => {
          if (!connectedRef.current || !webRef.current) return Promise.resolve(null)
          return new Promise<string | null>((resolve) => {
            const reqId = ++captureSeqRef.current
            const timer = setTimeout(() => {
              const entry = pendingCapturesRef.current.get(reqId)
              if (entry) {
                pendingCapturesRef.current.delete(reqId)
                entry.resolve(null)
              }
            }, 1600)
            pendingCapturesRef.current.set(reqId, { resolve, timer })
            try {
              sendToWeb({ type: 'capture', reqId })
            } catch {
              const entry = pendingCapturesRef.current.get(reqId)
              if (entry) {
                clearTimeout(entry.timer)
                pendingCapturesRef.current.delete(reqId)
                entry.resolve(null)
              }
            }
          })
        },
      }),
      []
    )

  useEffect(() => {
    if (!bridgeReady) return
    let cancelled = false
    let pollTimer: ReturnType<typeof setTimeout> | null = null
    let watchdogTimer: ReturnType<typeof setTimeout> | null = null
    let offerSent = false
    let remoteIceCursor = 0
    connectedRef.current = false

    const schedule = (ms: number) => {
      if (cancelled) return
      pollTimer = setTimeout(() => void poll(), ms)
    }

    const poll = async () => {
      if (cancelled) return
      let nextDelay = connectedRef.current ? 3500 : 450
      try {
        const sig = await api.getDeskRtcSignal(sessionId, 'viewer', remoteIceCursor)
        if (cancelled) return
        if (sig.ended || sig.paused || !sig.live_view) {
          sendToWeb({ type: 'close' })
          onFallbackRef.current()
          return
        }
        if (sig.epoch > epochRef.current && sig.offer) {
          epochRef.current = sig.epoch
          offerSent = true
          remoteIceCursor = 0
          connectedRef.current = false
          sendToWeb({ type: 'offer', epoch: sig.epoch, sdp: sig.offer, mode: sig.mode })
          nextDelay = 450
        } else if (sig.epoch === epochRef.current) {
          if (sig.offer && !offerSent) {
            offerSent = true
            sendToWeb({ type: 'offer', epoch: sig.epoch, sdp: sig.offer, mode: sig.mode })
          }
          if (sig.remote_ice.length > 0) {
            remoteIceCursor = sig.next_ice_idx
            for (const cand of sig.remote_ice) {
              sendToWeb({ type: 'ice', epoch: sig.epoch, candidate: cand })
            }
          }
        }
      } catch {
        nextDelay = 1800
      }
      schedule(nextDelay)
    }

    void (async () => {
      try {
        const res = await api.postDeskRtcSignal(sessionId, { role: 'viewer', type: 'viewer_ready' })
        if (cancelled) return
        epochRef.current = res.epoch || 1
        watchdogTimer = setTimeout(() => {
          if (!cancelled && !connectedRef.current) {
            onFallbackRef.current()
          }
        }, 8500)
        schedule(260)
      } catch {
        if (!cancelled) onFallbackRef.current()
      }
    })()

    return () => {
      cancelled = true
      if (pollTimer) clearTimeout(pollTimer)
      if (watchdogTimer) clearTimeout(watchdogTimer)
      flushPendingCaptures()
      sendToWeb({ type: 'close' })
    }
  }, [bridgeReady, sessionId])

  const handleMessage = (ev: WebViewMessageEvent) => {
    try {
      const msg = JSON.parse(ev.nativeEvent.data)
      if (msg?.type === 'bridge_ready') {
        setBridgeReady(true)
      } else if (msg?.type === 'answer' && msg.sdp) {
        void api
          .postDeskRtcSignal(sessionId, {
            role: 'viewer',
            type: 'answer',
            epoch: Number(msg.epoch || epochRef.current),
            sdp: String(msg.sdp),
          })
          .catch(() => {})
      } else if (msg?.type === 'ice' && msg.candidate) {
        void api
          .postDeskRtcSignal(sessionId, {
            role: 'viewer',
            type: 'ice',
            epoch: Number(msg.epoch || epochRef.current),
            candidate: msg.candidate,
          })
          .catch(() => {})
      } else if (msg?.type === 'connected') {
        if (!connectedRef.current) {
          connectedRef.current = true
          onConnectedRef.current(msg.mode === 'datachannel' ? 'datachannel' : 'video')
        }
      } else if (msg?.type === 'dims' && msg.width > 0 && msg.height > 0) {
        onDimensionsRef.current(Number(msg.width), Number(msg.height))
      } else if (msg?.type === 'frame_b64' && typeof msg.reqId === 'number') {
        const entry = pendingCapturesRef.current.get(msg.reqId)
        if (entry) {
          clearTimeout(entry.timer)
          pendingCapturesRef.current.delete(msg.reqId)
          const d = typeof msg.dataUrl === 'string' && msg.dataUrl.startsWith('data:image/')
            ? msg.dataUrl
            : null
          entry.resolve(d)
        }
      } else if (msg?.type === 'state' && msg.state === 'fallback') {
        connectedRef.current = false
        flushPendingCaptures()
        onFallbackRef.current()
      }
    } catch {
      /* ignore */
    }
  }

  return (
    <View pointerEvents="none" style={styles.fill}>
      <WebView
        ref={webRef}
        source={{ html: RTC_VIEWER_HTML, baseUrl: 'https://edu.executor.life' }}
        originWhitelist={['*']}
        javaScriptEnabled
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction={false}
        scrollEnabled={false}
        bounces={false}
        onMessage={handleMessage}
        onError={() => onFallbackRef.current()}
        style={styles.webview}
      />
    </View>
  )
  })
)

const RTC_CAMERA_PUBLISHER_HTML = `<!doctype html>
<html>
<head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:transparent;">
<script>
(function(){
  var pc = null;
  var dc = null;
  var activeEpoch = 0;
  var pendingIce = [];
  var frameId = 0;

  function post(obj){
    try { window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify(obj)); } catch(e){}
  }

  function closePeer(){
    if (dc) { try { dc.close(); } catch(e){} dc = null; }
    if (pc) { try { pc.close(); } catch(e){} pc = null; }
    pendingIce = [];
    post({ type: 'dc_state', open: false });
  }

  async function drainIce(){
    if (!pc || !pc.remoteDescription) return;
    while (pendingIce.length) {
      var c = pendingIce.shift();
      try { await pc.addIceCandidate(c); } catch(e){}
    }
  }

  window.__eduRtcSendB64 = function(b64){
    if (!dc || dc.readyState !== 'open' || !b64) return;
    if (dc.bufferedAmount > 131072) return;
    try {
      var bin = atob(b64);
      var len = bin.length;
      var bytes = new Uint8Array(len);
      for (var i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
      var fid = (++frameId) >>> 0;
      var maxChunk = 16000;
      var total = Math.max(1, Math.ceil(len / maxChunk));
      for (var idx = 0; idx < total; idx++) {
        var start = idx * maxChunk;
        var end = Math.min(len, start + maxChunk);
        var pkt = new Uint8Array(8 + (end - start));
        var dv = new DataView(pkt.buffer);
        dv.setUint32(0, fid, false);
        dv.setUint16(4, idx, false);
        dv.setUint16(6, total, false);
        pkt.set(bytes.subarray(start, end), 8);
        dc.send(pkt);
      }
    } catch(e){}
  };

  window.__eduRtcCamCmd = async function(cmd){
    if (!cmd || !cmd.type) return;
    if (cmd.type === 'close') {
      closePeer();
      return;
    }
    if (cmd.type === 'answer') {
      if (!pc || cmd.epoch !== activeEpoch || !cmd.sdp) return;
      try {
        await pc.setRemoteDescription({ type: 'answer', sdp: cmd.sdp });
        await drainIce();
      } catch(e) {
        closePeer();
      }
      return;
    }
    if (cmd.type === 'ice') {
      if (cmd.epoch !== activeEpoch || !cmd.candidate) return;
      pendingIce.push(cmd.candidate);
      await drainIce();
      return;
    }
    if (cmd.type === 'start_offer') {
      if (typeof RTCPeerConnection !== 'function') {
        post({ type: 'dc_state', open: false });
        return;
      }
      closePeer();
      activeEpoch = cmd.epoch || 1;
      var myEpoch = activeEpoch;
      pc = new RTCPeerConnection({
        iceServers: [
          { urls: 'stun:stun.cloudflare.com:3478' },
          { urls: 'stun:stun.l.google.com:19302' }
        ]
      });
      dc = pc.createDataChannel('desk-frames', { ordered: false, maxRetransmits: 0 });
      dc.binaryType = 'arraybuffer';
      dc.onopen = function(){ post({ type: 'dc_state', open: true }); };
      dc.onclose = function(){ post({ type: 'dc_state', open: false }); };
      dc.onerror = function(){ post({ type: 'dc_state', open: false }); };

      pc.onicecandidate = function(ev){
        if (ev.candidate && ev.candidate.candidate) {
          post({
            type: 'ice',
            epoch: myEpoch,
            candidate: {
              candidate: ev.candidate.candidate,
              sdpMid: ev.candidate.sdpMid || null,
              sdpMLineIndex: typeof ev.candidate.sdpMLineIndex === 'number' ? ev.candidate.sdpMLineIndex : null
            }
          });
        }
      };
      pc.onconnectionstatechange = function(){
        if (!pc) return;
        var s = pc.connectionState || pc.iceConnectionState;
        if (s === 'failed' || s === 'closed') closePeer();
      };
      try {
        var offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        post({ type: 'offer', epoch: myEpoch, sdp: offer.sdp });
      } catch(e) {
        closePeer();
      }
    }
  };
  post({ type: 'bridge_ready' });
})();
</script>
</body>
</html>`

type CameraBridgeProps = {
  sessionId: string
  cameraToken: string
  onConnectedChange: (connected: boolean) => void
  onIdle?: () => void
}

/**
 * 原生摄像头端的隐藏 1×1 WebRTC DataChannel 推流桥：
 * 仅在 HTTPS Web 观测台发起 WebRTC 请求时按需挂载，直接复用原生 Metal/CameraX 编码帧以 12–15fps 局域网 UDP 直推浏览器。
 */
export const DeskWebRtcCameraBridge = React.memo(function DeskWebRtcCameraBridge({
  sessionId,
  cameraToken,
  onConnectedChange,
  onIdle,
}: CameraBridgeProps) {
  const webRef = useRef<WebView | null>(null)
  const [bridgeReady, setBridgeReady] = useState(false)
  const [dcOpen, setDcOpen] = useState(false)
  const activeEpochRef = useRef(0)
  const onConnectedRef = useRef(onConnectedChange)
  const onIdleRef = useRef(onIdle)
  onConnectedRef.current = onConnectedChange
  onIdleRef.current = onIdle

  const sendCmd = (payload: Record<string, unknown>) => {
    const js = `window.__eduRtcCamCmd && window.__eduRtcCamCmd(${JSON.stringify(payload)}); true;`
    webRef.current?.injectJavaScript(js)
  }

  // 信令轮询（仅挂载期间运行）
  useEffect(() => {
    if (!bridgeReady) return
    let cancelled = false
    let pollTimer: ReturnType<typeof setTimeout> | null = null
    let answerSentEpoch = 0
    let remoteIceCursor = 0
    let idleTicks = 0

    const schedule = (ms: number) => {
      if (cancelled) return
      pollTimer = setTimeout(() => void poll(), ms)
    }

    const poll = async () => {
      if (cancelled) return
      let nextDelay = dcOpen ? 2400 : 500
      try {
        const sig = await api.getDeskRtcSignal(sessionId, 'camera', remoteIceCursor, cameraToken)
        if (cancelled) return
        if (sig.ended || sig.paused || !sig.live_view) {
          sendCmd({ type: 'close' })
          onConnectedRef.current(false)
          onIdleRef.current?.()
          return
        }
        if (!sig.viewer_wanted && !dcOpen) {
          idleTicks += 1
          if (idleTicks >= 6) {
            sendCmd({ type: 'close' })
            onIdleRef.current?.()
            return
          }
          nextDelay = 1500
        } else {
          idleTicks = 0
          if (sig.viewer_wanted && sig.epoch > activeEpochRef.current) {
            activeEpochRef.current = sig.epoch
            answerSentEpoch = 0
            remoteIceCursor = 0
            sendCmd({ type: 'start_offer', epoch: sig.epoch })
            nextDelay = 400
          } else if (sig.epoch === activeEpochRef.current) {
            if (sig.answer && answerSentEpoch !== sig.epoch) {
              answerSentEpoch = sig.epoch
              sendCmd({ type: 'answer', epoch: sig.epoch, sdp: sig.answer })
            }
            if (sig.remote_ice.length > 0) {
              remoteIceCursor = sig.next_ice_idx
              for (const cand of sig.remote_ice) {
                sendCmd({ type: 'ice', epoch: sig.epoch, candidate: cand })
              }
            }
          }
        }
      } catch {
        nextDelay = 1600
      }
      schedule(nextDelay)
    }

    schedule(120)
    return () => {
      cancelled = true
      if (pollTimer) clearTimeout(pollTimer)
      sendCmd({ type: 'close' })
      onConnectedRef.current(false)
    }
  }, [bridgeReady, sessionId, cameraToken, dcOpen])

  // DataChannel 打通后，以 ~14fps 拉取原生已编码 JPEG 帧直推浏览器（零重复编码）
  useEffect(() => {
    if (!dcOpen || !deskCameraNative.supportsLatestLanFrameBase64()) return
    let cancelled = false
    let lastSeq = 0
    let timer: ReturnType<typeof setTimeout> | null = null

    const pump = async () => {
      if (cancelled) return
      try {
        const frame = await deskCameraNative.getLatestLanFrameBase64({
          sinceSeq: lastSeq,
          maxEdge: 720,
          quality: 0.6,
        })
        if (!cancelled && !frame.unchanged && frame.base64) {
          lastSeq = frame.seq
          webRef.current?.injectJavaScript(
            `window.__eduRtcSendB64 && window.__eduRtcSendB64(${JSON.stringify(frame.base64)}); true;`
          )
        }
      } catch {
        /* ignore transient grab error */
      }
      if (!cancelled) {
        timer = setTimeout(() => void pump(), 72)
      }
    }

    void pump()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [dcOpen])

  const handleMessage = (ev: WebViewMessageEvent) => {
    try {
      const msg = JSON.parse(ev.nativeEvent.data)
      if (msg?.type === 'bridge_ready') {
        setBridgeReady(true)
      } else if (msg?.type === 'offer' && msg.sdp) {
        void api
          .postDeskRtcSignal(
            sessionId,
            {
              role: 'camera',
              type: 'offer',
              epoch: Number(msg.epoch || activeEpochRef.current),
              sdp: String(msg.sdp),
              mode: 'datachannel',
            },
            cameraToken
          )
          .catch(() => {})
      } else if (msg?.type === 'ice' && msg.candidate) {
        void api
          .postDeskRtcSignal(
            sessionId,
            {
              role: 'camera',
              type: 'ice',
              epoch: Number(msg.epoch || activeEpochRef.current),
              candidate: msg.candidate,
            },
            cameraToken
          )
          .catch(() => {})
      } else if (msg?.type === 'dc_state') {
        const isOpen = Boolean(msg.open)
        setDcOpen(isOpen)
        onConnectedRef.current(isOpen)
      }
    } catch {
      /* ignore */
    }
  }

  return (
    <View pointerEvents="none" style={styles.hiddenBridge}>
      <WebView
        ref={webRef}
        source={{ html: RTC_CAMERA_PUBLISHER_HTML, baseUrl: 'https://edu.executor.life' }}
        originWhitelist={['*']}
        javaScriptEnabled
        onMessage={handleMessage}
        style={styles.hiddenBridge}
      />
    </View>
  )
})

const styles = StyleSheet.create({
  fill: {
    ...StyleSheet.absoluteFillObject,
  },
  webview: {
    flex: 1,
    backgroundColor: '#050b09',
  },
  hiddenBridge: {
    position: 'absolute',
    width: 1,
    height: 1,
    opacity: 0,
    left: -10,
    top: -10,
  },
})
