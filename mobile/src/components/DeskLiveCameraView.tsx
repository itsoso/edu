import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  AppState,
  AppStateStatus,
  Image,
  ImageSourcePropType,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import {
  api,
  DeskCameraSettings,
  deskImageSource,
} from '../lib/api'
import {
  DESK_EXPOSURE_LABELS,
  nextDeskExposure,
  normalizeDeskExposure,
} from '../lib/deskDeviceRole'

type Props = {
  sessionId: string
  authToken: string | null
  cameraConnected: boolean
  paused: boolean
  cameraSettings?: DeskCameraSettings
  remoteShutterBusy?: boolean
  compact?: boolean
  onToggleLiveView: (enabled: boolean) => void
  onUpdateCameraSettings: (
    patch: Partial<DeskCameraSettings>,
    triggerPreview?: boolean
  ) => void
  onCaptureClean?: () => void
  onCaptureDraft?: () => void
  onScanSheet?: () => void
  onOpenLightbox?: (source: ImageSourcePropType, title: string, subtitle?: string) => void
}

/**
 * 手机观测台 / 大屏侧栏通用「实时摄像头画面窗」（双缓冲零闪烁 + 按需推流 + 专注隐屏）：
 * - 展开态：750ms 轻量轮询 /live-frame?meta=1，仅当 live_revision 变化时向离屏槽加载新帧，加载完毕原子切槽，零白屏闪烁；
 * - 折叠态（🌿 专注隐屏）：立即下发 live_view=false 通知摄像头停止推送实时帧，实现零带宽零发热零分心。
 */
