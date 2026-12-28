import { api, DeskRtcIceCandidate } from '../api'

export const DESK_RTC_CHUNK_MAX = 16000
export const DESK_RTC_HEADER_BYTES = 8
export const DESK_RTC_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
]

export type DeskRtcConnectionStatus = 'idle' | 'connecting' | 'connected' | 'fallback'

/**
 * 将 http://<ip>:<port>/frame.jpg?token=... 转为同主机持续流式 /stream.mjpeg?token=...
 */
export function toLanMjpegUrl(frameUrl?: string | null): string | null {
  if (!frameUrl || !frameUrl.startsWith('http://')) return null
  if (frameUrl.includes('/stream.mjpeg') || frameUrl.includes('/stream.mjpg')) return frameUrl
  if (!frameUrl.includes('/frame.jpg')) return null
  return frameUrl.replace('/frame.jpg', '/stream.mjpeg')
}

/**
 * 将一帧 JPEG 二进制切片为 <= 16KB 的 SCTP 安全分片（8 字节大端头：frameId:u32, chunkIdx:u16, totalChunks:u16）。
 */
export function chunkBinaryFrame(
  frameId: number,
  bytes: Uint8Array,
  maxPayload = DESK_RTC_CHUNK_MAX
): Uint8Array[] {
  const safeMax = Math.max(1024, Math.min(60000, maxPayload))
  const totalChunks = Math.max(1, Math.ceil(bytes.byteLength / safeMax))
  const out: Uint8Array[] = []
  for (let i = 0; i < totalChunks; i++) {
    const start = i * safeMax
    const slice = bytes.subarray(start, Math.min(bytes.byteLength, start + safeMax))
    const pkt = new Uint8Array(DESK_RTC_HEADER_BYTES + slice.byteLength)
    const view = new DataView(pkt.buffer)
    view.setUint32(0, frameId >>> 0, false)
    view.setUint16(4, i, false)
    view.setUint16(6, totalChunks, false)
    pkt.set(slice, DESK_RTC_HEADER_BYTES)
    out.push(pkt)
  }
  return out
}

/**
 * 无序低延迟 JPEG 分片重组器：遇到更新帧自动丢弃未收齐的旧帧，彻底消除队头阻塞。
 */
export class DeskFrameReassembler {
  private pending = new Map<number, { total: number; received: number; chunks: Array<Uint8Array | null> }>()
  private highestCompleted = 0

  push(packet: ArrayBuffer | Uint8Array): Uint8Array | null {
    const u8 = packet instanceof Uint8Array ? packet : new Uint8Array(packet)
    if (u8.byteLength <= DESK_RTC_HEADER_BYTES) return null
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength)
    const frameId = view.getUint32(0, false)
    const chunkIdx = view.getUint16(4, false)
    const totalChunks = view.getUint16(6, false)
    if (totalChunks === 0 || totalChunks > 256 || chunkIdx >= totalChunks) return null
    if (frameId <= this.highestCompleted) return null

    if (totalChunks === 1) {
      this.highestCompleted = frameId
      this.pruneOlderThan(frameId)
      return u8.slice(DESK_RTC_HEADER_BYTES)
    }

    let entry = this.pending.get(frameId)
    if (!entry || entry.total !== totalChunks) {
      entry = { total: totalChunks, received: 0, chunks: new Array(totalChunks).fill(null) }
      this.pending.set(frameId, entry)
    }
    if (!entry.chunks[chunkIdx]) {
      entry.chunks[chunkIdx] = u8.slice(DESK_RTC_HEADER_BYTES)
      entry.received += 1
    }

    // 最多同时保留 3 帧重组缓冲，防止丢包导致内存增长
    if (this.pending.size > 3) {
      let minId = Infinity
      for (const k of this.pending.keys()) {
        if (k < minId) minId = k
      }
      if (minId !== Infinity) this.pending.delete(minId)
    }

    if (entry.received < entry.total) return null

