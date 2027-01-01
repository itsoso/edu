import React, { useEffect, useMemo, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { api, type WriteIntentCardData } from '../../lib/api'

const ACTION_LABELS: Record<string, string> = {
  checkin_task: '任务打卡确认',
  mark_mistake_mastered: '标记错题掌握',
  create_assignment: '新增我的待办',
  set_weekly_goal: '设定本周目标',
  skip_or_replace_task: '调整本周任务',
  add_mistake: '收入错题本确认',
}

function isExpiredIso(expiresAt?: string): boolean {
  if (!expiresAt) return false
  const ms = Date.parse(expiresAt)
  return Number.isFinite(ms) && ms < Date.now()
}

export default function WriteIntentCard({ card }: { card: WriteIntentCardData }) {
  const initialStatus =
    (card.status || 'pending') === 'pending' && isExpiredIso(card.expires_at)
      ? 'expired'
      : card.status || 'pending'

  const [status, setStatus] = useState(initialStatus)
  const [receiptMsg, setReceiptMsg] = useState<string>(card.receipt?.message || '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    const next =
      (card.status || 'pending') === 'pending' && isExpiredIso(card.expires_at)
        ? 'expired'
        : card.status || 'pending'
    setStatus(next)
    setReceiptMsg(card.receipt?.message || '')
  }, [card.intent_id, card.status, card.expires_at, card.receipt?.message])

  const detailChips = useMemo(() => {
    const p = card.payload || {}
    const chips: string[] = []
    if (typeof p.subject === 'string' && p.subject) chips.push(p.subject)
    if (typeof p.knowledge_point === 'string' && p.knowledge_point) chips.push(p.knowledge_point)
    if (typeof p.reason === 'string' && p.reason) chips.push(`错因：${p.reason}`)
    if (typeof p.checkin_date === 'string' && p.checkin_date) chips.push(p.checkin_date)
    if (typeof p.due_date === 'string' && p.due_date) chips.push(`截止 ${p.due_date}`)
    return chips.slice(0, 4)
  }, [card.payload])

  async function handleConfirm() {
    if (isExpiredIso(card.expires_at)) {
      setStatus('expired')
      setErr('')
      return
    }
    setBusy(true)
    setErr('')
    try {
      const res = await api.confirmWriteIntent(card.intent_id)
      setStatus(res.status)
      setReceiptMsg(res.receipt?.message || '已执行并保存')
    } catch (e) {
      const msg = e instanceof Error ? e.message : '确认失败，请稍后重试'
      if (/expired|410/i.test(msg)) {
        setStatus('expired')
        setErr('')
      } else {
        setErr(msg)
      }
    } finally {
      setBusy(false)
    }
  }

  async function handleCancel() {
    setBusy(true)
    setErr('')
    try {
      await api.cancelWriteIntent(card.intent_id)
      setStatus('cancelled')
    } catch (e) {
      setErr(e instanceof Error ? e.message : '取消失败')
    } finally {
      setBusy(false)
    }
  }

  const statusText =
    status === 'confirmed'
      ? '已确认执行'
      : status === 'cancelled'
        ? '已取消'
        : status === 'expired'
          ? '已过期'
          : '待你确认'

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <Text style={styles.title}>✓ {ACTION_LABELS[card.action_type] || '学习操作确认'}</Text>
        <Text
          style={[
            styles.badge,
            status === 'confirmed'
              ? styles.badgeDone
              : status === 'pending'
                ? styles.badgePending
                : styles.badgeMuted,
          ]}
        >
          {statusText}
        </Text>
      </View>

      <Text style={styles.summary}>{card.summary}</Text>

      {detailChips.length > 0 && (
        <View style={styles.chipsRow}>
          {detailChips.map((chip) => (
            <Text key={chip} style={styles.detailChip}>
              {chip}
            </Text>
          ))}
        </View>
      )}

      {status === 'confirmed' && !!receiptMsg && (
        <View style={styles.receiptBox}>
          <Text style={styles.receiptText}>回执：{receiptMsg}</Text>
        </View>
      )}

      {status === 'expired' && (
        <Text style={styles.expiredHint}>该确认卡已超过 10 分钟有效期，如需执行请重新告诉我即可。</Text>
      )}

      {!!err && <Text style={styles.errText}>{err}</Text>}

      {status === 'pending' && (
        <View style={styles.btnRow}>
          <Pressable disabled={busy} onPress={() => void handleCancel()} style={styles.cancelBtn}>
            <Text style={styles.cancelText}>取消</Text>
          </Pressable>
          <Pressable
            disabled={busy}
            onPress={() => void handleConfirm()}
            style={[styles.confirmBtn, busy && { opacity: 0.5 }]}
          >
            <Text style={styles.confirmText}>{busy ? '执行中…' : '确认执行'}</Text>
          </Pressable>
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#FFFBF5',
    borderColor: '#E5C5A3',
    borderWidth: 1,
    borderRadius: 14,
    padding: 13,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  title: { fontSize: 13.5, fontWeight: '700', color: '#0F172A' },
  badge: {
    fontSize: 11,
    fontWeight: '600',
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
    overflow: 'hidden',
  },
  badgePending: { backgroundColor: '#FEF3C7', color: '#92400E' },
  badgeDone: { backgroundColor: '#E8F3EC', color: '#115738' },
  badgeMuted: { backgroundColor: '#F1F5F9', color: '#64748B' },
  summary: { marginTop: 8, fontSize: 13, lineHeight: 19, color: '#334155' },
  chipsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 7 },
  detailChip: {
    fontSize: 11,
    color: '#475569',
    backgroundColor: '#FFFFFF',
    borderColor: '#E5D3BF',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
    overflow: 'hidden',
  },
  receiptBox: {
    marginTop: 8,
    backgroundColor: '#FFFFFF',
    borderColor: '#C6DFD0',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  receiptText: { fontSize: 12, color: '#115738', fontWeight: '600' },
  expiredHint: { marginTop: 6, fontSize: 11.5, color: '#64748B' },
  errText: { marginTop: 6, fontSize: 12, color: '#DC2626' },
  btnRow: {
    marginTop: 10,
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  cancelBtn: {
    backgroundColor: '#FFFFFF',
    borderColor: '#CBD5E1',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  cancelText: { fontSize: 12.5, color: '#475569', fontWeight: '500' },
  confirmBtn: {
    backgroundColor: '#115738',
    borderRadius: 10,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  confirmText: { fontSize: 12.5, color: '#FFFFFF', fontWeight: '700' },
})
