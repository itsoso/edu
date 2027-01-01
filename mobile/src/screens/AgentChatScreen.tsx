import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useFocusEffect, useNavigation, useRoute } from '@react-navigation/native'
import { launchCamera, launchImageLibrary } from 'react-native-image-picker'
import {
  api,
  type AgentBootstrap,
  type AgentCard,
  type AgentConversation,
  type AgentMessage,
  type DevFeedbackItem,
} from '../lib/api'
import MathText from '../components/MathText'
import AgentEmptyState from '../components/agent/AgentEmptyState'
import AgentHistoryModal from '../components/agent/AgentHistoryModal'
import DevFeedbackDraftCard from '../components/agent/DevFeedbackDraftCard'
import DevFeedbackCoCreationPanel from '../components/agent/DevFeedbackCoCreationPanel'
import StudyActionCard from '../components/agent/StudyActionCard'
import WriteIntentCard from '../components/agent/WriteIntentCard'
import { sanitizeMobileRoute } from '../lib/devFeedbackContext'
import { setFeedbackAttentionCount } from '../lib/feedbackAttentionBus'

type LocalMsg = {
  key: string
  role: 'user' | 'assistant'
  content: string
  imagePreviewUri?: string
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
  const [renamingId, setRenamingId] = useState<number | null>(null)
  const [renameText, setRenameText] = useState('')
  const [activeConvId, setActiveConvId] = useState<number | null>(null)
  const [messages, setMessages] = useState<LocalMsg[]>([])
  const [followups, setFollowups] = useState<string[]>([])
  const [input, setInput] = useState('')
  const [attachedPhoto, setAttachedPhoto] = useState<{ uri: string; dataUrl: string } | null>(null)
  const [sending, setSending] = useState(false)
  const [stageLabel, setStageLabel] = useState('')
  const [err, setErr] = useState('')
  const [lastAttempt, setLastAttempt] = useState<{
    turnId: string
    text: string
    photo?: { uri: string; dataUrl: string } | null
    uKey: string
    aKey: string
  } | null>(null)
  const [historyVisible, setHistoryVisible] = useState(false)
  const [attentionExpanded, setAttentionExpanded] = useState(false)
  const [attentionItems, setAttentionItems] = useState<DevFeedbackItem[]>([])
  const [discussingCount, setDiscussingCount] = useState(0)
  const abortBox = useRef<{ abort?: () => void }>({})
  const turnGenRef = useRef(0)
  const handledNonceRef = useRef<number | string | null>(null)
  const scrollRef = useRef<ScrollView>(null)

  const loadInitial = useCallback(async (silent = false) => {
    try {
      const [boot, convs] = await Promise.all([
        api.agentBootstrap(),
        api.listAgentConversations(25),
      ])
      setBootstrap(boot)
      const items = boot.feedback_attention?.items_needing_reply || []
      const count = boot.feedback_attention?.discussing_count ?? items.length
      setAttentionItems(items)
      setDiscussingCount(count)
      setFeedbackAttentionCount(count)
      setConversations(convs.items || [])
    } catch (e) {
      if (!silent) {
        setErr(e instanceof Error ? e.message : '加载小趋势助手失败')
      }
    }
  }, [])

  useEffect(() => {
    void loadInitial(false)
    return () => {
      abortBox.current.abort?.()
    }
  }, [loadInitial])

  useFocusEffect(
    useCallback(() => {
      void loadInitial(true)
    }, [loadInitial])
  )

  useEffect(() => {
    const prefill = route?.params?.initialPrompt
    const nonce = route?.params?.promptNonce ?? prefill
    if (typeof prefill !== 'string' || !prefill.trim()) return
    if (handledNonceRef.current === nonce) return
    handledNonceRef.current = nonce
    if (route?.params?.autoSend) {
      void handleSend(prefill.trim(), undefined, undefined, { forceNewConversation: true })
    } else {
      setInput(prefill.trim())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route?.params?.initialPrompt, route?.params?.promptNonce, route?.params?.autoSend])

  async function commitRename(cid: number) {
    const nextTitle = renameText.trim().slice(0, 40)
    if (!nextTitle) {
      setRenamingId(null)
      return
    }
    try {
      const updated = await api.renameAgentConversation(cid, nextTitle)
      setConversations((prev) => prev.map((c) => (c.id === cid ? { ...c, title: updated.title } : c)))
      setRenamingId(null)
    } catch (e) {
      setErr(e instanceof Error ? `重命名失败：${e.message}` : '重命名失败，请重试')
    }
  }

  const allowImageUpload =
    bootstrap?.capabilities?.allow_image_upload !== false && !bootstrap?.capabilities?.is_parent

  async function pickPhoto(fromCamera: boolean) {
    if (!allowImageUpload) return
    setErr('')
    try {
      const opts = {
        mediaType: 'photo' as const,
        includeBase64: true,
        maxWidth: 1400,
        maxHeight: 1400,
        quality: 0.8 as const,
      }
      const res = fromCamera ? await launchCamera(opts) : await launchImageLibrary(opts)
      if (res.didCancel || !res.assets?.length) return
      const asset = res.assets[0]
      if (!asset.base64 || !asset.uri) return
      if (asset.base64.length * 0.75 > 4 * 1024 * 1024) {
        setErr('图片过大（超过 4MB），请重新拍摄或选择较清晰的小图')
        return
      }
      const mime =
        asset.type && /^image\/(png|jpeg|jpg|webp)$/i.test(asset.type)
          ? asset.type.replace(/jpg$/i, 'jpeg')
          : 'image/jpeg'
      setAttachedPhoto({
        uri: asset.uri,
        dataUrl: `data:${mime};base64,${asset.base64}`,
      })
    } catch {
      setErr(fromCamera ? '无法打开相机，请检查相机权限' : '无法读取相册，请检查相册权限')
    }
  }

  function handlePressPhotoBtn() {
    Alert.alert('附带题目或页面截图', '仅用于当前轮识图分析，不落盘保存', [
      { text: '拍照拍题', onPress: () => void pickPhoto(true) },
      { text: '从相册选择', onPress: () => void pickPhoto(false) },
      { text: '取消', style: 'cancel' },
    ])
  }

  async function selectConversation(cid: number) {
    turnGenRef.current += 1
    const gen = turnGenRef.current
    abortBox.current.abort?.()
    setSending(false)
    setStageLabel('')
    setErr('')
    setLastAttempt(null)
    setFollowups([])
    setActiveConvId(cid)
    setHistoryVisible(false)
    try {
      const res = await api.listAgentMessages(cid)
      if (gen !== turnGenRef.current) return
      setMessages(
        (res.messages || []).map((m: AgentMessage) => ({
          key: `db_${m.id}`,
          role: m.role,
          content: m.content || '',
          cards: m.cards || [],
        }))
      )
    } catch (e) {
      if (gen !== turnGenRef.current) return
      setErr(e instanceof Error ? e.message : '加载历史对话失败')
    }
  }

  function startNewConversation() {
    turnGenRef.current += 1
    abortBox.current.abort?.()
    setSending(false)
    setStageLabel('')
    setErr('')
    setLastAttempt(null)
    setAttachedPhoto(null)
    setFollowups([])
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

  async function handleShareAssistantText(content: string) {
    try {
      await Share.share({ message: content })
    } catch {
      /* ignore user cancel */
    }
  }

  async function handleSend(
    textOverride?: string,
    photoOverride?: { uri: string; dataUrl: string } | null,
    replaceKeys?: [string, string],
    opts?: { retryTurnId?: string; forceNewConversation?: boolean }
  ) {
    const text = (textOverride ?? input).trim()
    const photo = photoOverride !== undefined ? photoOverride : attachedPhoto
    if (!text && !photo) return
    if (sending && !opts?.forceNewConversation) return
    if (opts?.forceNewConversation) {
      abortBox.current.abort?.()
    }
    turnGenRef.current += 1
    const gen = turnGenRef.current
    const turnId = opts?.retryTurnId || makeTurnId()
    const uKey = `u_${turnId}`
    const aKey = `a_${turnId}`
    const targetConvId = opts?.forceNewConversation ? null : activeConvId
    if (opts?.forceNewConversation) {
      setActiveConvId(null)
    }

    setInput('')
    setAttachedPhoto(null)
    setErr('')
    setFollowups([])
    setLastAttempt({ turnId, text, photo, uKey, aKey })
    setSending(true)
    setStageLabel(photo ? '正在看图分析…' : '小趋势正在思考…')

    setMessages((prev) => {
      const base = opts?.forceNewConversation
        ? []
        : replaceKeys
          ? prev.filter((m) => m.key !== replaceKeys[0] && m.key !== replaceKeys[1])
          : prev
      return [
        ...base,
        {
          key: uKey,
          role: 'user',
          content: text || '请帮我看看这道题',
          imagePreviewUri: photo?.uri,
          cards: [],
        },
        { key: aKey, role: 'assistant', content: '', cards: [], streaming: true },
      ]
    })
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 80)

    const turnAbort: { abort?: () => void } = {}
    abortBox.current = turnAbort

    try {
      await api.streamAgentChat(
        {
          conversation_id: targetConvId ?? undefined,
          client_turn_id: turnId,
          message: text,
          image_base64: photo?.dataUrl,
          surface: 'mobile',
          current_route: sourceRoute,
        },
        (ev) => {
          if (gen !== turnGenRef.current) return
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
            setLastAttempt(null)
            if (Array.isArray(ev.data?.followups)) {
              setFollowups(ev.data.followups.filter((x: unknown): x is string => typeof x === 'string'))
            }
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
        { abortRef: turnAbort }
      )
      if (gen !== turnGenRef.current) return
      const convs = await api.listAgentConversations(25).catch(() => null)
      if (convs && gen === turnGenRef.current) setConversations(convs.items || [])
    } catch (e) {
      if (gen !== turnGenRef.current) return
      setErr(e instanceof Error ? e.message : '发送失败，请重试')
      setMessages((prev) =>
        prev.map((m) => (m.key === aKey ? { ...m, streaming: false } : m))
      )
    } finally {
      if (gen === turnGenRef.current) {
        setSending(false)
        setStageLabel('')
      }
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

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'left', 'right']}>
      {/* 顶部 ChatHeader */}
      <View style={styles.header}>
        <Pressable onPress={() => setHistoryVisible(true)} style={styles.headerBtn}>
          <Text style={styles.headerBtnText}>☰ 历史</Text>
        </Pressable>
        <View style={styles.headerCenter}>
          <Text style={styles.headerTitle}>✨ 小趋势</Text>
          <Text style={styles.headerSub}>学习助手 · 拍题启发 · 产品共创</Text>
        </View>
        <View style={styles.headerRight}>
          <Pressable
            onPress={() => navigation.navigate('DevFeedback')}
            style={styles.feedbackIconBtn}
          >
            <Text style={styles.feedbackIconText}>✎</Text>
            {discussingCount > 0 && <View style={styles.attentionDot} />}
          </Pressable>
          <Pressable onPress={startNewConversation} style={styles.headerBtn}>
            <Text style={styles.headerBtnText}>+ 新对话</Text>
          </Pressable>
        </View>
      </View>

      {/* 共创方案待确认提醒横幅 */}
      {attentionItems.length > 0 && (
        <View style={styles.attentionBanner}>
          <View style={styles.attentionRow}>
            <Text style={styles.attentionText} numberOfLines={1}>
              💬 有 {Math.max(discussingCount, attentionItems.length)} 条改进方案待你确认推进
            </Text>
            <Pressable
              onPress={() => setAttentionExpanded((v) => !v)}
              style={styles.attentionToggleBtn}
            >
              <Text style={styles.attentionToggleText}>
                {attentionExpanded ? '收起' : '查看'}
              </Text>
            </Pressable>
          </View>
          {attentionExpanded && (
            <ScrollView style={{ maxHeight: 280, marginTop: 10 }}>
              <View style={{ gap: 10 }}>
                {attentionItems.map((it) => (
                  <DevFeedbackCoCreationPanel
                    key={it.id}
                    item={it}
                    onUpdated={(updated) => {
                      const wasDiscussing = it.stage === 'discussing'
                      const isStillDiscussing = updated.stage === 'discussing'
                      setAttentionItems((prev) =>
                        isStillDiscussing
                          ? prev.map((x) => (x.id === updated.id ? updated : x))
                          : prev.filter((x) => x.id !== updated.id)
                      )
                      if (wasDiscussing && !isStillDiscussing) {
                        setDiscussingCount((c) => {
                          const nextCount = Math.max(0, c - 1)
                          setFeedbackAttentionCount(nextCount)
                          return nextCount
                        })
                      }
                    }}
                  />
                ))}
              </View>
            </ScrollView>
          )}
        </View>
      )}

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
            <AgentEmptyState
              bootstrap={bootstrap}
              onNavigate={(routeName) => navigation.navigate(routeName)}
              onSelectPrompt={(prompt) => void handleSend(prompt)}
            />
          ) : (
            <View style={styles.msgList}>
              {messages.map((m) => (
                <View
                  key={m.key}
                  style={[styles.msgGroup, m.role === 'user' ? styles.alignEnd : styles.alignStart]}
                >
                  {!!m.imagePreviewUri && (
                    <Image source={{ uri: m.imagePreviewUri }} style={styles.msgImagePreview} />
                  )}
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
                        <>
                          <MathText text={m.content} markdown style={styles.asstText} />
                          {!m.streaming && (
                            <View style={styles.asstFooter}>
                              <Pressable
                                onPress={() => void handleShareAssistantText(m.content)}
                                hitSlop={8}
                                style={styles.copyActionBtn}
                              >
                                <Text style={styles.copyActionText}>分享 / 复制</Text>
                              </Pressable>
                            </View>
                          )}
                        </>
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

              {!sending && followups.length > 0 && (
                <View style={styles.followupRow}>
                  {followups.map((q) => (
                    <Pressable
                      key={q}
                      onPress={() => void handleSend(q)}
                      style={({ pressed }) => [styles.followupChip, pressed && { opacity: 0.78 }]}
                    >
                      <Text style={styles.followupChipText}>✨ {q}</Text>
                    </Pressable>
                  ))}
                </View>
              )}
            </View>
          )}

          {!!err && (
            <View style={styles.errBanner}>
              <Text style={styles.errBannerText}>{err}</Text>
              {lastAttempt && !sending && (
                <Pressable
                  onPress={() =>
                    void handleSend(
                      lastAttempt.text,
                      lastAttempt.photo,
                      [lastAttempt.uKey, lastAttempt.aKey],
                      { retryTurnId: lastAttempt.turnId }
                    )
                  }
                  style={styles.retryPill}
                >
                  <Text style={styles.retryPillText}>重试</Text>
                </Pressable>
              )}
            </View>
          )}
        </ScrollView>

        {/* 已选图片预览条 */}
        {attachedPhoto && (
          <View style={styles.attachedBar}>
            <View style={styles.attachedThumbWrap}>
              <Image source={{ uri: attachedPhoto.uri }} style={styles.attachedThumb} />
              <Pressable onPress={() => setAttachedPhoto(null)} style={styles.attachedRemove}>
                <Text style={styles.attachedRemoveText}>✕</Text>
              </Pressable>
            </View>
            <Text style={styles.attachedHint}>已附带题目/截图（仅用于当前轮分析，不落盘）</Text>
          </View>
        )}

        {/* 底部输入栏 */}
        <View style={styles.composerBar}>
          {allowImageUpload && (
            <Pressable
              disabled={sending}
              onPress={handlePressPhotoBtn}
              style={styles.quickPhotoBtn}
            >
              <Text style={styles.quickFbText}>📷</Text>
            </Pressable>
          )}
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
            placeholder={
              allowImageUpload
                ? '问成绩错题、拍一道题找思路，或反馈界面问题…'
                : '问成绩走势、查学习方法，或反馈界面问题…'
            }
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
              disabled={!input.trim() && !attachedPhoto}
              onPress={() => void handleSend()}
              style={[styles.sendBtn, !input.trim() && !attachedPhoto && styles.sendBtnDisabled]}
            >
              <Text style={styles.sendBtnText}>发送</Text>
            </Pressable>
          )}
        </View>
      </KeyboardAvoidingView>

      <AgentHistoryModal
        visible={historyVisible}
        conversations={conversations}
        activeConvId={activeConvId}
        renamingId={renamingId}
        renameText={renameText}
        onRenameTextChange={setRenameText}
        onStartRename={(c) => {
          setRenamingId(c.id)
          setRenameText(c.title)
        }}
        onCommitRename={(cid) => void commitRename(cid)}
        onSelect={(cid) => void selectConversation(cid)}
        onDelete={(cid) => void handleDeleteConversation(cid)}
        onClose={() => setHistoryVisible(false)}
      />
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
    position: 'relative',
    backgroundColor: '#FFFBF5',
    borderColor: '#E5C5A3',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  feedbackIconText: { fontSize: 12.5, color: '#9A5D24', fontWeight: '700' },
  attentionDot: {
    position: 'absolute',
    right: -3,
    top: -3,
    width: 9,
    height: 9,
    borderRadius: 5,
    backgroundColor: '#D79358',
    borderWidth: 1.5,
    borderColor: '#FFFFFF',
  },
  attentionBanner: {
    backgroundColor: '#FFFBF5',
    borderBottomWidth: 1,
    borderBottomColor: '#E8CBA8',
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  attentionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  attentionText: { flex: 1, fontSize: 12, fontWeight: '600', color: '#9A5D24' },
  attentionToggleBtn: {
    backgroundColor: '#D79358',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  attentionToggleText: { fontSize: 11.5, fontWeight: '700', color: '#FFFFFF' },
  scrollContent: { padding: 14, paddingBottom: 24 },
  msgList: { gap: 14 },
  msgGroup: { gap: 8 },
  alignEnd: { alignItems: 'flex-end' },
  alignStart: { alignItems: 'flex-start' },
  msgImagePreview: {
    width: 168,
    height: 126,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#DDD7CB',
    backgroundColor: '#FFFFFF',
  },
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
  asstFooter: {
    marginTop: 6,
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  copyActionBtn: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
    backgroundColor: '#F8FAFC',
  },
  copyActionText: { fontSize: 11, color: '#64748B', fontWeight: '500' },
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
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    backgroundColor: '#FEF2F2',
    borderColor: '#FECACA',
    borderWidth: 1,
    borderRadius: 12,
    padding: 10,
  },
  errBannerText: { flex: 1, fontSize: 12.5, color: '#B91C1C' },
  retryPill: {
    backgroundColor: '#DC2626',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  retryPillText: { fontSize: 12, fontWeight: '700', color: '#FFFFFF' },
  attachedBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: '#FFFFFF',
    borderTopWidth: 1,
    borderTopColor: '#EFECE4',
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 4,
  },
  attachedThumbWrap: { width: 48, height: 48, borderRadius: 10, overflow: 'hidden', position: 'relative' },
  attachedThumb: { width: '100%', height: '100%' },
  attachedRemove: {
    position: 'absolute',
    right: 2,
    top: 2,
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: 'rgba(15,23,42,0.72)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  attachedRemoveText: { fontSize: 9, color: '#FFFFFF', fontWeight: '700' },
  attachedHint: { flex: 1, fontSize: 11.5, color: '#64748B' },
  composerBar: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 7,
    paddingHorizontal: 10,
    paddingVertical: 10,
    backgroundColor: '#FFFFFF',
    borderTopWidth: 1,
    borderTopColor: '#E5E0D5',
  },
  quickPhotoBtn: {
    width: 36,
    height: 38,
    borderRadius: 12,
    backgroundColor: '#F7F6F2',
    borderColor: '#DDD7CB',
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickFbBtn: {
    width: 36,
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
  followupRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingTop: 4 },
  followupChip: {
    backgroundColor: '#FFFFFF',
    borderColor: '#BBD8C7',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  followupChipText: { fontSize: 12, color: '#115738', fontWeight: '600' },
})
