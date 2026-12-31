import React, { useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { useNavigation } from '@react-navigation/native'
import { api, type StudyActionCardData } from '../../lib/api'

const ROUTE_TO_SCREEN: Record<string, string> = {
  '/today': 'Home',
  '/': 'Home',
  '/mistakes': 'Mistakes',
  '/practice': 'Practice',
  '/essays': 'Essays',
  '/trends': 'Trends',
  '/plan': 'Plan',
  '/journal': 'Journal',
  '/reports': 'Reports',
  '/methods': 'Methods',
  '/desk': 'Desk',
  '/schedule': 'Schedule',
  '/assignments': 'Assignments',
  '/profile': 'Insights',
  '/settings': 'Settings',
  '/more': 'More',
}

const ACTION_META: Record<string, { icon: string; cta: string }> = {
  generate_practice: { icon: '🏋️', cta: '生成类题' },
  start_feynman: { icon: '🎓', cta: '费曼讲题' },
  open_desk: { icon: '🖋️', cta: '进下一笔' },
  export_weekend_sheet: { icon: '📄', cta: '去错题卷' },
  navigate: { icon: '→', cta: '立即前往' },
}

export default function StudyActionCard({ card }: { card: StudyActionCardData }) {
  const navigation = useNavigation<any>()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const meta = ACTION_META[card.action] || ACTION_META.navigate

  async function handlePress() {
    setErr('')
    if (card.action === 'generate_practice' && card.mistake_id) {
      setBusy(true)
      try {
        await api.generatePractice(card.mistake_id, 3)
        navigation.navigate('Practice')
      } catch (e) {
        setErr(e instanceof Error ? e.message : '发起生成失败，请前往训练页重试')
      } finally {
        setBusy(false)
      }
      return
    }
    if (card.action === 'start_feynman') {
      navigation.navigate('FeynmanNew')
      return
    }
    if (card.action === 'open_desk') {
      navigation.navigate('Desk')
      return
    }
    if (card.action === 'export_weekend_sheet') {
      navigation.navigate('Mistakes')
      return
    }
    const base = (card.route || '').split('?')[0]
    const target = ROUTE_TO_SCREEN[base] || 'Home'
    navigation.navigate(target)
  }

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <View style={styles.body}>
          <Text style={styles.title}>
            {meta.icon} {card.title}
          </Text>
          {!!card.summary && <Text style={styles.summary}>{card.summary}</Text>}
          <View style={styles.tags}>
            {!!card.subject && (
              <Text style={styles.subjectTag}>{card.subject}</Text>
            )}
            {!!card.knowledge_point && (
              <Text style={styles.kpTag}>{card.knowledge_point}</Text>
            )}
          </View>
        </View>
        <Pressable
          disabled={busy}
          onPress={() => void handlePress()}
          style={[styles.btn, busy && { opacity: 0.5 }]}
        >
          <Text style={styles.btnText}>{busy ? '处理中…' : meta.cta}</Text>
        </Pressable>
      </View>
      {!!err && <Text style={styles.errText}>{err}</Text>}
    </View>
  )
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#FFFFFF',
    borderColor: '#DCE5DE',
    borderWidth: 1,
    borderRadius: 14,
    padding: 12,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  body: { flex: 1 },
  title: { fontSize: 13.5, fontWeight: '700', color: '#0F172A' },
  summary: { fontSize: 12, color: '#475569', marginTop: 3, lineHeight: 17 },
  tags: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 },
  subjectTag: {
    fontSize: 11,
    color: '#115738',
    backgroundColor: '#E8F3EC',
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
    overflow: 'hidden',
  },
  kpTag: {
    fontSize: 11,
    color: '#475569',
    backgroundColor: '#F1F5F9',
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
    overflow: 'hidden',
  },
  btn: {
    backgroundColor: '#115738',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  btnText: { fontSize: 12, fontWeight: '700', color: '#FFFFFF' },
  errText: { marginTop: 6, fontSize: 11.5, color: '#DC2626' },
})
