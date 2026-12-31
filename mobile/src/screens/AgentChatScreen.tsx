import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useNavigation, useRoute } from '@react-navigation/native'
import {
  api,
  type AgentBootstrap,
  type AgentCard,
  type AgentConversation,
  type AgentMessage,
  type DevFeedbackItem,
} from '../lib/api'
import MathText from '../components/MathText'
import DevFeedbackDraftCard from '../components/agent/DevFeedbackDraftCard'
import DevFeedbackCoCreationPanel from '../components/agent/DevFeedbackCoCreationPanel'
import StudyActionCard from '../components/agent/StudyActionCard'
import WriteIntentCard from '../components/agent/WriteIntentCard'
import { sanitizeMobileRoute } from '../lib/devFeedbackContext'

type LocalMsg = {
  key: string
  role: 'user' | 'assistant'
  content: string
  cards: AgentCard[]
  streaming?: boolean
}

function makeTurnId(): string {
  return `mt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

export default function AgentChatScreen() {
  const navigation = useNavigation<any>()
  const route = useRoute<any>()
  const sourceRoute = sanitizeMobileRoute(route?.params?.sourceRoute) || '/agent'

  const [bootstrap, setBootstrap] = useState<AgentBootstrap | null>(null)
  const [conversations, setConversations] = useState<AgentConversation[]>([])
  const [activeConvId, setActiveConvId] = useState<number | null>(null)
  const [messages, setMessages] = useState<LocalMsg[]>([])
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [stageLabel, setStageLabel] = useState('')
  const [err, setErr] = useState('')
  const [historyVisible, setHistoryVisible] = useState(false)
  const abortBox = useRef<{ abort?: () => void }>({})
  const scrollRef = useRef<ScrollView>(null)

  const loadInitial = useCallback(async () => {
    try {
      const [boot, convs] = await Promise.all([
        api.agentBootstrap(),
        api.listAgentConversations(25),
      ])
      setBootstrap(boot)
      setConversations(convs.items || [])
    } catch (e) {
      setErr(e instanceof Error ? e.message : '加载小趋势助手失败')
    }
  }, [])

  useEffect(() => {
    void loadInitial()
    return () => {
      abortBox.current.abort?.()
    }
  }, [loadInitial])

  useEffect(() => {
    const prefill = route?.params?.initialPrompt
    if (typeof prefill === 'string' && prefill.trim()) {
      setInput(prefill.trim())
    }
  }, [route?.params?.initialPrompt])

  async function selectConversation(cid: number) {
    abortBox.current.abort?.()
    setSending(false)
    setStageLabel('')
    setErr('')
    setActiveConvId(cid)
    setHistoryVisible(false)
    try {
      const res = await api.listAgentMessages(cid)
      setMessages(
        (res.messages || []).map((m: AgentMessage) => ({
          key: `db_${m.id}`,
          role: m.role,
          content: m.content || '',
          cards: m.cards || [],
        }))
      )
    } catch (e) {
      setErr(e instanceof Error ? e.message : '加载历史对话失败')
    }
  }

  function startNewConversation() {
    abortBox.current.abort?.()
    setSending(false)
    setStageLabel('')
    setErr('')
    setActiveConvId(null)
    setMessages([])
    setHistoryVisible(false)
  }

  async function handleDeleteConversation(cid: number) {
    try {
      await api.deleteAgentConversation(cid)
      setConversations((prev) => prev.filter((c) => c.id !== cid))
      if (activeConvId === cid) startNewConversation()
    } catch {
      /* ignore */
    }
  }

  async function handleSend(textOverride?: string) {
    const text = (textOverride ?? input).trim()
    if (!text || sending) return
    setInput('')
    setErr('')
    setSending(true)
    setStageLabel('小趋势正在思考…')

    const turnId = makeTurnId()
    const uKey = `u_${turnId}`
    const aKey = `a_${turnId}`

    setMessages((prev) => [
      ...prev,
      { key: uKey, role: 'user', content: text, cards: [] },
      { key: aKey, role: 'assistant', content: '', cards: [], streaming: true },
    ])
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 80)

    try {
      await api.streamAgentChat(
        {
          conversation_id: activeConvId ?? undefined,
          client_turn_id: turnId,
          message: text,
          surface: 'mobile',
          current_route: sourceRoute,
        },
        (ev) => {
          if (ev.event === 'meta' && ev.data?.conversation_id) {
            setActiveConvId(Number(ev.data.conversation_id))
          } else if (ev.event === 'stage' && ev.data?.label) {
            setStageLabel(String(ev.data.label))
          } else if (ev.event === 'delta' && ev.data?.text) {
            setStageLabel('')
            const chunk = String(ev.data.text)
            setMessages((prev) =>
              prev.map((m) => (m.key === aKey ? { ...m, content: m.content + chunk } : m))
            )
          } else if (ev.event === 'card' && ev.data?.card) {
            const card = ev.data.card as AgentCard
            setMessages((prev) =>
              prev.map((m) => (m.key === aKey ? { ...m, cards: [...m.cards, card] } : m))
            )
          } else if (ev.event === 'done') {
            setStageLabel('')
            const finalText = typeof ev.data?.content === 'string' ? ev.data.content : undefined
            const finalCards = Array.isArray(ev.data?.cards) ? (ev.data.cards as AgentCard[]) : undefined
            setMessages((prev) =>
              prev.map((m) =>
                m.key === aKey
                  ? {
                      ...m,
                      content: finalText !== undefined ? finalText : m.content,
                      cards: finalCards !== undefined ? finalCards : m.cards,
                      streaming: false,
                    }
                  : m
              )
            )
          } else if (ev.event === 'error') {
            setErr(String(ev.data?.message || ev.data?.error || '对话失败'))
            setMessages((prev) =>
              prev.map((m) => (m.key === aKey ? { ...m, streaming: false } : m))
            )
          }
          scrollRef.current?.scrollToEnd({ animated: false })
        },
        { abortRef: abortBox.current }
      )
      const convs = await api.listAgentConversations(25).catch(() => null)
      if (convs) setConversations(convs.items || [])
    } catch (e) {
      setErr(e instanceof Error ? e.message : '发送失败，请重试')
      setMessages((prev) =>
        prev.map((m) => (m.key === aKey ? { ...m, streaming: false } : m))
      )
    } finally {
      setSending(false)
      setStageLabel('')
    }
  }

  function renderCard(card: AgentCard, idx: number, msgKey: string) {
    if (card.card_type === 'dev_feedback_draft') {
      return (
        <DevFeedbackDraftCard
          key={`${msgKey}_dfb_${idx}`}
          draft={card}
          sourceEntry="agent_chat"
        />
      )
    }
    if (card.card_type === 'study_action') {
      return <StudyActionCard key={`${msgKey}_sa_${idx}`} card={card} />
    }
    if (card.card_type === 'write_intent') {
      return <WriteIntentCard key={`${msgKey}_wi_${idx}`} card={card} />
    }
    if (card.card_type === 'dev_feedback_status_list' && Array.isArray(card.items)) {
      return (
        <View key={`${msgKey}_fbl_${idx}`} style={{ gap: 10 }}>
          {card.items.map((item: DevFeedbackItem) => (
            <DevFeedbackCoCreationPanel key={item.id} item={item} />
          ))}
        </View>
      )
    }
    return null
  }

  const focus = bootstrap?.focus_summary

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'left', 'right']}>
      {/* 顶部 ChatHeader */}
      <View style={styles.header}>
        <Pressable onPress={() => setHistoryVisible(true)} style={styles.headerBtn}>
          <Text style={styles.headerBtnText}>☰ 历史</Text>
        </Pressable>
        <View style={styles.headerCenter}>
          <Text style={styles.headerTitle}>✨ 小趋势</Text>
          <Text style={styles.headerSub}>学习助手 · 产品共创</Text>
        </View>
        <View style={styles.headerRight}>
          <Pressable
            onPress={() => navigation.navigate('DevFeedback')}
            style={styles.feedbackIconBtn}
          >
            <Text style={styles.feedbackIconText}>✎</Text>
          </Pressable>
          <Pressable onPress={startNewConversation} style={styles.headerBtn}>
            <Text style={styles.headerBtnText}>+ 新对话</Text>
          </Pressable>
        </View>
      </View>

      <KeyboardAvoidingView
        style={styles.flex1}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 4 : 0}
      >
        <ScrollView
          ref={scrollRef}
          style={styles.flex1}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          {messages.length === 0 ? (
            <View style={styles.emptyWrap}>
              <View style={styles.heroCard}>
                <Text style={styles.heroEyebrow}>✨ 问小趋势</Text>
                <Text style={styles.heroGreeting}>
                  {bootstrap?.greeting || '查成绩走势、挑错题重练、问学习方法，或随手反馈界面 Bug 与功能想法。'}
                </Text>
                {focus && (
                  <View style={styles.metricsGrid}>
                    <View style={styles.metricItem}>
                      <Text style={styles.metricLabel}>未掌握错题</Text>
                      <Text style={[styles.metricValue, { color: '#115738' }]}>
                        {focus.unmastered_mistakes}
                      </Text>
                    </View>
                    <View style={styles.metricItem}>
                      <Text style={styles.metricLabel}>今日打卡</Text>
                      <Text style={styles.metricValue}>
                        {focus.today_tasks_done}/{focus.today_tasks_total}
                      </Text>
                    </View>
                    <View style={styles.metricItem}>
                      <Text style={styles.metricLabel}>待办任务</Text>
                      <Text style={[styles.metricValue, { color: '#D79358' }]}>
                        {focus.pending_assignments}
                      </Text>
                    </View>
                    <View style={styles.metricItem}>
                      <Text style={styles.metricLabel}>连打天数</Text>
                      <Text style={styles.metricValue}>{focus.streak_days}天</Text>
                    </View>
                  </View>
                )}
              </View>

              {bootstrap?.starter_chips && bootstrap.starter_chips.length > 0 && (
                <View style={styles.chipsWrap}>
                  {bootstrap.starter_chips.map((chip) => (
                    <Pressable
                      key={chip.label}
                      onPress={() => void handleSend(chip.prompt)}
                      style={({ pressed }) => [styles.starterChip, pressed && { opacity: 0.78 }]}
                    >
                      <Text style={styles.starterTitle}>{chip.label}</Text>
                      <Text style={styles.starterPrompt} numberOfLines={2}>
                        {chip.prompt}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              )}
            </View>
          ) : (
            <View style={styles.msgList}>
              {messages.map((m) => (
                <View
                  key={m.key}
                  style={[styles.msgGroup, m.role === 'user' ? styles.alignEnd : styles.alignStart]}
                >
                  {!!m.content && (
                    <View
                      style={[
                        styles.bubble,
                        m.role === 'user' ? styles.userBubble : styles.asstBubble,
                      ]}
                    >
                      {m.role === 'user' ? (
                        <Text style={styles.userText}>{m.content}</Text>
                      ) : (
                        <MathText
                          text={m.content}
                          markdown
                          style={styles.asstText}
                        />
                      )}
                    </View>
                  )}
                  {m.cards.length > 0 && (
                    <View style={styles.cardsWrap}>
                      {m.cards.map((c, idx) => renderCard(c, idx, m.key))}
                    </View>
                  )}
                </View>
              ))}

              {!!stageLabel && (
                <View style={styles.stagePill}>
                  <ActivityIndicator size="small" color="#D79358" />
                  <Text style={styles.stageText}>{stageLabel}</Text>
                </View>
              )}
            </View>
          )}

          {!!err && (
            <View style={styles.errBanner}>
              <Text style={styles.errBannerText}>{err}</Text>
            </View>
          )}
        </ScrollView>

        {/* 底部输入栏 */}
        <View style={styles.composerBar}>
          <Pressable
            disabled={sending}
            onPress={() => void handleSend('我想反馈一个界面 Bug 或功能改进想法')}
            style={styles.quickFbBtn}
          >
            <Text style={styles.quickFbText}>✎</Text>
          </Pressable>
          <TextInput
            value={input}
            onChangeText={setInput}
            placeholder="问成绩错题、查学习方法，或反馈界面问题…"
            placeholderTextColor="#94A3B8"
            multiline
            maxLength={2000}
            style={styles.input}
          />
          {sending ? (
            <Pressable onPress={() => abortBox.current.abort?.()} style={styles.stopBtn}>
              <Text style={styles.stopBtnText}>停止</Text>
            </Pressable>
          ) : (
            <Pressable
              disabled={!input.trim()}
              onPress={() => void handleSend()}
              style={[styles.sendBtn, !input.trim() && styles.sendBtnDisabled]}
            >
              <Text style={styles.sendBtnText}>发送</Text>
            </Pressable>
          )}
        </View>
      </KeyboardAvoidingView>

      {/* 历史对话抽屉弹窗 */}
      <Modal
        visible={historyVisible}
        animationType="slide"
        transparent
        onRequestClose={() => setHistoryVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalSheet}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>历史对话</Text>
              <Pressable onPress={() => setHistoryVisible(false)}>
                <Text style={styles.modalClose}>关闭</Text>
              </Pressable>
            </View>
            <ScrollView style={{ maxHeight: 380 }}>
              {conversations.length === 0 ? (
                <Text style={styles.modalEmpty}>暂无历史对话</Text>
              ) : (
                conversations.map((c) => (
                  <View key={c.id} style={styles.convRow}>
                    <Pressable
                      onPress={() => void selectConversation(c.id)}
                      style={styles.convMain}
                    >
                      <Text
                        style={[
                          styles.convTitle,
                          activeConvId === c.id && { color: '#115738', fontWeight: '700' },
                        ]}
                        numberOfLines={1}
                      >
                        {c.title}
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={() => void handleDeleteConversation(c.id)}
                      style={styles.convDel}
                    >
                      <Text style={styles.convDelText}>删除</Text>
                    </Pressable>
                  </View>
                ))
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#F7F6F2' },
  flex1: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E5E0D5',
  },
  headerBtn: {
    backgroundColor: '#F7F6F2',
    borderColor: '#DDD7CB',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  headerBtnText: { fontSize: 12, fontWeight: '600', color: '#334155' },
  headerCenter: { alignItems: 'center' },
  headerTitle: { fontSize: 16, fontWeight: '700', color: '#115738' },
  headerSub: { fontSize: 10.5, color: '#64748B', marginTop: 1 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  feedbackIconBtn: {
    backgroundColor: '#FFFBF5',
    borderColor: '#E5C5A3',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  feedbackIconText: { fontSize: 12.5, color: '#9A5D24', fontWeight: '700' },
  scrollContent: { padding: 14, paddingBottom: 24 },
  emptyWrap: { gap: 14 },
  heroCard: {
    backgroundColor: '#FFFFFF',
    borderColor: '#DFD8CA',
    borderWidth: 1,
    borderRadius: 20,
    padding: 16,
  },
  heroEyebrow: {
    fontSize: 12,
    fontWeight: '700',
    color: '#115738',
    marginBottom: 6,
  },
  heroGreeting: { fontSize: 15, lineHeight: 22, color: '#0F172A', fontWeight: '500' },
  metricsGrid: { flexDirection: 'row', gap: 8, marginTop: 14 },
  metricItem: {
    flex: 1,
    backgroundColor: '#F7F6F2',
    borderRadius: 12,
    paddingVertical: 9,
    paddingHorizontal: 6,
    alignItems: 'center',
  },
  metricLabel: { fontSize: 10.5, color: '#64748B' },
  metricValue: { fontSize: 15, fontWeight: '700', color: '#0F172A', marginTop: 2 },
  chipsWrap: { gap: 10 },
  starterChip: {
    backgroundColor: '#FFFFFF',
    borderColor: '#DFD8CA',
    borderWidth: 1,
    borderRadius: 14,
    padding: 13,
  },
  starterTitle: { fontSize: 13.5, fontWeight: '700', color: '#115738' },
  starterPrompt: { fontSize: 12, color: '#64748B', marginTop: 3, lineHeight: 17 },
  msgList: { gap: 14 },
  msgGroup: { gap: 8 },
  alignEnd: { alignItems: 'flex-end' },
  alignStart: { alignItems: 'flex-start' },
  bubble: { maxWidth: '90%', borderRadius: 16, paddingHorizontal: 13, paddingVertical: 10 },
  userBubble: { backgroundColor: '#115738' },
  asstBubble: {
    backgroundColor: '#FFFFFF',
    borderColor: '#E5E0D5',
    borderWidth: 1,
    width: '92%',
  },
  userText: { fontSize: 14, lineHeight: 20, color: '#FFFFFF' },
  asstText: { fontSize: 14, lineHeight: 21, color: '#1E293B' },
  cardsWrap: { width: '100%', gap: 10 },
  stagePill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 8,
    backgroundColor: '#FFFFFF',
    borderColor: '#DFD8CA',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  stageText: { fontSize: 12, color: '#115738', fontWeight: '500' },
  errBanner: {
    marginTop: 12,
    backgroundColor: '#FEF2F2',
    borderColor: '#FECACA',
    borderWidth: 1,
    borderRadius: 12,
    padding: 10,
  },
  errBannerText: { fontSize: 12.5, color: '#B91C1C' },
  composerBar: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: '#FFFFFF',
    borderTopWidth: 1,
    borderTopColor: '#E5E0D5',
  },
  quickFbBtn: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: '#FFFBF5',
    borderColor: '#E5C5A3',
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickFbText: { fontSize: 15, color: '#9A5D24' },
  input: {
    flex: 1,
    maxHeight: 100,
    minHeight: 38,
    backgroundColor: '#F7F6F2',
    borderColor: '#DDD7CB',
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 14,
    color: '#0F172A',
  },
  sendBtn: {
    backgroundColor: '#115738',
    borderRadius: 12,
    paddingHorizontal: 14,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendBtnDisabled: { opacity: 0.4 },
  sendBtnText: { fontSize: 13.5, fontWeight: '700', color: '#FFFFFF' },
  stopBtn: {
    backgroundColor: '#FEE2E2',
    borderColor: '#FCA5A5',
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stopBtnText: { fontSize: 13, fontWeight: '600', color: '#B91C1C' },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15,23,42,0.35)',
    justifyContent: 'flex-end',
  },
  modalSheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 18,
    paddingBottom: 32,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  modalTitle: { fontSize: 16, fontWeight: '700', color: '#0F172A' },
  modalClose: { fontSize: 14, color: '#115738', fontWeight: '600' },
  modalEmpty: { textAlign: 'center', color: '#94A3B8', paddingVertical: 24, fontSize: 13 },
  convRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
    paddingVertical: 11,
  },
  convMain: { flex: 1, paddingRight: 10 },
  convTitle: { fontSize: 14, color: '#334155' },
  convDel: { paddingHorizontal: 8, paddingVertical: 4 },
  convDelText: { fontSize: 12, color: '#DC2626' },
})
