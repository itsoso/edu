import React, { useState } from 'react'
import { Image, ImageSourcePropType, Pressable, StyleSheet, Text, View } from 'react-native'
import Share from 'react-native-share'
import type {
  DeskCameraSettings,
  DeskConfig,
  DeskSessionState,
  DeskTrustedCameraItem,
} from '../lib/api'
import { API_BASE_URL } from '../lib/config'
import {
  DESK_EXPOSURE_LABELS,
  nextDeskExposure,
  normalizeDeskExposure,
} from '../lib/deskDeviceRole'
import QrCodeSvg from './QrCodeSvg'

type Props = {
  isTablet: boolean
  session: DeskSessionState | null
  config: DeskConfig | null
  pairUrl: string
  previewImgSource?: ImageSourcePropType
  trustedCameras: DeskTrustedCameraItem[]
  remoteShutterBusy: boolean
  openingSession?: boolean
  refreshingPair?: boolean
  onOpenSession: () => void
  onCapturePreview: () => void
  onUpdateCameraSettings: (
    patch: Partial<DeskCameraSettings>,
    triggerPreview?: boolean
  ) => void
  onRefreshPairCode: () => void
  onRevokeTrustedCamera: (deviceId: number) => void
}

/**
 * 右侧「观察眼配对与远程机位校准」面板（支持 Android / iPhone 双手机与独立 USB/RTSP 硬件摄像头）。
 */