    let totalLen = 0
    for (const c of entry.chunks) {
      if (!c) return null
      totalLen += c.byteLength
    }
    const merged = new Uint8Array(totalLen)
    let offset = 0
    for (const c of entry.chunks) {
      if (!c) return null
      merged.set(c, offset)
      offset += c.byteLength
    }
    this.highestCompleted = frameId
    this.pruneOlderThan(frameId)
    return merged
  }

  reset() {
    this.pending.clear()
    this.highestCompleted = 0
  }

  private pruneOlderThan(frameId: number) {
    for (const k of Array.from(this.pending.keys())) {
      if (k <= frameId) this.pending.delete(k)
    }
  }
}

export function isWebRtcSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.RTCPeerConnection === 'function'
}

type OffererOptions = {
  sessionId: string
  cameraToken: string
  getStream: () => MediaStream | null
  onStateChange?: (state: DeskRtcConnectionStatus) => void
}

/**
 * Web 摄像头端 WebRTC Offerer（将本地视频轨以局域网 UDP P2P 20–30fps 直推观测台）。
 */
export class DeskWebRtcOfferer {
  private opts: OffererOptions
  private pc: RTCPeerConnection | null = null
  private stopped = false
  private timerId: number | null = null
  private activeEpoch = 0
  private answerApplied = false
  private remoteIceCursor = 0
  private pendingRemoteIce: DeskRtcIceCandidate[] = []

  constructor(opts: OffererOptions) {
    this.opts = opts
  }

  start() {
    if (this.stopped || !isWebRtcSupported()) return
    this.schedulePoll(150)
  }

  stop() {
    this.stopped = true
    if (this.timerId !== null) {
      window.clearTimeout(this.timerId)
      this.timerId = null
    }
    this.closePeer()
    this.opts.onStateChange?.('idle')
  }

  private closePeer() {
    if (this.pc) {
      try {
        this.pc.onicecandidate = null
        this.pc.onconnectionstatechange = null
        this.pc.oniceconnectionstatechange = null
        this.pc.close()
      } catch {
        /* ignore */
      }
      this.pc = null
    }
    this.answerApplied = false
    this.remoteIceCursor = 0
    this.pendingRemoteIce = []
  }

  private schedulePoll(delayMs: number) {
    if (this.stopped) return
    if (this.timerId !== null) window.clearTimeout(this.timerId)
    this.timerId = window.setTimeout(() => void this.pollOnce(), delayMs)
  }

