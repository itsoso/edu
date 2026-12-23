import React, { useEffect, useState } from 'react'
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native'
import type { DeskStuckReason, DeskSubject } from '../lib/api'
import { MODAL_SUPPORTED_ORIENTATIONS, useSafeInsetsSafe } from '../lib/responsive'

const MATH_STUCK_REASON_CHOICES: Array<{ key: DeskStuckReason; label: string }> = [
  { key: 'read_miss', label: '读题漏条件' },
  { key: 'aux_line', label: '辅助线/模型卡壳' },
  { key: 'algebra_slip', label: '代数变形/计算卡壳' },
  { key: 'case_split', label: '分类讨论漏解' },
  { key: 'concept_gap', label: '思路无从下手' },
]

const SCIENCE_STUCK_REASON_CHOICES: Array<{ key: DeskStuckReason; label: string }> = [
  { key: 'read_miss', label: '审题漏状态/单位' },
  { key: 'aux_line', label: '受力/电路/实验建模' },
  { key: 'algebra_slip', label: '公式换算/配平算错' },
  { key: 'case_split', label: '多档位/过量分类漏解' },
  { key: 'concept_gap', label: '原理概念不清' },
]

export type DeskParkSubmitPayload = {
  parkKnown: string
  parkStuck: string
  parkReason: DeskStuckReason | ''
  saveToMistakes: boolean
}

type Props = {
  visible: boolean
  subject?: DeskSubject
  busy?: boolean
  onClose: () => void
  onSubmit: (payload: DeskParkSubmitPayload) => void
}

/**
 * 体面止损弹窗 — 独立持有输入状态 + React.memo，输入文字时绝不触发整页 DeskScreen 重绘.
 */
const DeskParkModal = React.memo(function DeskParkModal({
  visible,
  subject = '数学',
  busy = false,
  onClose,
  onSubmit,
}: Props) {
  const isScience = subject === '科学'
  const reasonChoices = isScience ? SCIENCE_STUCK_REASON_CHOICES : MATH_STUCK_REASON_CHOICES
  const insets = useSafeInsetsSafe()
  const [parkKnown, setParkKnown] = useState('')
  const [parkStuck, setParkStuck] = useState('')
  const [parkReason, setParkReason] = useState<DeskStuckReason | ''>('')
  const [saveToMistakes, setSaveToMistakes] = useState(true)

  useEffect(() => {
    if (!visible) {
      setParkKnown('')
      setParkStuck('')
      setParkReason('')
      setSaveToMistakes(true)
    }
  }, [visible])

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={[
          styles.modalBackdrop,
          {
            paddingTop: Math.max(20, insets.top + 12),
            paddingBottom: Math.max(20, insets.bottom + 12),
            paddingLeft: Math.max(16, insets.left + 12),
            paddingRight: Math.max(16, insets.right + 12),
          },
        ]}
      >
        <ScrollView
          contentContainerStyle={styles.modalScroll}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.modalSpacer} />
          <View style={styles.modalCard}>
          <Text style={styles.eyebrow}>体面收笔 · 留到回看</Text>
          <Text style={styles.modalTitle}>在纸上或这里留一句</Text>
          <Text style={styles.mutedSmall}>
            记录下卡在哪一步，明天盖住旧稿独立写第一步，或带着这句话直接问老师。
          </Text>
          <Text style={styles.label}>这次主要卡在哪里？（可选，用于周末针对微练）</Text>
          <View style={styles.zoomRow}>
            {reasonChoices.map((r) => {
              const active = parkReason === r.key
              return (
                <Pressable
                  key={r.key}
                  onPress={() => setParkReason(active ? '' : r.key)}
                  style={({ pressed }) => [
                    styles.miniTab,
                    active && styles.miniTabActive,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.miniTabText}>{r.label}</Text>
                </Pressable>
              )
            })}
          </View>
          <Text style={styles.label}>我已知道…</Text>
          <TextInput
            value={parkKnown}
            onChangeText={setParkKnown}
            placeholder={
              isScience
                ? '例如：已经画出受力图 / 列出欧姆定律与电路等效图'
                : '例如：两个三角形相似 / 已经配完方'
            }
            placeholderTextColor="#628679"
            style={styles.input}
          />
          <Text style={styles.label}>还没弄懂…</Text>
          <TextInput
            value={parkStuck}
            onChangeText={setParkStuck}
            placeholder={
              isScience
                ? '例如：排开体积 V排 怎么求 / 滤渣成分如何判断'
                : '例如：怎样用上梯形面积 / 取值范围'
            }
            placeholderTextColor="#628679"
            style={styles.input}
          />
          <View style={styles.switchRow}>
            <Text style={styles.outlineChipText}>同时收入错题本（不写答案）</Text>
            <Switch
              value={saveToMistakes}
              onValueChange={setSaveToMistakes}
              trackColor={{ false: '#23453d', true: '#3f8c73' }}
              thumbColor="#daf1ce"
            />
          </View>
          <View style={styles.modalBtns}>
            <Pressable
              onPress={onClose}
              style={({ pressed }) => [styles.outlineChip, pressed && styles.pressed]}
            >
              <Text style={styles.outlineChipText}>返回继续</Text>
            </Pressable>
            <Pressable
              disabled={busy}
              onPress={() =>
                onSubmit({
                  parkKnown,
                  parkStuck,
                  parkReason,
                  saveToMistakes,
                })
              }
              style={({ pressed }) => [
                styles.primaryBtn,
                busy && { opacity: 0.5 },
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.primaryBtnText}>
                {busy ? '保存中…' : '留好记号，做下一题'}
              </Text>
            </Pressable>
          </View>
          </View>
          <View style={styles.modalSpacer} />
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  )
})

export default DeskParkModal

const styles = StyleSheet.create({
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(4,12,10,0.78)',
  },
  modalScroll: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'flex-start',
  },
  modalSpacer: {
    flexGrow: 1,
    minHeight: 8,
  },
  modalCard: {
    width: '100%',
    maxWidth: 480,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: '#2a574d',
    backgroundColor: '#112a24',
    padding: 20,
    gap: 12,
  },
  eyebrow: { color: '#89b5a2', fontSize: 11, letterSpacing: 1.4, fontWeight: '600' },
  modalTitle: { color: '#f5f6ee', fontSize: 19, fontWeight: '700' },
  mutedSmall: { color: '#8db2a2', fontSize: 12 },
  label: { color: '#a8c5b8', fontSize: 13 },
  zoomRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  miniTab: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#254a41',
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  miniTabActive: { backgroundColor: '#225849', borderColor: '#4c8f7b' },
  miniTabText: { color: '#e6f3ec', fontSize: 12 },
  input: {
    minHeight: 44,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#2a544b',
    backgroundColor: '#0e231f',
    paddingHorizontal: 12,
    color: '#f3f5ec',
    fontSize: 14,
  },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  outlineChip: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#2a544b',
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  outlineChipText: { color: '#cde2d7', fontSize: 12 },
  primaryBtn: {
    minHeight: 46,
    borderRadius: 16,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtnText: { color: '#11392e', fontSize: 15, fontWeight: '700' },
  modalBtns: { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: 10, marginTop: 4 },
  pressed: { opacity: 0.72, transform: [{ scale: 0.98 }] },
})