const DeskCameraPairingPanel = React.memo(function DeskCameraPairingPanel({
  isTablet,
  session,
  config,
  pairUrl,
  previewImgSource,
  trustedCameras,
  remoteShutterBusy,
  openingSession = false,
  refreshingPair = false,
  onOpenSession,
  onCapturePreview,
  onUpdateCameraSettings,
  onRefreshPairCode,
  onRevokeTrustedCamera,
}: Props) {
  const [showHwGuide, setShowHwGuide] = useState(false)
  const exposure = normalizeDeskExposure(session?.camera_settings?.exposure)
  const liveViewOn = Boolean(session?.camera_settings?.live_view)
  const telemetry = session?.camera_telemetry
  const lowBat =
    telemetry &&
    typeof telemetry.battery_pct === 'number' &&
    telemetry.battery_pct <= 20 &&
    !telemetry.charging
  const hotThermal =
    telemetry && (telemetry.thermal === 'serious' || telemetry.thermal === 'critical')
  const sq = (v: string) => `'${v.replace(/'/g, "'\\''")}'`
  const hwCmd = `python3 backend/desk_cam_bridge.py --server ${sq(API_BASE_URL)} --source usb:0 --code ${sq(session?.pair_code || '<6位配对码>')} --lan-host 0.0.0.0 --lan-port 8765`

  return (
    <View style={[styles.sidePanel, isTablet && { flex: 2 }]}>
      <Text style={styles.eyebrow}>观察眼配对（手机 / 硬件摄像头）</Text>

      {!session || session.ended ? (
        <View style={{ gap: 12 }}>
          <Text style={styles.heroDesc}>
            开启会话后生成一次性配对码。另一台 Android / iPhone 打开本 App 选「📷 设为摄像头」免登录一扫即连，或直接接入 USB / RTSP 硬件摄像头。
          </Text>
          <Pressable
            disabled={openingSession}
            onPress={onOpenSession}
            style={[styles.secondaryBtn, openingSession && { opacity: 0.5 }]}
          >
            <Text style={styles.secondaryBtnText}>
              {openingSession ? '正在生成配对码…' : '生成摄像头配对码'}
            </Text>
          </Pressable>
        </View>
      ) : session.camera_connected ? (
        <View style={styles.calibBox}>
          <View style={styles.calibHeader}>
            <Text style={styles.calibOkTitle}>
              ✓ 观察眼已就绪 ({session.camera_client || 'cam'})
            </Text>
            <View style={styles.zoomRow}>
              <Pressable
                onPress={() => onUpdateCameraSettings({ live_view: !liveViewOn }, false)}
                style={[styles.primarySmallBtn, liveViewOn && styles.liveActiveBtn]}
              >
                <Text style={styles.primarySmallBtnText}>
                  {liveViewOn ? '🌿 关闭实时流' : '📺 开启实时画面'}
                </Text>
              </Pressable>
              <Pressable
                disabled={remoteShutterBusy}
                onPress={onCapturePreview}
                style={[styles.outlineChip, remoteShutterBusy && { opacity: 0.5 }]}
              >
                <Text style={styles.outlineChipText}>🔭 看一眼取景</Text>
              </Pressable>
            </View>
          </View>
          <Text style={styles.mutedSmall}>
            摄像头俯拍纸面，可在观测台直接看实时画面、调变焦/旋转与大路灯抗反光曝光（零 AI 费用）。
          </Text>

          {telemetry && (lowBat || hotThermal || typeof telemetry.battery_pct === 'number') && (
            <View style={styles.telemetryRow}>
              {typeof telemetry.battery_pct === 'number' && (
                <Text style={[styles.telemetryText, lowBat && styles.telemetryWarn]}>
                  {telemetry.charging ? '⚡' : '🔋'} 灯杆电量 {telemetry.battery_pct}%
                  {lowBat ? '（建议插上充电线）' : ''}
                </Text>
              )}
              {hotThermal && (
                <Text style={[styles.telemetryText, styles.telemetryWarn]}>
                  🌡️ 机身略热（已自动降频保护）
                </Text>
              )}
            </View>
          )}

          {previewImgSource && (
            <View style={styles.previewFrameBox}>
              <Image source={previewImgSource} style={styles.previewImg} resizeMode="contain" />
            </View>
          )}

          <View style={styles.calibControls}>
            <View style={styles.zoomRow}>
              <Text style={styles.mutedSmall}>远程变焦:</Text>
              {([1, 1.5, 2] as const).map((z) => {
                const active = (session.camera_settings?.zoom ?? 1) === z
                return (
                  <Pressable
                    key={z}
                    onPress={() => onUpdateCameraSettings({ zoom: z }, !liveViewOn)}
                    style={[styles.zoomChip, active && styles.zoomChipActive]}
                  >
                    <Text style={[styles.zoomChipText, active && styles.zoomChipTextActive]}>
                      {z}×
                    </Text>
                  </Pressable>
                )
              })}
              <Pressable
                onPress={() =>
                  onUpdateCameraSettings({ exposure: nextDeskExposure(exposure) }, !liveViewOn)
                }
                style={styles.outlineChip}
              >
                <Text style={styles.outlineChipText}>{DESK_EXPOSURE_LABELS[exposure]}</Text>
              </Pressable>
            </View>
            <View style={styles.zoomRow}>
              <Pressable
                onPress={() => {
                  const cur = session.camera_settings?.rotation ?? 0
                  const next = (((cur + 270) % 360) as 0 | 90 | 180 | 270)
                  onUpdateCameraSettings({ rotation: next }, !liveViewOn)
                }}
                style={styles.outlineChip}
              >
                <Text style={styles.outlineChipText}>↺ 左转</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  const cur = session.camera_settings?.rotation ?? 0
                  const next = (((cur + 90) % 360) as 0 | 90 | 180 | 270)
                  onUpdateCameraSettings({ rotation: next }, !liveViewOn)
                }}
                style={styles.outlineChip}
              >
                <Text style={styles.outlineChipText}>
                  ↻ 右转 ({session.camera_settings?.rotation ?? 0}°)
                </Text>
              </Pressable>
              <Pressable
                onPress={() =>
                  onUpdateCameraSettings(
                    { dim_screen: !session.camera_settings?.dim_screen },
                    false
                  )
                }
                style={styles.outlineChip}
              >
                <Text style={styles.outlineChipText}>
                  {session.camera_settings?.dim_screen ? '☀️ 亮起采集屏' : '🌙 熄暗采集屏'}
                </Text>
              </Pressable>
            </View>
          </View>

          <Pressable
            disabled={refreshingPair}
            onPress={onRefreshPairCode}
            style={refreshingPair ? { opacity: 0.5 } : undefined}
          >
            <Text style={styles.linkText}>
              {refreshingPair ? '正在刷新配对码…' : '重新生成配对码'}
            </Text>
          </Pressable>
        </View>
      ) : (
        <View style={styles.qrBlock}>
          {pairUrl ? <QrCodeSvg value={pairUrl} size={146} /> : null}
          <View style={styles.codeCard}>
            <Text style={styles.mutedSmall}>
              另一台手机（Android / iPhone）扫码或输入 6 位码
            </Text>
            <Text style={styles.bigPairCode}>{session.pair_code || '------'}</Text>
          </View>
          <View style={styles.zoomRow}>
            <Pressable
              disabled={refreshingPair}
              onPress={onRefreshPairCode}
              style={[styles.outlineChip, refreshingPair && { opacity: 0.5 }]}
            >
              <Text style={styles.outlineChipText}>
                {refreshingPair ? '刷新中…' : '刷新配对码'}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setShowHwGuide((v) => !v)}
              style={styles.outlineChip}
            >
              <Text style={styles.outlineChipText}>
                {showHwGuide ? '收起硬件摄像头指令' : '🔌 接 USB/RTSP 摄像头'}
              </Text>
            </Pressable>
          </View>
          {showHwGuide && (
            <View style={styles.hwBox}>
              <View style={styles.calibHeader}>
                <Text style={styles.hwTitle}>独立硬件摄像头（USB 4K AF / RTSP）接入</Text>
                <Pressable
                  onPress={() => {
                    void Promise.resolve(
                      Share.open({
                        title: '下一笔 硬件摄像头接入命令',
                        message: hwCmd,
                        failOnCancel: false,
                      })
                    ).catch(() => {})
                  }}
                  style={styles.outlineChip}
                >
                  <Text style={styles.outlineChipText}>📤 分享命令</Text>
                </Pressable>
              </View>
              <Text style={styles.hwDesc}>
                先用 --list-cameras 查看 USB 编号，再在书房电脑 / 树莓派运行下方命令（支持 --source rtsp://...）；macOS 可附加 --install-launchd、Linux/树莓派可附加 --install-systemd 设为开机自启，并在浏览器打开本地 /setup 配置台：
              </Text>
              <Text selectable style={styles.hwCode}>
                {hwCmd}
              </Text>
            </View>
          )}
        </View>
      )}

      {trustedCameras.length > 0 && (
        <View style={styles.trustedBox}>
          {trustedCameras.map((cam) => (
            <View key={cam.id} style={styles.trustedRow}>
              <Text style={styles.trustedText} numberOfLines={1}>
                📌 已绑定固定机位：{cam.device_name}（开伴学免扫码自动连）
              </Text>
              <Pressable onPress={() => onRevokeTrustedCamera(cam.id)}>
                <Text style={styles.trustedRevoke}>解绑</Text>
              </Pressable>
            </View>
          ))}
        </View>
      )}

      <Text style={styles.privacyFoot}>
        只拍桌面纸笔，不拍人脸，不录视频文件，不向家长端推送实时画面。
        {config?.vision_configured ? `视觉:${config.vision_model}` : ''}
        {config?.solver_fallback_configured ? ` · 热备:${config.solver_fallback_model}` : ''}
      </Text>
    </View>
  )
})