  private async startOfferForEpoch(epoch: number) {
    const stream = this.opts.getStream()
    if (!stream || this.stopped) return

    this.closePeer()
    this.activeEpoch = epoch
    this.opts.onStateChange?.('connecting')

    const pc = new RTCPeerConnection({ iceServers: DESK_RTC_ICE_SERVERS })
    this.pc = pc

    for (const track of stream.getVideoTracks()) {
      pc.addTrack(track, stream)
    }

    pc.onicecandidate = (ev) => {
      if (this.stopped || !ev.candidate || !ev.candidate.candidate || this.pc !== pc) return
      void api
        .postDeskRtcSignal(
          this.opts.sessionId,
          {
            role: 'camera',
            type: 'ice',
            epoch,
            candidate: {
              candidate: ev.candidate.candidate,
              sdpMid: ev.candidate.sdpMid ?? null,
              sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
            },
          },
          this.opts.cameraToken
        )
        .catch(() => {})
    }

    const handleState = () => {
      if (this.stopped || this.pc !== pc) return
      const conn = pc.connectionState
      const ice = pc.iceConnectionState
      if (conn === 'connected' || ice === 'connected' || ice === 'completed') {
        this.opts.onStateChange?.('connected')
      } else if (conn === 'failed' || conn === 'closed' || ice === 'failed' || ice === 'closed') {
        this.opts.onStateChange?.('fallback')
        this.closePeer()
      } else if (conn === 'disconnected' || ice === 'disconnected') {
        this.opts.onStateChange?.('connecting')
      }
    }
    pc.onconnectionstatechange = handleState
    pc.oniceconnectionstatechange = handleState

    try {
      const offer = await pc.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: false })
      if (this.stopped || this.pc !== pc) return
      await pc.setLocalDescription(offer)
      if (!offer.sdp) return
      await api.postDeskRtcSignal(
        this.opts.sessionId,
        {
          role: 'camera',
          type: 'offer',
          epoch,
          sdp: offer.sdp,
          mode: 'video',
        },
        this.opts.cameraToken
      )
    } catch {
      if (this.pc === pc) {
        this.closePeer()
        this.opts.onStateChange?.('fallback')
      }
    }
  }

  private async drainPendingIce() {
    if (!this.pc || !this.pc.remoteDescription) return
    while (this.pendingRemoteIce.length > 0) {
      const cand = this.pendingRemoteIce.shift()
      if (!cand) break
      try {
        await this.pc.addIceCandidate(cand)
      } catch {
        /* ignore stale candidate */
      }
    }
  }

  private async pollOnce() {
    if (this.stopped) return
    let nextDelay = this.pc?.connectionState === 'connected' ? 2400 : 600
    try {
      const sig = await api.getDeskRtcSignal(
        this.opts.sessionId,
        'camera',
        this.remoteIceCursor,
        this.opts.cameraToken
      )
      if (this.stopped) return
      if (sig.ended || sig.paused || !sig.live_view) {
        this.closePeer()
        this.opts.onStateChange?.('idle')
        return
      }
      if (!sig.viewer_wanted) {
        if (this.pc && this.pc.connectionState !== 'connected') {
          this.closePeer()
          this.opts.onStateChange?.('idle')
        }
        nextDelay = 1600
      } else if (sig.epoch > this.activeEpoch || (!this.pc && sig.epoch > 0 && !sig.offer)) {
        await this.startOfferForEpoch(sig.epoch || 1)
        nextDelay = 450
      } else if (this.pc && sig.epoch === this.activeEpoch) {
        if (sig.answer && !this.answerApplied) {
          this.answerApplied = true
          try {
            await this.pc.setRemoteDescription({ type: 'answer', sdp: sig.answer })
            await this.drainPendingIce()
          } catch {
            this.closePeer()
            this.opts.onStateChange?.('fallback')
          }
        }
        if (sig.remote_ice.length > 0) {
          this.remoteIceCursor = sig.next_ice_idx
          this.pendingRemoteIce.push(...sig.remote_ice)
          await this.drainPendingIce()
        }
      }
    } catch {
      nextDelay = 1800
    }
    this.schedulePoll(nextDelay)
  }
}

type ViewerOptions = {
  sessionId: string
  onStream: (stream: MediaStream) => void
  onFrameBlob: (blob: Blob) => void
  onMode?: (mode: 'video' | 'datachannel') => void
  onStateChange?: (state: DeskRtcConnectionStatus) => void
}

/**
 * Web 观测台 WebRTC Viewer：
 * - 自动兼容 Web 摄像头推来的原生 H.264/VP8 MediaStream (24–30fps)
 * - 以及 iPhone/Android 原生摄像头推来的无序二进制 JPEG DataChannel (12–18fps，100% 穿透 HTTPS Mixed Content)
 */
export class DeskWebRtcViewer {
  private opts: ViewerOptions
  private pc: RTCPeerConnection | null = null
  private reassembler = new DeskFrameReassembler()
  private stopped = false
  private pollTimer: number | null = null
  private watchdogTimer: number | null = null
  private disconnectTimer: number | null = null
  private epoch = 0
  private offerApplied = false
  private remoteIceCursor = 0
  private pendingRemoteIce: DeskRtcIceCandidate[] = []
  private receivedMedia = false

  constructor(opts: ViewerOptions) {
    this.opts = opts
  }

  start() {
    if (this.stopped || !isWebRtcSupported()) {
      this.opts.onStateChange?.('fallback')
      return
    }
    void this.initiateHandshake()
  }

  stop() {
    this.stopped = true
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    if (this.watchdogTimer !== null) {
      window.clearTimeout(this.watchdogTimer)
      this.watchdogTimer = null
    }
    if (this.disconnectTimer !== null) {
      window.clearTimeout(this.disconnectTimer)
      this.disconnectTimer = null
    }
    this.closePeer()
    this.opts.onStateChange?.('idle')
  }

