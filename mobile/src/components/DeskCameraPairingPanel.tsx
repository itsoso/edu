import React from 'react'
import { Image, ImageSourcePropType, Pressable, StyleSheet, Text, View } from 'react-native'
import type {
  DeskConfig,
  DeskSessionState,
  DeskTrustedCameraItem,
} from '../lib/api'
import QrCodeSvg from './QrCodeSvg'

type Props = {
  isTablet: boolean
  session: DeskSessionState | null
  config: DeskConfig | null
  pairUrl: string
  previewImgSource?: ImageSourcePropType
  trustedCameras: DeskTrustedCameraItem[]
  remoteShutterBusy: boolean
  onOpenSession: () => void
  onCapturePreview: () => void
  onUpdateCameraSettings: (
    patch: { zoom?: 1 | 1.5 | 2; rotation?: 0 | 90 | 180 | 270; dim_screen?: boolean },
    triggerPreview?: boolean
  ) => void
  onRefreshPairCode: () => void
  onRevokeTrustedCamera: (deviceId: number) => void
}

/**
 * 右侧「iPhone 观察眼配对与远程机位校准」面板（从 DeskScreen 拆出并 React.memo 隔离渲染）。
 */
const DeskCameraPairingPanel = React.memo(function DeskCameraPairingPanel({
  isTablet,
  session,
  config,
  pairUrl,
  previewImgSource,
  trustedCameras,
  remoteShutterBusy,
  onOpenSession,
  onCapturePreview,
  onUpdateCameraSettings,
  onRefreshPairCode,
  onRevokeTrustedCamera,
}: Props) {
  const telemetry = session?.camera_telemetry
  const lowBat =
    telemetry &&
    typeof telemetry.battery_pct === 'number' &&
    telemetry.battery_pct <= 20 &&
    !telemetry.charging
  const hotThermal =
    telemetry && (telemetry.thermal === 'serious' || telemetry.thermal === 'critical')

  return (
    <View style={[styles.sidePanel, isTablet && { flex: 2 }]}>
      <Text style={styles.eyebrow}>iPhone 观察眼配对</Text>

      {!session || session.ended ? (
        <View style={{ gap: 12 }}>
          <Text style={styles.heroDesc}>
            开启双机会话后生成一次性二维码。在 iPhone 打开 EduMobile →「📷 下一笔观察眼」对准一扫即连，原生 Vision 10fps 防发热。
          </Text>
          <Pressable onPress={onOpenSession} style={styles.secondaryBtn}>
            <Text style={styles.secondaryBtnText}>生成 iPhone 配对码</Text>
          </Pressable>
        </View>
      ) : session.camera_connected ? (
        <View style={styles.calibBox}>
          <View style={styles.calibHeader}>
            <Text style={styles.calibOkTitle}>✓ iPhone 俯拍已就绪</Text>
            <Pressable
              disabled={remoteShutterBusy}
              onPress={onCapturePreview}
              style={[styles.primarySmallBtn, remoteShutterBusy && { opacity: 0.5 }]}
            >
              <Text style={styles.primarySmallBtnText}>🔭 看一眼取景</Text>
            </Pressable>
          </View>
          <Text style={styles.mutedSmall}>
            手机挂在灯杆屏幕朝天花板，直接在 iPad 远程看取景、调硬件变焦与旋转（零 AI 费用）。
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
                    onPress={() => onUpdateCameraSettings({ zoom: z }, true)}
                    style={[styles.zoomChip, active && styles.zoomChipActive]}
                  >
                    <Text style={[styles.zoomChipText, active && styles.zoomChipTextActive]}>
                      {z}×
                    </Text>
                  </Pressable>
                )
              })}
            </View>
            <View style={styles.zoomRow}>
              <Pressable
                onPress={() => {
                  const cur = session.camera_settings?.rotation ?? 0
                  const next = (((cur + 90) % 360) as 0 | 90 | 180 | 270)
                  onUpdateCameraSettings({ rotation: next }, true)
                }}
                style={styles.outlineChip}
              >
                <Text style={styles.outlineChipText}>
                  🔄 旋转 90° ({session.camera_settings?.rotation ?? 0}°)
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
                  {session.camera_settings?.dim_screen ? '☀️ 亮起手机屏' : '🌙 熄暗手机屏'}
                </Text>
              </Pressable>
            </View>
          </View>

          <Pressable onPress={onRefreshPairCode}>
            <Text style={styles.linkText}>重新生成配对码</Text>
          </Pressable>
        </View>
      ) : (
        <View style={styles.qrBlock}>
          {pairUrl ? <QrCodeSvg value={pairUrl} size={146} /> : null}
          <View style={styles.codeCard}>
            <Text style={styles.mutedSmall}>iPhone 原生观察眼扫码或输入 6 位码</Text>
            <Text style={styles.bigPairCode}>{session.pair_code || '------'}</Text>
          </View>
          <Pressable onPress={onRefreshPairCode} style={styles.outlineChip}>
            <Text style={styles.outlineChipText}>刷新配对码</Text>
          </Pressable>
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