export default DeskCameraPairingPanel

const styles = StyleSheet.create({
  sidePanel: {
    borderRadius: 24,
    borderWidth: 1,
    borderColor: '#21473f',
    backgroundColor: '#102823',
    padding: 20,
    gap: 14,
  },
  eyebrow: { color: '#89b5a2', fontSize: 11, letterSpacing: 1.4, fontWeight: '600' },
  heroDesc: { color: '#9dbab0', fontSize: 13, lineHeight: 20 },
  secondaryBtn: {
    minHeight: 46,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#3c7465',
    backgroundColor: '#18443a',
    paddingHorizontal: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryBtnText: { color: '#eaf5ed', fontSize: 14, fontWeight: '600' },
  calibBox: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(16,185,129,0.32)',
    backgroundColor: 'rgba(6,78,59,0.28)',
    padding: 14,
    gap: 10,
  },
  calibHeader: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  calibOkTitle: { color: '#a7f3d0', fontSize: 14, fontWeight: '700' },
  primarySmallBtn: {
    borderRadius: 10,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 11,
    paddingVertical: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primarySmallBtnText: { color: '#11392e', fontSize: 12, fontWeight: '700' },
  liveActiveBtn: { backgroundColor: '#a7f3d0' },
  hwBox: {
    width: '100%',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#29574b',
    backgroundColor: '#0b1e1a',
    padding: 10,
    gap: 6,
  },
  hwTitle: { color: '#bce8d3', fontSize: 12, fontWeight: '700' },
  hwDesc: { color: '#84ac9c', fontSize: 11, lineHeight: 16 },
  hwCode: {
    color: '#daf1ce',
    fontSize: 11,
    backgroundColor: '#06120f',
    padding: 8,
    borderRadius: 8,
    fontFamily: 'Courier',
  },
  mutedSmall: { color: '#8db2a2', fontSize: 12 },
  telemetryRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  telemetryText: { color: '#9ed5be', fontSize: 11, fontWeight: '600' },
  telemetryWarn: { color: '#fde68a' },
  previewFrameBox: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#2c5d51',
    backgroundColor: 'rgba(0,0,0,0.45)',
    overflow: 'hidden',
  },
  previewImg: { width: '100%', height: 170 },
  calibControls: {
    borderTopWidth: 1,
    borderTopColor: 'rgba(16,185,129,0.2)',
    paddingTop: 10,
    gap: 8,
  },
  zoomRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  zoomChip: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#2b584d',
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  zoomChipActive: { backgroundColor: '#daf1ce', borderColor: '#daf1ce' },
  zoomChipText: { color: '#c0ddd0', fontSize: 12, fontWeight: '600' },
  zoomChipTextActive: { color: '#11392e' },
  outlineChip: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#2a544b',
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  outlineChipText: { color: '#cde2d7', fontSize: 12 },
  qrBlock: { alignItems: 'center', gap: 12 },
  codeCard: {
    width: '100%',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#2c5e52',
    backgroundColor: '#0b1d19',
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: 'center',
  },
  bigPairCode: {
    color: '#daf1ce',
    fontSize: 26,
    fontWeight: '800',
    letterSpacing: 6,
    marginTop: 4,
  },
  trustedBox: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#255045',
    backgroundColor: '#0e2520',
    padding: 10,
    gap: 6,
  },
  trustedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  trustedText: { color: '#9ad5bc', fontSize: 12, flex: 1 },
  trustedRevoke: { color: '#fda4af', fontSize: 12, fontWeight: '600' },
  privacyFoot: {
    borderTopWidth: 1,
    borderTopColor: '#1d3e37',
    paddingTop: 10,
    color: '#7fa395',
    fontSize: 11,
    lineHeight: 17,
  },
  linkText: { color: '#8fd4b6', fontSize: 12, textDecorationLine: 'underline' },
})
