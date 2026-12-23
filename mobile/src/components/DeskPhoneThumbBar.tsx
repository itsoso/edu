import React from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'

type Props = {
  paused: boolean
  hasCleanFrame: boolean
  cameraConnected: boolean
  voiceSupported: boolean
  voiceListening: boolean
  hintsUsed: number
  maxHints: number
  hintLoading: boolean
  verifyLoading: boolean
  finishBusy: boolean
  remoteBusy: boolean
  onVoiceAsk: () => void
  onCaptureClean: () => void
  onCaptureDraft: () => void
  onRequestHint: () => void
  onVerifySolution: () => void
  onFinishSolved: () => void
  onTogglePause: () => void
  onOpenPark: () => void
}

/**
 * 单手机立式伴学底部固定拇指盲操栏（仅手机窄屏做题态显示，React.memo 隔离渲染）：
 * 让孩子在「1 摄像头 + 1 手机」场景下无需上下滚屏，单手一指即可轻声问、要提示、秒核对或收笔。
 */
const DeskPhoneThumbBar = React.memo(function DeskPhoneThumbBar({
  paused,
  hasCleanFrame,
  cameraConnected,
  voiceSupported,
  voiceListening,
  hintsUsed,
  maxHints,
  hintLoading,
  verifyLoading,
  finishBusy,
  remoteBusy,
  onVoiceAsk,
  onCaptureClean,
  onCaptureDraft,
  onRequestHint,
  onVerifySolution,
  onFinishSolved,
  onTogglePause,
  onOpenPark,
}: Props) {
  if (paused) {
    return (
      <View style={styles.bar}>
        <Pressable
          onPress={onTogglePause}
          style={({ pressed }) => [styles.btn, styles.primaryBtn, pressed && styles.pressed]}
        >
          <Text style={styles.primaryText}>▶ 继续写</Text>
        </Pressable>
        <Pressable
          onPress={onOpenPark}
          style={({ pressed }) => [styles.btn, styles.ghostBtn, pressed && styles.pressed]}
        >
          <Text style={styles.ghostText}>🔖 先跳过</Text>
        </Pressable>
      </View>
    )
  }

  const remainingHints = Math.max(0, maxHints - hintsUsed)
  const hintDisabled = hintLoading || remainingHints <= 0 || finishBusy || verifyLoading
  const voiceDisabled = hintLoading || finishBusy || verifyLoading

  return (
    <View style={styles.bar}>
      {!hasCleanFrame && cameraConnected ? (
        <Pressable
          disabled={remoteBusy}
          onPress={onCaptureClean}
          style={({ pressed }) => [
            styles.btn,
            styles.accentBtn,
            remoteBusy && styles.disabled,
            pressed && styles.pressed,
          ]}
        >
          <Text style={styles.accentText}>📸 拍原题</Text>
        </Pressable>
      ) : voiceSupported ? (
        <Pressable
          disabled={voiceDisabled}
          onPress={onVoiceAsk}
          style={({ pressed }) => [
            styles.btn,
            voiceListening ? styles.voiceActiveBtn : styles.secondaryBtn,
            voiceDisabled && styles.disabled,
            pressed && styles.pressed,
          ]}
        >
          <Text style={styles.secondaryText}>{voiceListening ? '⏹ 说完' : '🎙️ 轻声问'}</Text>
        </Pressable>
      ) : (
        <Pressable
          disabled={remoteBusy}
          onPress={onCaptureDraft}
          style={({ pressed }) => [
            styles.btn,
            styles.secondaryBtn,
            remoteBusy && styles.disabled,
            pressed && styles.pressed,
          ]}
        >
          <Text style={styles.secondaryText}>📝 传草稿</Text>
        </Pressable>
      )}

      <Pressable
        disabled={hintDisabled}
        onPress={onRequestHint}
        style={({ pressed }) => [
          styles.btn,
          styles.secondaryBtn,
          hintDisabled && styles.disabled,
          pressed && styles.pressed,
        ]}
      >
        <Text style={styles.secondaryText}>
          {hintLoading
            ? '思考中…'
            : maxHints === 0
              ? '🏆 独立'
              : remainingHints > 0
                ? `💡 提示(${remainingHints})`
                : '💡 已用完'}
        </Text>
      </Pressable>

      <Pressable
        disabled={verifyLoading || hintLoading || finishBusy}
        onPress={onVerifySolution}
        style={({ pressed }) => [
          styles.btn,
          styles.verifyBtn,
          (verifyLoading || hintLoading || finishBusy) && styles.disabled,
          pressed && styles.pressed,
        ]}
      >
        <Text style={styles.verifyText}>{verifyLoading ? '核对中…' : '✓ 核对'}</Text>
      </Pressable>

      <Pressable
        disabled={finishBusy}
        onPress={onFinishSolved}
        style={({ pressed }) => [
          styles.btn,
          styles.primaryBtn,
          finishBusy && styles.disabled,
          pressed && styles.pressed,
        ]}
      >
        <Text style={styles.primaryText}>✓ 写完</Text>
      </Pressable>
    </View>
  )
})

export default DeskPhoneThumbBar

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: '#1f443c',
    backgroundColor: '#0b1d19',
  },
  btn: {
    flex: 1,
    minHeight: 44,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  primaryBtn: {
    backgroundColor: '#daf1ce',
  },
  primaryText: {
    color: '#11392e',
    fontSize: 13,
    fontWeight: '800',
  },
  accentBtn: {
    backgroundColor: '#fde68a',
  },
  accentText: {
    color: '#451a03',
    fontSize: 13,
    fontWeight: '800',
  },
  secondaryBtn: {
    borderWidth: 1,
    borderColor: '#316558',
    backgroundColor: '#14332c',
  },
  voiceActiveBtn: {
    borderWidth: 1,
    borderColor: '#6ee7b7',
    backgroundColor: '#1a5343',
  },
  secondaryText: {
    color: '#e6f4ec',
    fontSize: 12,
    fontWeight: '700',
  },
  verifyBtn: {
    borderWidth: 1,
    borderColor: '#38bdf8',
    backgroundColor: '#0f3042',
  },
  verifyText: {
    color: '#e0f2fe',
    fontSize: 13,
    fontWeight: '700',
  },
  ghostBtn: {
    borderWidth: 1,
    borderColor: '#2a534a',
    backgroundColor: '#102823',
  },
  ghostText: {
    color: '#c7dfd4',
    fontSize: 13,
    fontWeight: '600',
  },
  disabled: {
    opacity: 0.42,
  },
  pressed: {
    opacity: 0.76,
    transform: [{ scale: 0.98 }],
  },
})
