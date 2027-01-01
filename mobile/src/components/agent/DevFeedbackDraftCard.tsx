import React, { useEffect, useState } from 'react'
import { Image, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import { launchImageLibrary } from 'react-native-image-picker'
import { api, type DevFeedbackDraftCardData, type DevFeedbackItem } from '../../lib/api'
import {
  collectMobileFeedbackContext,
  getSubmittedFeedbackId,
  saveSubmittedFeedbackId,
} from '../../lib/devFeedbackContext'
import DevFeedbackCoCreationPanel from './DevFeedbackCoCreationPanel'

const CATEGORIES: { value: 'bug' | 'ui' | 'ux' | 'idea'; label: string }[] = [
  { value: 'bug', label: '🐛 Bug' },
  { value: 'ui', label: '🎨 界面错位' },
  { value: 'ux', label: '✨ 体验' },
  { value: 'idea', label: '💡 想法' },
]

const MAX_IMAGES = 3
const MAX_IMAGE_BYTES = 2 * 1024 * 1024

export default function DevFeedbackDraftCard({
  draft,
  sourceEntry = 'agent_chat',
  onSubmitted,
}: {
  draft: DevFeedbackDraftCardData
  sourceEntry?: 'agent_chat' | 'drawer' | 'settings'
  onSubmitted?: (item: DevFeedbackItem) => void
}) {
  const [category, setCategory] = useState<'bug' | 'ui' | 'ux' | 'idea'>(draft.category || 'bug')
  const [route, setRoute] = useState(draft.route || '')
  const [description, setDescription] = useState(draft.description || '')
  const [reproSteps, setReproSteps] = useState(draft.repro_steps || '')
  const [expectedBehavior, setExpectedBehavior] = useState(draft.expected_behavior || '')
  const [actualBehavior, setActualBehavior] = useState(draft.actual_behavior || '')
  const [showDetails, setShowDetails] = useState(
    Boolean(draft.repro_steps || draft.expected_behavior || draft.actual_behavior)
  )
  const [includeDiagnostics, setIncludeDiagnostics] = useState(draft.allow_diagnostics !== false)
  const [targetMode, setTargetMode] = useState<'issue' | 'idea' | 'antigravity'>(
    draft.allow_antigravity_remote && draft.target_mode === 'antigravity'
      ? 'antigravity'
      : draft.target_mode === 'idea'
        ? 'idea'
        : 'issue'
  )
  const [slashCmd, setSlashCmd] = useState(draft.antigravity_remote?.slash_command || '')
  const [workspaceMode, setWorkspaceMode] = useState<'worktree' | 'main' | 'sandbox'>(
    draft.antigravity_remote?.workspace_mode || 'worktree'
  )
  const [images, setImages] = useState<{ uri: string; base64: string; mime: string }[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [err, setErr] = useState('')
  const [submittedItem, setSubmittedItem] = useState<DevFeedbackItem | null>(
    draft.submitted_item ?? null
  )

  useEffect(() => {
    if (draft.submitted_item) {
      setSubmittedItem(draft.submitted_item)
      return
    }
    let active = true
    void (async () => {
      const existingId = await getSubmittedFeedbackId(draft.draft_id)
      if (!existingId || !active) return
      try {
        const res = await api.listMyDevFeedback(20)
        if (!active) return
        const found = res.items.find((x) => x.id === existingId || x.draft_id === draft.draft_id)
        if (found) setSubmittedItem(found)
      } catch {
        /* ignore */
      }
    })()
    return () => {
      active = false
    }
  }, [draft.draft_id, draft.submitted_item])

  async function handlePickImage() {
    if (!draft.allow_screenshot || images.length >= MAX_IMAGES) return
    setErr('')
    try {
      const res = await launchImageLibrary({
        mediaType: 'photo',
        includeBase64: true,
        maxWidth: 1280,
        maxHeight: 1280,
        quality: 0.8,
        selectionLimit: MAX_IMAGES - images.length,
      })
      if (res.didCancel || !res.assets) return
      const added: { uri: string; base64: string; mime: string }[] = []
      const rejectReasons: string[] = []
      for (const asset of res.assets) {
        if (!asset.base64 || !asset.uri) continue
        const cleanB64 = asset.base64.replace(/\s+/g, '')
        const pad = cleanB64.endsWith('==') ? 2 : cleanB64.endsWith('=') ? 1 : 0
        const exactBytes = Math.floor((cleanB64.length * 3) / 4) - pad
        if (exactBytes > MAX_IMAGE_BYTES) {
          if (!rejectReasons.includes('size')) rejectReasons.push('size')
          continue
        }
        const rawType = (asset.type || '').toLowerCase()
        if (rawType && !/^image\/(png|jpeg|jpg|webp)$/.test(rawType)) {
          if (!rejectReasons.includes('type')) rejectReasons.push('type')
          continue
        }
        const mime = rawType ? rawType.replace(/jpg$/, 'jpeg') : 'image/jpeg'
        added.push({
          uri: asset.uri,
          base64: `data:${mime};base64,${cleanB64}`,
          mime,
        })
      }
      if (rejectReasons.length > 0) {
        const msgs = []
        if (rejectReasons.includes('size')) msgs.push('单张截图不能超过 2MB')
        if (rejectReasons.includes('type')) msgs.push('仅支持 PNG / JPG / WebP 格式')
        setErr(msgs.join('；'))
      }
      if (added.length > 0) {
        setImages((prev) => [...prev, ...added].slice(0, MAX_IMAGES))
      }
    } catch {
      setErr('读取相册失败，请检查相册权限')
    }
  }

  async function handleSubmit() {
    const cleanDesc = description.trim()
    if (cleanDesc.length < 3) {
      setErr('请至少填写 3 个字的描述或建议')
      return
    }
    setSubmitting(true)
    setErr('')
    try {
      const ctx = collectMobileFeedbackContext(route || undefined)
      const [first, ...rest] = images
      const created = await api.submitDevFeedback({
        category,
        surface: 'mobile',
        route: route || ctx.route,
        description: cleanDesc,
        repro_steps: reproSteps.trim() || undefined,
        expected_behavior: expectedBehavior.trim() || undefined,
        actual_behavior: actualBehavior.trim() || undefined,
        target_mode: targetMode,
        antigravity_remote:
          draft.allow_antigravity_remote && targetMode === 'antigravity'
            ? {
                slash_command: slashCmd.trim() || undefined,
                workspace_mode: workspaceMode,
              }
            : undefined,
        screenshot_base64: draft.allow_screenshot && first ? first.base64 : undefined,
        extra_images: draft.allow_screenshot ? rest.map((x) => x.base64) : [],
        app_diagnostics: includeDiagnostics
          ? ctx.app_diagnostics
          : { appVersion: ctx.app_diagnostics.appVersion, buildNumber: ctx.app_diagnostics.buildNumber, platform: ctx.app_diagnostics.platform },
        network_breadcrumbs: includeDiagnostics && draft.allow_diagnostics ? ctx.network_breadcrumbs : [],
        error_breadcrumbs: includeDiagnostics && draft.allow_diagnostics ? ctx.error_breadcrumbs : [],
        extra_context: {
          source_entry: sourceEntry,
          draft_id: draft.draft_id,
          target_mode: targetMode,
        },
      })
      await saveSubmittedFeedbackId(draft.draft_id, created.id)
      setSubmittedItem(created)
      onSubmitted?.(created)
    } catch (e) {
      setErr(e instanceof Error ? e.message : '提交失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  if (submittedItem) {
    return <DevFeedbackCoCreationPanel item={submittedItem} onUpdated={setSubmittedItem} />
  }

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.titleBlock}>
          <Text style={styles.title}>✎ 产品反馈确认卡（尚未提交）</Text>
          <Text style={styles.subtitle}>核对或补充细节后，点击下方「确认提交」</Text>
        </View>
        {!!route && <Text style={styles.routeTag}>{route}</Text>}
      </View>

      <View style={styles.catRow}>
        {CATEGORIES.map((c) => (
          <Pressable
            key={c.value}
            onPress={() => setCategory(c.value)}
            style={[styles.catChip, category === c.value && styles.catChipActive]}
          >
            <Text style={[styles.catText, category === c.value && styles.catTextActive]}>
              {c.label}
            </Text>
          </Pressable>
        ))}
      </View>

      {draft.allow_antigravity_remote && (
        <View style={styles.adminBox}>
          <Text style={styles.adminLabel}>提交目标（管理员）</Text>
          <View style={styles.catRow}>
            {(
              [
                ['issue', '常规反馈'],
                ['idea', '功能想法'],
                ['antigravity', '🚀 Antigravity'],
              ] as const
            ).map(([val, label]) => (
              <Pressable
                key={val}
                onPress={() => setTargetMode(val)}
                style={[styles.modeChip, targetMode === val && styles.modeChipActive]}
              >
                <Text style={[styles.modeText, targetMode === val && styles.modeTextActive]}>
                  {label}
                </Text>
              </Pressable>
            ))}
          </View>
          {targetMode === 'antigravity' && (
            <View style={{ gap: 6 }}>
              <TextInput
                value={slashCmd}
                onChangeText={setSlashCmd}
                placeholder="可选指令，如 /plan 或 /boost"
                placeholderTextColor="#94A3B8"
                style={styles.smallInput}
              />
              <View style={styles.catRow}>
                {(
                  [
                    ['worktree', '隔离 worktree'],
                    ['main', 'main 分支'],
                    ['sandbox', '只读 sandbox'],
                  ] as const
                ).map(([wm, label]) => (
                  <Pressable
                    key={wm}
                    onPress={() => setWorkspaceMode(wm)}
                    style={[styles.modeChip, workspaceMode === wm && styles.modeChipActive]}
                  >
                    <Text style={[styles.modeText, workspaceMode === wm && styles.modeTextActive]}>
                      {label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          )}
        </View>
      )}

      <TextInput
        value={description}
        onChangeText={setDescription}
        multiline
        numberOfLines={3}
        placeholder="描述遇到的界面 Bug、错位或想改进的功能点…"
        placeholderTextColor="#94A3B8"
        textAlignVertical="top"
        style={styles.textArea}
      />

      <Pressable onPress={() => setShowDetails((v) => !v)} style={styles.toggleDetailsBtn}>
        <Text style={styles.toggleDetailsText}>
          {showDetails ? '收起页面与复现步骤 ▲' : '补充页面路径 / 复现步骤 ▼'}
        </Text>
      </Pressable>

      {showDetails && (
        <View style={styles.detailsBox}>
          <TextInput
            value={route}
            onChangeText={setRoute}
            placeholder="页面路径，如 /mistakes"
            placeholderTextColor="#94A3B8"
            style={styles.smallInput}
          />
          <TextInput
            value={reproSteps}
            onChangeText={setReproSteps}
            placeholder="复现步骤（可选）"
            placeholderTextColor="#94A3B8"
            style={styles.smallInput}
          />
          <TextInput
            value={expectedBehavior}
            onChangeText={setExpectedBehavior}
            placeholder="预期表现（可选）"
            placeholderTextColor="#94A3B8"
            style={styles.smallInput}
          />
          <TextInput
            value={actualBehavior}
            onChangeText={setActualBehavior}
            placeholder="实际表现（可选）"
            placeholderTextColor="#94A3B8"
            style={styles.smallInput}
          />
        </View>
      )}

      <View style={styles.toolsRow}>
        {draft.allow_screenshot ? (
          <Pressable
            disabled={images.length >= MAX_IMAGES}
            onPress={() => void handlePickImage()}
            style={[styles.photoBtn, images.length >= MAX_IMAGES && styles.disabledBtn]}
          >
            <Text style={styles.photoBtnText}>📷 添加截图 ({images.length}/{MAX_IMAGES})</Text>
          </Pressable>
        ) : (
          <Text style={styles.parentHint}>家长反馈仅提交文字（保护孩子页面隐私）</Text>
        )}
      </View>

      {images.length > 0 && (
        <View style={styles.thumbRow}>
          {images.map((img, idx) => (
            <View key={img.uri + idx} style={styles.thumbWrap}>
              <Image source={{ uri: img.uri }} style={styles.thumbImg} />
              <Pressable
                onPress={() => setImages((prev) => prev.filter((_, i) => i !== idx))}
                style={styles.thumbRemove}
              >
                <Text style={styles.thumbRemoveText}>✕</Text>
              </Pressable>
            </View>
          ))}
        </View>
      )}

      {draft.allow_diagnostics && (
        <View style={styles.diagRow}>
          <Text style={styles.diagLabel}>附带脱敏版本与近期报错轨迹</Text>
          <Switch
            value={includeDiagnostics}
            onValueChange={setIncludeDiagnostics}
            trackColor={{ false: '#CBD5E1', true: '#115738' }}
          />
        </View>
      )}

      {!!err && <Text style={styles.errText}>{err}</Text>}

      <Pressable
        disabled={submitting}
        onPress={() => void handleSubmit()}
        style={[styles.submitBtn, submitting && styles.disabledBtn]}
      >
        <Text style={styles.submitBtnText}>{submitting ? '正在提交…' : '确认提交反馈'}</Text>
      </Pressable>
    </View>
  )
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#F7F6F2',
    borderColor: '#DFD8CA',
    borderWidth: 1,
    borderRadius: 16,
    padding: 14,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 8,
  },
  titleBlock: { flex: 1 },
  title: { fontSize: 14, fontWeight: '700', color: '#0F172A' },
  subtitle: { fontSize: 11.5, color: '#64748B', marginTop: 2 },
  routeTag: {
    fontSize: 11,
    color: '#475569',
    backgroundColor: '#FFFFFF',
    borderColor: '#DDD7CB',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  catRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  catChip: {
    backgroundColor: '#FFFFFF',
    borderColor: '#DDD7CB',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  catChipActive: { backgroundColor: '#115738', borderColor: '#115738' },
  catText: { fontSize: 12, color: '#475569', fontWeight: '500' },
  catTextActive: { color: '#FFFFFF', fontWeight: '600' },
  adminBox: {
    marginTop: 10,
    backgroundColor: '#FFFBF5',
    borderColor: '#E8CBA8',
    borderWidth: 1,
    borderRadius: 12,
    padding: 10,
    gap: 6,
  },
  adminLabel: { fontSize: 11, fontWeight: '700', color: '#9A5D24' },
  modeChip: {
    backgroundColor: '#FFFFFF',
    borderColor: '#E5D3BF',
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  modeChipActive: { backgroundColor: '#D79358', borderColor: '#D79358' },
  modeText: { fontSize: 12, color: '#475569' },
  modeTextActive: { color: '#FFFFFF', fontWeight: '600' },
  textArea: {
    marginTop: 10,
    minHeight: 74,
    backgroundColor: '#FFFFFF',
    borderColor: '#DDD7CB',
    borderWidth: 1,
    borderRadius: 12,
    padding: 10,
    fontSize: 13.5,
    color: '#0F172A',
  },
  toggleDetailsBtn: { marginTop: 8, alignSelf: 'flex-start' },
  toggleDetailsText: { fontSize: 12, color: '#115738', fontWeight: '500' },
  detailsBox: { marginTop: 6, gap: 6 },
  smallInput: {
    backgroundColor: '#FFFFFF',
    borderColor: '#DDD7CB',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 12.5,
    color: '#0F172A',
  },
  toolsRow: { marginTop: 10, flexDirection: 'row', alignItems: 'center' },
  photoBtn: {
    backgroundColor: '#FFFFFF',
    borderColor: '#DDD7CB',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  photoBtnText: { fontSize: 12, color: '#334155', fontWeight: '500' },
  parentHint: { fontSize: 11.5, color: '#64748B' },
  thumbRow: { flexDirection: 'row', gap: 8, marginTop: 8 },
  thumbWrap: { width: 58, height: 58, borderRadius: 10, overflow: 'hidden', position: 'relative' },
  thumbImg: { width: '100%', height: '100%' },
  thumbRemove: {
    position: 'absolute',
    right: 2,
    top: 2,
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: 'rgba(15,23,42,0.72)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  thumbRemoveText: { fontSize: 10, color: '#FFFFFF', fontWeight: '700' },
  diagRow: {
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  diagLabel: { fontSize: 12, color: '#475569' },
  errText: { marginTop: 6, fontSize: 12, color: '#DC2626' },
  submitBtn: {
    marginTop: 12,
    backgroundColor: '#115738',
    borderRadius: 12,
    paddingVertical: 11,
    alignItems: 'center',
  },
  submitBtnText: { fontSize: 13.5, fontWeight: '700', color: '#FFFFFF' },
  disabledBtn: { opacity: 0.45 },
})
