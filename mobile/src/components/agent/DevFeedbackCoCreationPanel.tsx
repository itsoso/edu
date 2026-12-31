import React, { useState } from 'react'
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
  const [replyText, setReplyText] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const curRank = stepRank(item.stage)
  const quickOptions = item.pending_interaction?.quick_options || []

  async function sendAction(action: 'reply' | 'confirm_plan' | 'reopen', textOverride?: string) {
    const text = (textOverride ?? replyText).trim()
    if (action === 'reply' && !text) return
    setBusy(true)
    setErr('')
    try {
      const updated = await api.replyDevFeedback(item.id, { action, text })
      setReplyText('')
      onUpdated?.(updated)
    } catch (e) {
      setErr(e instanceof Error ? e.message : '发送失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.badgeRow}>
          <View style={styles.stagePill}>
            <View style={styles.stageDot} />
            <Text style={styles.stageText}>{item.stage_label || item.stage}</Text>
          </View>
          <Text style={styles.idText}>
            #{item.id}
            {item.hub_request_id ? ` · ${item.hub_request_id}` : ''}
          </Text>
        </View>
        {!!item.route && <Text style={styles.routeTag}>{item.route}</Text>}
      </View>

      {item.stage !== 'archived' && (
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

      <Text style={styles.descText}>{item.description}</Text>

      {!!item.release_ref && (
        <View style={styles.releaseBox}>
          <Text style={styles.releaseText}>发布版本 / 变更：{item.release_ref}</Text>
        </View>
      )}

      {item.cocreation_thread && item.cocreation_thread.length > 0 && (
        <View style={styles.threadBox}>
          <Text style={styles.threadHeading}>共创进度与讨论</Text>
          {item.cocreation_thread.map((turn, idx) => (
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
          {item.stage === 'discussing' && (
            <Pressable
              disabled={busy}
              onPress={() => void sendAction('confirm_plan')}
              style={styles.confirmPlanBtn}
            >
              <Text style={styles.confirmPlanText}>✓ 确认方案并推进</Text>
            </Pressable>
          )}
          {(item.stage === 'shipped' || item.stage === 'archived') && (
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
