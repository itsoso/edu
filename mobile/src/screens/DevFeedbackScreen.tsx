import React, { useCallback, useEffect, useState } from 'react'
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { api, type DevFeedbackDraftCardData, type DevFeedbackItem } from '../lib/api'
import { useAuth } from '../lib/auth'
import DevFeedbackDraftCard from '../components/agent/DevFeedbackDraftCard'
import DevFeedbackCoCreationPanel from '../components/agent/DevFeedbackCoCreationPanel'
import { setFeedbackAttentionCount } from '../lib/feedbackAttentionBus'

export default function DevFeedbackScreen() {
  const { user } = useAuth()
  const [tab, setTab] = useState<'new' | 'mine'>('mine')
  const [items, setItems] = useState<DevFeedbackItem[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [loadErr, setLoadErr] = useState('')
  const [allowAdmin, setAllowAdmin] = useState(false)
  const [draftNonce, setDraftNonce] = useState(() => Date.now())

  const loadMine = useCallback(async () => {
    setRefreshing(true)
    setLoadErr('')
    try {
      const [mineRes, bootRes] = await Promise.all([
        api.listMyDevFeedback(25),
        api.agentBootstrap().catch(() => null),
      ])
      const list = mineRes.items || []
      setItems(list)
      setFeedbackAttentionCount(list.filter((x) => x.stage === 'discussing').length)
      if (bootRes) {
        setAllowAdmin(Boolean(bootRes.capabilities?.allow_antigravity_remote))
      }
    } catch (e) {
      setLoadErr(e instanceof Error ? e.message : '加载反馈记录失败，请稍后重试')
    } finally {
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void loadMine()
  }, [loadMine])

  const allowRichContext = user?.role === 'student'
  const draft: DevFeedbackDraftCardData = {
    card_type: 'dev_feedback_draft',
    draft_id: `dfb_screen_${draftNonce}`,
    category: 'bug',
    surface: 'mobile',
    route: '/more',
    description: '',
    repro_steps: '',
    expected_behavior: '',
    actual_behavior: '',
    target_mode: 'issue',
    allow_antigravity_remote: allowAdmin,
    allow_screenshot: allowRichContext,
    allow_diagnostics: allowRichContext,
    status: 'draft',
  }

  return (
    <SafeAreaView style={styles.safe} edges={['left', 'right', 'bottom']}>
      <View style={styles.tabs}>
        <Pressable
          onPress={() => setTab('mine')}
          style={[styles.tabBtn, tab === 'mine' && styles.tabBtnActive]}
        >
          <Text style={[styles.tabText, tab === 'mine' && styles.tabTextActive]}>
            我的反馈 ({items.length})
          </Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setDraftNonce(Date.now())
            setTab('new')
          }}
          style={[styles.tabBtn, tab === 'new' && styles.tabBtnActive]}
        >
          <Text style={[styles.tabText, tab === 'new' && styles.tabTextActive]}>+ 提交新反馈</Text>
        </Pressable>
      </View>

      <ScrollView
        contentContainerStyle={styles.scroll}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void loadMine()} />
        }
      >
        {tab === 'new' ? (
          <DevFeedbackDraftCard
            key={draft.draft_id}
            draft={draft}
            sourceEntry="settings"
            onSubmitted={(created) => {
              setItems((prev) => [created, ...prev.filter((x) => x.id !== created.id)])
            }}
          />
        ) : loadErr ? (
          <View style={styles.errBox}>
            <Text style={styles.errText}>加载失败：{loadErr}</Text>
            <Pressable onPress={() => void loadMine()} style={styles.retryBtn}>
              <Text style={styles.retryBtnText}>重试</Text>
            </Pressable>
          </View>
        ) : items.length === 0 ? (
          <View style={styles.emptyBox}>
            <Text style={styles.emptyText}>
              暂无产品反馈记录。你也可以在「✨ 问趋势」对话中直接描述界面 Bug 或新功能点子。
            </Text>
          </View>
        ) : (
          <View style={{ gap: 12 }}>
            {items.map((item) => (
              <DevFeedbackCoCreationPanel
                key={item.id}
                item={item}
                onUpdated={(updated) =>
                  setItems((prev) => {
                    const next = prev.map((x) => (x.id === updated.id ? updated : x))
                    setFeedbackAttentionCount(next.filter((x) => x.stage === 'discussing').length)
                    return next
                  })
                }
              />
            ))}
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#F7F6F2' },
  tabs: {
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E5E0D5',
    paddingHorizontal: 14,
    paddingTop: 6,
    gap: 12,
  },
  tabBtn: {
    paddingVertical: 10,
    paddingHorizontal: 6,
    borderBottomWidth: 2,
    borderBottomColor: 'transparent',
  },
  tabBtnActive: { borderBottomColor: '#115738' },
  tabText: { fontSize: 13.5, fontWeight: '500', color: '#64748B' },
  tabTextActive: { color: '#115738', fontWeight: '700' },
  scroll: { padding: 14, paddingBottom: 32 },
  emptyBox: {
    backgroundColor: '#FFFFFF',
    borderColor: '#E5E0D5',
    borderWidth: 1,
    borderRadius: 16,
    padding: 20,
  },
  emptyText: { fontSize: 13, lineHeight: 20, color: '#64748B', textAlign: 'center' },
  errBox: {
    backgroundColor: '#FEF2F2',
    borderColor: '#FECACA',
    borderWidth: 1,
    borderRadius: 16,
    padding: 18,
    alignItems: 'center',
    gap: 10,
  },
  errText: { fontSize: 13, color: '#B91C1C', textAlign: 'center' },
  retryBtn: {
    backgroundColor: '#115738',
    borderRadius: 10,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  retryBtnText: { fontSize: 12.5, fontWeight: '700', color: '#FFFFFF' },
})
