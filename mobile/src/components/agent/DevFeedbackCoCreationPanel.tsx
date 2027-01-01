import React, { useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { api, type DevFeedbackItem } from '../../lib/api'

const STEPS = [
  { key: 'queued', label: '已排队' },
  { key: 'discussing', label: '方案讨论' },
  { key: 'processing', label: '研发处理' },
  { key: 'shipped', label: '已上线' },
]

function stepRank(stage: string): number {
  if (stage === 'queued') return 0
  if (stage === 'discussing') return 1
  if (stage === 'processing') return 2
  if (stage === 'shipped') return 3
  return 0
}

export default function DevFeedbackCoCreationPanel({
  item,
  onUpdated,
}: {
  item: DevFeedbackItem
  onUpdated?: (updated: DevFeedbackItem) => void
}) {
  const [liveItem, setLiveItem] = useState<DevFeedbackItem>(item)
  const [replyText, setReplyText] = useState('')
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [err, setErr] = useState('')
  const reqGenRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setLiveItem(item)
  }, [item])

  const curRank = stepRank(liveItem.stage)
  const quickOptions = liveItem.pending_interaction?.quick_options || []

  async function refreshStatus() {
    if (refreshing || busy || typeof api.getMyDevFeedback !== 'function') return
    const gen = ++reqGenRef.current
    setRefreshing(true)
    setErr('')
    try {
      const fresh = await api.getMyDevFeedback(liveItem.id)
      if (!mountedRef.current || gen !== reqGenRef.current) return
      setLiveItem(fresh)
      onUpdated?.(fresh)
    } catch (e) {
      if (!mountedRef.current || gen !== reqGenRef.current) return
      setErr(e instanceof Error ? e.message : '刷新进度失败，请稍后重试')
    } finally {
      if (mountedRef.current && gen === reqGenRef.current) setRefreshing(false)
    }
  }

  async function sendAction(action: 'reply' | 'confirm_plan' | 'reopen', textOverride?: string) {
    const text = (textOverride ?? replyText).trim()
    if (action === 'reply' && !text) return
    const gen = ++reqGenRef.current
    setBusy(true)
    setRefreshing(false)
    setErr('')
    try {
      const updated = await api.replyDevFeedback(liveItem.id, { action, text })
      if (!mountedRef.current || gen !== reqGenRef.current) return
      setReplyText('')
      setLiveItem(updated)
      onUpdated?.(updated)
    } catch (e) {
      if (!mountedRef.current || gen !== reqGenRef.current) return
      setErr(e instanceof Error ? e.message : '发送失败，请重试')
    } finally {
      if (mountedRef.current && gen === reqGenRef.current) setBusy(false)
    }
  }

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.badgeRow}>
          <View style={styles.stagePill}>
            <View style={styles.stageDot} />
            <Text style={styles.stageText}>{liveItem.stage_label || liveItem.stage}</Text>
          </View>
          <Text style={styles.idText}>
            #{liveItem.id}
            {liveItem.hub_request_id ? ` · ${liveItem.hub_request_id}` : ''}
          </Text>
        </View>
        <View style={styles.headerRight}>
          {!!liveItem.route && <Text style={styles.routeTag}>{liveItem.route}</Text>}
          <Pressable
            disabled={refreshing || busy}
            onPress={() => void refreshStatus()}
            style={[styles.refreshBtn, (refreshing || busy) && styles.disabledBtn]}
          >
            <Text style={styles.refreshBtnText}>{refreshing ? '刷新中' : '↻ 刷新'}</Text>
          </Pressable>
        </View>
      </View>

      {liveItem.stage !== 'archived' && (
        <View style={styles.stepsRow}>
          {STEPS.map((st, idx) => {
            const active = idx <= curRank
            return (
              <View key={st.key} style={styles.stepCol}>
                <View style={[styles.stepBar, active && styles.stepBarActive]} />
                <Text style={[styles.stepLabel, active && styles.stepLabelActive]}>{st.label}</Text>
              </View>
            )
          })}
        </View>
      )}

      <Text style={styles.descText}>{liveItem.description}</Text>

      {!!liveItem.release_ref && (
        <View style={styles.releaseBox}>
          <Text style={styles.releaseText}>发布版本 / 变更：{liveItem.release_ref}</Text>
        </View>
      )}

      {liveItem.cocreation_thread && liveItem.cocreation_thread.length > 0 && (
        <View style={styles.threadBox}>
          <Text style={styles.threadHeading}>共创进度与讨论</Text>
          {liveItem.cocreation_thread.map((turn, idx) => (
            <View
              key={`${turn.created_at || idx}-${idx}`}
              style={[
                styles.turnBubble,
                turn.role === 'system' ? styles.systemBubble : styles.userBubble,
              ]}
            >
              <Text
                style={[
                  styles.turnRole,
                  turn.role === 'system' ? styles.systemRole : styles.userRole,
                ]}
              >
                {turn.role === 'system' ? '小趋势研发助手' : '你的回复'}
              </Text>
              <Text style={turn.role === 'system' ? styles.systemText : styles.userText}>
                {turn.text}
              </Text>
            </View>
          ))}
        </View>
      )}

      {quickOptions.length > 0 && (
        <View style={styles.quickRow}>
          {quickOptions.map((opt) => (
            <Pressable
              key={opt}
              disabled={busy}
              onPress={() => void sendAction('reply', opt)}
              style={styles.quickChip}
            >
              <Text style={styles.quickChipText}>{opt}</Text>
            </Pressable>
          ))}
        </View>
      )}

      {!!err && <Text style={styles.errText}>{err}</Text>}

      <View style={styles.replyArea}>
        <View style={styles.inputRow}>
          <TextInput
            value={replyText}
            onChangeText={setReplyText}
            placeholder="补充细节、回答方案问题…"
            placeholderTextColor="#94A3B8"
            style={styles.input}
          />
          <Pressable
            disabled={busy || !replyText.trim()}
            onPress={() => void sendAction('reply')}
            style={[styles.replyBtn, (busy || !replyText.trim()) && styles.disabledBtn]}
          >
            <Text style={styles.replyBtnText}>回复</Text>
          </Pressable>
        </View>

        <View style={styles.actionRow}>
          {liveItem.stage === 'discussing' && (
            <Pressable
              disabled={busy}
              onPress={() => void sendAction('confirm_plan')}
              style={styles.confirmPlanBtn}
            >
              <Text style={styles.confirmPlanText}>✓ 确认方案并推进</Text>
            </Pressable>
          )}
          {(liveItem.stage === 'shipped' || liveItem.stage === 'archived') && (
            <Pressable
              disabled={busy}
              onPress={() => void sendAction('reopen')}
              style={styles.reopenBtn}
            >
              <Text style={styles.reopenText}>重新打开</Text>
            </Pressable>
          )}
        </View>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#F7F6F2',
    borderColor: '#E2DDD1',
    borderWidth: 1,
    borderRadius: 16,
    padding: 14,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  badgeRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  refreshBtn: {
    backgroundColor: '#FFFFFF',
    borderColor: '#DDD7CB',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  refreshBtnText: { fontSize: 11, color: '#115738', fontWeight: '600' },
  stagePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: '#E8F3EC',
    borderColor: '#BBD8C7',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  stageDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: '#115738' },
  stageText: { fontSize: 12, fontWeight: '600', color: '#115738' },
  idText: { fontSize: 12, color: '#64748B' },
  routeTag: {
    fontSize: 11,
    color: '#475569',
    backgroundColor: '#FFFFFF',
    borderColor: '#E2E8F0',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  stepsRow: { flexDirection: 'row', gap: 6, marginTop: 12 },
  stepCol: { flex: 1, gap: 4 },
  stepBar: { height: 4, borderRadius: 2, backgroundColor: '#E2DDD1' },
  stepBarActive: { backgroundColor: '#115738' },
  stepLabel: { fontSize: 10, color: '#94A3B8' },
  stepLabelActive: { color: '#115738', fontWeight: '600' },
  descText: { marginTop: 10, fontSize: 13.5, lineHeight: 20, color: '#1E293B' },
  releaseBox: {
    marginTop: 8,
    backgroundColor: '#FFFFFF',
    borderColor: '#C6DFD0',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  releaseText: { fontSize: 12, color: '#115738', fontWeight: '500' },
  threadBox: {
    marginTop: 12,
    borderTopWidth: 1,
    borderTopColor: '#E5E0D5',
    paddingTop: 10,
    gap: 8,
  },
  threadHeading: { fontSize: 11, fontWeight: '600', color: '#64748B' },
  turnBubble: { borderRadius: 12, paddingHorizontal: 10, paddingVertical: 8 },
  systemBubble: { backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E2E8F0' },
  userBubble: { backgroundColor: '#115738', marginLeft: 24 },
  turnRole: { fontSize: 10, marginBottom: 2 },
  systemRole: { color: '#94A3B8' },
  userRole: { color: '#C6F0D8' },
  systemText: { fontSize: 12.5, lineHeight: 18, color: '#334155' },
  userText: { fontSize: 12.5, lineHeight: 18, color: '#FFFFFF' },
  quickRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  quickChip: {
    backgroundColor: '#FFFFFF',
    borderColor: '#115738',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  quickChipText: { fontSize: 12, color: '#115738', fontWeight: '500' },
  errText: { marginTop: 8, fontSize: 12, color: '#DC2626' },
  replyArea: {
    marginTop: 12,
    borderTopWidth: 1,
    borderTopColor: '#E5E0D5',
    paddingTop: 10,
    gap: 8,
  },
  inputRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  input: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderColor: '#DDD7CB',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
    color: '#0F172A',
  },
  replyBtn: {
    backgroundColor: '#115738',
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  replyBtnText: { fontSize: 12.5, fontWeight: '600', color: '#FFFFFF' },
  disabledBtn: { opacity: 0.45 },
  actionRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  confirmPlanBtn: {
    backgroundColor: '#D79358',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  confirmPlanText: { fontSize: 12, fontWeight: '600', color: '#FFFFFF' },
  reopenBtn: {
    backgroundColor: '#FFFFFF',
    borderColor: '#CBD5E1',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  reopenText: { fontSize: 12, fontWeight: '500', color: '#475569' },
})
