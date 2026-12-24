import React from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { DeskRegion, DeskVerificationResult } from '../lib/api'
import MathText from './MathText'

type Props = {
  verification: DeskVerificationResult
  hasDraftImage: boolean
  canRequestHint?: boolean
  verifying?: boolean
  finishBusy?: boolean
  onInspectRegion?: (region: DeskRegion) => void
  onRetryVerify: () => void
  onAskHint?: () => void
  onFinishSolved: () => void
  onDismiss: () => void
}

const VERDICT_META: Record<
  DeskVerificationResult['verdict'],
  { title: string; tone: 'ok' | 'warn' | 'muted' }
> = {
  correct: { title: '✅ 推导与结论核对正确！', tone: 'ok' },
  minor_slip: { title: '🔍 思路对，但有一处小瑕疵待核对', tone: 'warn' },
  needs_rethink: { title: '🧭 这一步方向可以再检视一下', tone: 'warn' },
  incomplete: { title: '📝 过程还没写到最终结论', tone: 'muted' },
  unclear: { title: '📷 刚才笔迹稍偏模糊', tone: 'muted' },
}

/**
 * 「写完秒核对解答（不剧透）」结果卡：
 * - 不消耗本题目 2 次启发提示配额
 * - 核对不对时绝不给出正确数值/公式，只定位可疑推演行让孩子自己揪出小错
 */
const DeskVerifyBanner = React.memo(function DeskVerifyBanner({
  verification,
  hasDraftImage,
  canRequestHint = false,
  verifying = false,
  finishBusy = false,
  onInspectRegion,
  onRetryVerify,
  onAskHint,
  onFinishSolved,
  onDismiss,
}: Props) {
  const meta = VERDICT_META[verification.verdict] || VERDICT_META.unclear
  const isOk = meta.tone === 'ok'
  const isWarn = meta.tone === 'warn'

  return (
    <View
      style={[
        styles.banner,
        isOk ? styles.bannerOk : isWarn ? styles.bannerWarn : styles.bannerMuted,
      ]}
    >
      <View style={styles.header}>
        <Text style={[styles.title, isOk && styles.titleOk, isWarn && styles.titleWarn]}>
          {meta.title}
        </Text>
        <View style={styles.headerRight}>
          <Text style={styles.badge}>不扣提示次数 · 无剧透</Text>
          <Pressable onPress={onDismiss} hitSlop={8}>
            <Text style={styles.dismissText}>收起</Text>
          </Pressable>
        </View>
      </View>

      <MathText text={verification.feedback} style={styles.feedback} />

      {verification.first_issue_line && verification.verdict !== 'correct' ? (
        <MathText
          text={`重点复核：${verification.first_issue_line}`}
          style={styles.checkLine}
        />
      ) : null}

      <View style={styles.actions}>
        {isOk ? (
          <Pressable
            disabled={finishBusy}
            onPress={onFinishSolved}
            style={({ pressed }) => [
              styles.primaryBtn,
              finishBusy && { opacity: 0.5 },
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.primaryBtnText}>直接点「写完了」🎉</Text>
          </Pressable>
        ) : (
          <>
            {hasDraftImage && verification.draft_region && onInspectRegion ? (
              <Pressable
                onPress={() => onInspectRegion(verification.draft_region!)}
                style={({ pressed }) => [styles.inspectBtn, pressed && styles.pressed]}
              >
                <Text style={styles.inspectBtnText}>🎯 看草稿该行</Text>
              </Pressable>
            ) : null}
            <Pressable
              disabled={verifying}
              onPress={onRetryVerify}
              style={({ pressed }) => [
                styles.retryBtn,
                verifying && { opacity: 0.5 },
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.retryBtnText}>
                {verifying ? '核对中…' : '改完再核对一次'}
              </Text>
            </Pressable>
            {canRequestHint && onAskHint && isWarn ? (
              <Pressable
                disabled={verifying}
                onPress={onAskHint}
                style={({ pressed }) => [
                  styles.hintBtn,
                  verifying && { opacity: 0.5 },
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.hintBtnText}>💡 卡住了？给一句提示</Text>
              </Pressable>
            ) : null}
          </>
        )}
      </View>
    </View>
  )
})

export default DeskVerifyBanner

const styles = StyleSheet.create({
  banner: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 13,
    gap: 8,
  },
  bannerOk: {
    borderColor: 'rgba(110, 231, 183, 0.55)',
    backgroundColor: 'rgba(6, 78, 59, 0.45)',
  },
  bannerWarn: {
    borderColor: 'rgba(251, 191, 36, 0.55)',
    backgroundColor: 'rgba(92, 56, 16, 0.42)',
  },
  bannerMuted: {
    borderColor: '#2c5b50',
    backgroundColor: '#102924',
  },
  header: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  title: { color: '#e6f5ed', fontSize: 14, fontWeight: '700' },
  titleOk: { color: '#a7f3d0' },
  titleWarn: { color: '#fde68a' },
  badge: {
    color: '#91b9a9',
    fontSize: 10,
    backgroundColor: 'rgba(0,0,0,0.28)',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 8,
    overflow: 'hidden',
  },
  dismissText: { color: '#9ab9ac', fontSize: 12 },
  feedback: { color: '#f3f7f2', fontSize: 13, lineHeight: 20 },
  checkLine: { color: '#fcd34d', fontSize: 12, fontWeight: '600' },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    marginTop: 2,
  },
  primaryBtn: {
    borderRadius: 11,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 13,
    paddingVertical: 7,
  },
  primaryBtnText: { color: '#11392e', fontSize: 12, fontWeight: '700' },
  inspectBtn: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#f59e0b',
    backgroundColor: 'rgba(180, 83, 9, 0.5)',
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  inspectBtnText: { color: '#fef3c7', fontSize: 12, fontWeight: '700' },
  retryBtn: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#3c7465',
    backgroundColor: '#163b33',
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  retryBtnText: { color: '#e4f4ec', fontSize: 12, fontWeight: '600' },
  hintBtn: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#4c947f',
    backgroundColor: 'rgba(20, 75, 62, 0.6)',
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  hintBtnText: { color: '#d1fae5', fontSize: 12, fontWeight: '600' },
  pressed: { opacity: 0.72, transform: [{ scale: 0.985 }] },
})