const DeskLiveCameraView = React.memo(function DeskLiveCameraView({
  sessionId,
  authToken,
  cameraConnected,
  paused,
  cameraSettings,
  remoteShutterBusy = false,
  compact = false,
  onToggleLiveView,
  onUpdateCameraSettings,
  onCaptureClean,
  onCaptureDraft,
  onScanSheet,
  onOpenLightbox,
}: Props) {
  const liveViewOn = Boolean(cameraSettings?.live_view)
  const exposure = normalizeDeskExposure(cameraSettings?.exposure)
  const zoom = cameraSettings?.zoom ?? 1
  const rotation = cameraSettings?.rotation ?? 0

  const [slots, setSlots] = useState<[number, number]>([0, 0])
  const [frontSlot, setFrontSlot] = useState<0 | 1>(0)
  const [liveReady, setLiveReady] = useState(false)
  const [liveError, setLiveError] = useState<string | null>(null)
  const [shownRev, setShownRev] = useState(0)
  const latestRevRef = useRef(0)
  const slotsRef = useRef<[number, number]>([0, 0])
  const frontSlotRef = useRef<0 | 1>(0)
  const appActiveRef = useRef(AppState.currentState !== 'background')
  const liveViewOnRef = useRef(liveViewOn)
  const onToggleLiveViewRef = useRef(onToggleLiveView)
  const bgSleepTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  slotsRef.current = slots
  frontSlotRef.current = frontSlot
  liveViewOnRef.current = liveViewOn
  onToggleLiveViewRef.current = onToggleLiveView

  useEffect(() => {
    let unmounted = false
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      const active = next !== 'background'
      appActiveRef.current = active
      if (!active) {
        // 观测台切入后台超过 3 秒自动关掉实时流，替灯杆摄像头省电降温
        if (liveViewOnRef.current && !bgSleepTimerRef.current) {
          bgSleepTimerRef.current = setTimeout(() => {
            bgSleepTimerRef.current = null
            if (!unmounted && !appActiveRef.current && liveViewOnRef.current) {
              onToggleLiveViewRef.current(false)
            }
          }, 3000)
        }
      } else if (bgSleepTimerRef.current) {
        clearTimeout(bgSleepTimerRef.current)
        bgSleepTimerRef.current = null
      }
    })
    return () => {
      unmounted = true
      sub.remove()
      if (bgSleepTimerRef.current) {
        clearTimeout(bgSleepTimerRef.current)
        bgSleepTimerRef.current = null
      }
    }
  }, [])

  // sessionId 切换时无条件清零，防止新会话 revision 从 1 开始被旧 latestRevRef 拦截
  useEffect(() => {
    latestRevRef.current = 0
    slotsRef.current = [0, 0]
    setSlots([0, 0])
    setFrontSlot(0)
    setShownRev(0)
    setLiveReady(false)
    setLiveError(null)
  }, [sessionId])

  // 关闭实时画面、断开相机或暂停时清理缓冲槽与错误态
  useEffect(() => {
    if (!liveViewOn || !cameraConnected || paused) {
      latestRevRef.current = 0
      slotsRef.current = [0, 0]
      setSlots([0, 0])
      setShownRev(0)
      setLiveReady(false)
      setLiveError(null)
    }
  }, [liveViewOn, cameraConnected, paused])

  useEffect(() => {
    if (!liveViewOn || !cameraConnected || paused || !sessionId) return
    let cancelled = false
    let inFlight = false
    let failCount = 0
    let timerId: ReturnType<typeof setTimeout> | null = null

    const tick = async () => {
      if (cancelled) return
      let nextDelayMs = 500
      if (!inFlight && appActiveRef.current) {
        inFlight = true
        try {
          const meta = await api.getDeskLiveFrameMeta(sessionId)
          if (cancelled) return
          failCount = 0
          setLiveError(null)
          if (meta?.ended || meta?.paused) {
            setLiveReady(false)
            return
          }
          if (meta?.has_live_frame && meta.live_revision > latestRevRef.current) {
            latestRevRef.current = meta.live_revision
            const backSlot: 0 | 1 = frontSlotRef.current === 0 ? 1 : 0
            setSlots((prev) =>
              backSlot === 0 ? [meta.live_revision, prev[1]] : [prev[0], meta.live_revision]
            )
          }
        } catch (err: any) {
          if (cancelled) return
          const status = Number(err?.status || 0)
          if (status === 401 || status === 403 || status === 404) {
            setLiveReady(false)
            setLiveError('会话已结束或权限失效，已停止实时拉流')
            return
          }
          failCount += 1
          nextDelayMs = Math.min(5000, 500 * Math.pow(2, Math.min(failCount, 3)))
          if (failCount >= 2) {
            setLiveError('网络波动，正在自动重连…')
          }
        } finally {
          inFlight = false
        }
      }
      if (!cancelled) {
        timerId = setTimeout(() => {
          void tick()
        }, nextDelayMs)
      }
    }

    void tick()
    return () => {
      cancelled = true
      if (timerId) clearTimeout(timerId)
    }
  }, [sessionId, liveViewOn, cameraConnected, paused])

  const slot0Source = useMemo(
    () => (slots[0] > 0 ? deskImageSource(sessionId, 'live-frame', slots[0], authToken) : undefined),
    [sessionId, slots, authToken]
  )
  const slot1Source = useMemo(
    () => (slots[1] > 0 ? deskImageSource(sessionId, 'live-frame', slots[1], authToken) : undefined),
    [sessionId, slots, authToken]
  )
  const activeSource = frontSlot === 0 ? slot0Source ?? slot1Source : slot1Source ?? slot0Source

  if (!cameraConnected) {
    return null
  }

  if (!liveViewOn) {
    return (
      <View style={styles.collapsedBar}>
        <View style={styles.collapsedMeta}>
          <Text style={styles.collapsedTitle}>🌿 专注隐屏中（摄像头后台静默守护）</Text>
          <Text style={styles.collapsedSub}>展开即可实时查看书桌画面、调焦或定格原题</Text>
        </View>
        <Pressable
          disabled={paused}
          onPress={() => onToggleLiveView(true)}
          style={({ pressed }) => [
            styles.expandBtn,
            paused && { opacity: 0.45 },
            pressed && styles.pressed,
          ]}
        >
          <Text style={styles.expandBtnText}>📺 实时画面</Text>
        </Pressable>
      </View>
    )
  }

  return (
    <View style={[styles.card, compact && styles.cardCompact]}>
      <View style={styles.headerRow}>
        <View style={styles.liveBadge}>
          <View style={[styles.liveDot, liveReady && styles.liveDotOn]} />
          <Text style={styles.liveBadgeText}>
            {paused
              ? '已暂停'
              : liveError
                ? liveError
                : liveReady
                  ? `实时画面${shownRev > 0 ? ` · #${shownRev}` : ''}`
                  : '连接实时画面中…'}
          </Text>
        </View>
        <View style={styles.headerActions}>
          {activeSource && onOpenLightbox && (
            <Pressable
              onPress={() =>
                onOpenLightbox(
                  activeSource,
                  '摄像头实时输入画面',
                  `${zoom}× · ${rotation}° · ${DESK_EXPOSURE_LABELS[exposure]}`
                )
              }
              style={({ pressed }) => [styles.miniChip, pressed && styles.pressed]}
            >
              <Text style={styles.miniChipText}>🔍 全屏</Text>
            </Pressable>
          )}
          <Pressable
            onPress={() => onToggleLiveView(false)}
            style={({ pressed }) => [styles.hideBtn, pressed && styles.pressed]}
          >
            <Text style={styles.hideBtnText}>🌿 专注隐屏</Text>
          </Pressable>
        </View>
      </View>

      <View style={[styles.viewport, compact && styles.viewportCompact]}>
        {slot0Source && (
          <Image
            source={slot0Source}
            style={[styles.liveImg, frontSlot === 0 ? styles.slotFront : styles.slotBack]}
            resizeMode="contain"
            fadeDuration={0}
            onLoad={() => {
              setLiveReady(true)
              const [r0, r1] = slotsRef.current
              if (r0 > r1) {
                setFrontSlot(0)
                setShownRev(r0)
              }
            }}
          />
        )}
        {slot1Source && (
          <Image
            source={slot1Source}
            style={[styles.liveImg, frontSlot === 1 ? styles.slotFront : styles.slotBack]}
            resizeMode="contain"
            fadeDuration={0}
            onLoad={() => {
              setLiveReady(true)
              const [r0, r1] = slotsRef.current
              if (r1 > r0) {
                setFrontSlot(1)
                setShownRev(r1)
              }
            }}
          />
        )}
        {!liveReady && (
          <View style={styles.loadingOverlay}>
            <ActivityIndicator color="#daf1ce" size="small" />
            <Text style={styles.loadingText}>正在等待摄像头回传实时帧…</Text>
          </View>
        )}
      </View>

      <View style={styles.controlsRow}>
        <View style={styles.ctrlGroup}>
          {([1, 1.5, 2] as const).map((z) => {
            const active = zoom === z
            return (
              <Pressable
                key={z}
                onPress={() => onUpdateCameraSettings({ zoom: z }, false)}
                style={[styles.zoomChip, active && styles.zoomChipActive]}
              >
                <Text style={[styles.zoomChipText, active && styles.zoomChipTextActive]}>{z}×</Text>
              </Pressable>
            )
          })}
          <Pressable
            onPress={() => {
              const next = (((rotation + 90) % 360) as 0 | 90 | 180 | 270)
              onUpdateCameraSettings({ rotation: next }, false)
            }}
            style={styles.miniChip}
          >
            <Text style={styles.miniChipText}>🔄 {rotation}°</Text>
          </Pressable>
          <Pressable
            onPress={() => onUpdateCameraSettings({ exposure: nextDeskExposure(exposure) }, false)}
            style={styles.miniChip}
          >
            <Text style={styles.miniChipText}>{DESK_EXPOSURE_LABELS[exposure]}</Text>
          </Pressable>
        </View>

        <View style={styles.ctrlGroup}>
          {onCaptureClean && (
            <Pressable
              disabled={remoteShutterBusy || paused}
              onPress={onCaptureClean}
              style={({ pressed }) => [
                styles.captureBtn,
                (remoteShutterBusy || paused) && { opacity: 0.45 },
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.captureBtnText}>📸 定格原题</Text>
            </Pressable>
          )}
          {onCaptureDraft && (
            <Pressable
              disabled={remoteShutterBusy || paused}
              onPress={onCaptureDraft}
              style={({ pressed }) => [
                styles.miniChip,
                (remoteShutterBusy || paused) && { opacity: 0.45 },
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.miniChipText}>📝 同步草稿</Text>
            </Pressable>
          )}
          {onScanSheet && (
            <Pressable
              disabled={remoteShutterBusy || paused}
              onPress={onScanSheet}
              style={({ pressed }) => [
                styles.miniChip,
                (remoteShutterBusy || paused) && { opacity: 0.45 },
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.miniChipText}>📄 整页切题</Text>
            </Pressable>
          )}
        </View>
      </View>
    </View>
  )
})

export default DeskLiveCameraView

const styles = StyleSheet.create({
  collapsedBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#255246',
    backgroundColor: '#0e2520',
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  collapsedMeta: { flex: 1, gap: 2 },
  collapsedTitle: { color: '#cde8da', fontSize: 13, fontWeight: '700' },
  collapsedSub: { color: '#7fa798', fontSize: 11 },
  expandBtn: {
    borderRadius: 12,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  expandBtnText: { color: '#11392e', fontSize: 12, fontWeight: '700' },
  card: {
    borderRadius: 20,
    borderWidth: 1,
    borderColor: 'rgba(110,231,183,0.34)',
    backgroundColor: '#0d221e',
    padding: 12,
    gap: 10,
  },
  cardCompact: { padding: 10, gap: 8 },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  liveBadge: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  liveDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#f59e0b' },
  liveDotOn: { backgroundColor: '#34d399' },
  liveBadgeText: { color: '#d7f4e5', fontSize: 12, fontWeight: '700' },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  hideBtn: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#316a5a',
    backgroundColor: '#163930',
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  hideBtnText: { color: '#bde8d3', fontSize: 11, fontWeight: '600' },
  viewport: {
    width: '100%',
    height: 220,
    borderRadius: 14,
    overflow: 'hidden',
    backgroundColor: '#050b09',
    borderWidth: 1,
    borderColor: '#1e4239',
    justifyContent: 'center',
    alignItems: 'center',
  },
  viewportCompact: { height: 185 },
  liveImg: {
    ...StyleSheet.absoluteFillObject,
    width: '100%',
    height: '100%',
  },
  slotFront: { zIndex: 2, opacity: 1 },
  slotBack: { zIndex: 1, opacity: 0.01 },
  loadingOverlay: {
    zIndex: 3,
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
  loadingText: { color: '#8bb3a4', fontSize: 12 },
  controlsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  ctrlGroup: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  zoomChip: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#2b584d',
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  zoomChipActive: { backgroundColor: '#daf1ce', borderColor: '#daf1ce' },
  zoomChipText: { color: '#c0ddd0', fontSize: 11, fontWeight: '600' },
  zoomChipTextActive: { color: '#11392e' },
  miniChip: {
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#2a544b',
    backgroundColor: '#112a24',
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  miniChipText: { color: '#d0e6dc', fontSize: 11, fontWeight: '600' },
  captureBtn: {
    borderRadius: 10,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  captureBtnText: { color: '#11392e', fontSize: 12, fontWeight: '700' },
  pressed: { opacity: 0.72 },
})