  private closePeer() {
    if (this.disconnectTimer !== null) {
      window.clearTimeout(this.disconnectTimer)
      this.disconnectTimer = null
    }
    if (this.pc) {
      try {
        this.pc.ontrack = null
        this.pc.ondatachannel = null
        this.pc.onicecandidate = null
        this.pc.onconnectionstatechange = null
        this.pc.oniceconnectionstatechange = null
        this.pc.close()
      } catch {
        /* ignore */
      }
      this.pc = null
    }
    this.reassembler.reset()
    this.offerApplied = false
    this.remoteIceCursor = 0
    this.pendingRemoteIce = []
    this.receivedMedia = false
  }

  private async initiateHandshake() {
    if (this.stopped) return
    this.closePeer()
    this.opts.onStateChange?.('connecting')
    try {
      const res = await api.postDeskRtcSignal(this.opts.sessionId, {
        role: 'viewer',
        type: 'viewer_ready',
      })
      if (this.stopped) return
      this.epoch = res.epoch || 1
      this.armWatchdog()
      this.schedulePoll(280)
    } catch {
      if (!this.stopped) this.opts.onStateChange?.('fallback')
    }
  }

  private armWatchdog() {
    if (this.watchdogTimer !== null) window.clearTimeout(this.watchdogTimer)
    this.watchdogTimer = window.setTimeout(() => {
      if (!this.stopped && !this.receivedMedia) {
        this.opts.onStateChange?.('fallback')
      }
    }, 8500)
  }

  private schedulePoll(delayMs: number) {
    if (this.stopped) return
    if (this.pollTimer !== null) window.clearTimeout(this.pollTimer)
    this.pollTimer = window.setTimeout(() => void this.pollOnce(), delayMs)
  }

  private async handleOffer(offerSdp: string, mode: 'video' | 'datachannel') {
    if (this.stopped) return
    const pc = new RTCPeerConnection({ iceServers: DESK_RTC_ICE_SERVERS })
    this.pc = pc
    const myEpoch = this.epoch

    pc.onicecandidate = (ev) => {
      if (this.stopped || !ev.candidate || !ev.candidate.candidate || this.pc !== pc) return
      void api
        .postDeskRtcSignal(this.opts.sessionId, {
          role: 'viewer',
          type: 'ice',
          epoch: myEpoch,
          candidate: {
            candidate: ev.candidate.candidate,
            sdpMid: ev.candidate.sdpMid ?? null,
            sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
          },
        })
        .catch(() => {})
    }

    pc.ontrack = (ev) => {
      if (this.stopped || this.pc !== pc) return
      const stream = ev.streams?.[0] ?? new MediaStream([ev.track])
      this.receivedMedia = true
      if (this.watchdogTimer !== null) {
        window.clearTimeout(this.watchdogTimer)
        this.watchdogTimer = null
      }
      this.opts.onMode?.('video')
      this.opts.onStateChange?.('connected')
      this.opts.onStream(stream)
    }

    pc.ondatachannel = (ev) => {
      if (this.stopped || this.pc !== pc) return
      const ch = ev.channel
      ch.binaryType = 'arraybuffer'
      ch.onmessage = (msgEv) => {
        if (this.stopped || this.pc !== pc) return
        if (msgEv.data instanceof ArrayBuffer) {
          const assembled = this.reassembler.push(msgEv.data)
          if (assembled) {
            if (!this.receivedMedia) {
              this.receivedMedia = true
              if (this.watchdogTimer !== null) {
                window.clearTimeout(this.watchdogTimer)
                this.watchdogTimer = null
              }
              this.opts.onMode?.('datachannel')
              this.opts.onStateChange?.('connected')
            }
            const copy = new Uint8Array(assembled.byteLength)
            copy.set(assembled)
            this.opts.onFrameBlob(new Blob([copy.buffer], { type: 'image/jpeg' }))
          }
        }
      }
      ch.onclose = () => {
        if (!this.stopped && this.pc === pc) {
          this.opts.onStateChange?.('fallback')
        }
      }
    }

    const handleState = () => {
      if (this.stopped || this.pc !== pc) return
      const conn = pc.connectionState
      const ice = pc.iceConnectionState
      if (conn === 'connected' || ice === 'connected' || ice === 'completed') {
        if (this.disconnectTimer !== null) {
          window.clearTimeout(this.disconnectTimer)
          this.disconnectTimer = null
        }
      } else if (conn === 'failed' || conn === 'closed' || ice === 'failed' || ice === 'closed') {
        if (this.disconnectTimer !== null) {
          window.clearTimeout(this.disconnectTimer)
          this.disconnectTimer = null
        }
        this.opts.onStateChange?.('fallback')
      } else if (conn === 'disconnected' || ice === 'disconnected') {
        // 给短暂 Wi-Fi 抖动 3 秒自愈窗口，否则回退云中继（受 disconnectTimer 生命周期托管）
        if (this.disconnectTimer === null) {
          this.disconnectTimer = window.setTimeout(() => {
            this.disconnectTimer = null
            if (
              !this.stopped &&
              this.pc === pc &&
              (pc.connectionState === 'disconnected' ||
                pc.connectionState === 'failed' ||
                pc.iceConnectionState === 'disconnected' ||
                pc.iceConnectionState === 'failed')
            ) {
              this.opts.onStateChange?.('fallback')
            }
          }, 3000)
        }
      }
    }
    pc.onconnectionstatechange = handleState
    pc.oniceconnectionstatechange = handleState

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp })
      if (this.stopped || this.pc !== pc) return
      const answer = await pc.createAnswer()
      if (this.stopped || this.pc !== pc) return
      await pc.setLocalDescription(answer)
      if (!answer.sdp) return
      this.opts.onMode?.(mode)
      await api.postDeskRtcSignal(this.opts.sessionId, {
        role: 'viewer',
        type: 'answer',
        epoch: myEpoch,
        sdp: answer.sdp,
      })
      await this.drainPendingIce()
    } catch {
      if (!this.stopped && this.pc === pc) {
        this.opts.onStateChange?.('fallback')
      }
    }
  }

  private async drainPendingIce() {
    if (!this.pc || !this.pc.remoteDescription) return
    while (this.pendingRemoteIce.length > 0) {
      const cand = this.pendingRemoteIce.shift()
      if (!cand) break
      try {
        await this.pc.addIceCandidate(cand)
      } catch {
        /* ignore */
      }
    }
  }

  private async pollOnce() {
    if (this.stopped) return
    let nextDelay = this.receivedMedia ? 3500 : 450
    try {
      const sig = await api.getDeskRtcSignal(this.opts.sessionId, 'viewer', this.remoteIceCursor)
      if (this.stopped) return
      if (sig.ended || sig.paused || !sig.live_view) {
        this.closePeer()
        this.opts.onStateChange?.('idle')
        return
      }
      if (sig.epoch > this.epoch && sig.offer) {
        // 摄像头端因重连发起新一轮 epoch 握手时自动重协商，避免停留在旧 PeerConnection
        this.closePeer()
        this.epoch = sig.epoch
        this.offerApplied = true
        const mode = sig.mode === 'datachannel' ? 'datachannel' : 'video'
        await this.handleOffer(sig.offer, mode)
        nextDelay = 450
      } else if (sig.epoch === this.epoch) {
        if (sig.offer && !this.offerApplied) {
          this.offerApplied = true
          const mode = sig.mode === 'datachannel' ? 'datachannel' : 'video'
          await this.handleOffer(sig.offer, mode)
        }
        if (sig.remote_ice.length > 0) {
          this.remoteIceCursor = sig.next_ice_idx
          this.pendingRemoteIce.push(...sig.remote_ice)
          await this.drainPendingIce()
        }
      }
    } catch {
      nextDelay = 2000
    }
    // 媒体流连通后保持 3.5s 极低频信令巡检，以感知晚到 ICE、摄像头重连新 epoch 或远端暂停/隐屏
    if (!this.stopped) {
      this.schedulePoll(nextDelay)
    }
  }
}
