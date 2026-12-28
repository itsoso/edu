import React, { useState } from 'react'
import { Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import type { DeskSubject } from '../lib/api'
import {
  DESK_RHYTHM_PRESETS,
  DESK_SLEEP_HOURS,
  DeskRhythmKey,
  DeskSleepGuardHour,
} from '../lib/deskPacing'

type Props = {
  isTablet: boolean
  subject?: DeskSubject
  rhythmKey: DeskRhythmKey
  experimentMode: 'A_timer' | 'B_vision'
  sleepGuard: boolean
  sleepGuardHour: DeskSleepGuardHour
  starting?: boolean
  onChangeSubject?: (subject: DeskSubject) => void
  onChangeRhythm: (key: DeskRhythmKey) => void
  onChangeExperimentMode: (mode: 'A_timer' | 'B_vision') => void
  onChangeSleepGuard: (enabled: boolean) => void
  onChangeSleepGuardHour: (hour: DeskSleepGuardHour) => void
  onStartProblem: (label: string) => void
}

/**
 * 开题表单卡片 — 局部持有题号 TextInput 状态 + React.memo，
 * 在 iPad Pro 上逐字输入题号时零延迟，绝不牵连二维码、微复盘与 14 天历史区重渲染。
 */
const DeskStartCard = React.memo(function DeskStartCard({
  isTablet,
  subject = '数学',
  rhythmKey,
  experimentMode,
  sleepGuard,
  sleepGuardHour,
  starting = false,
  onChangeSubject,
  onChangeRhythm,
  onChangeExperimentMode,
  onChangeSleepGuard,
  onChangeSleepGuardHour,
  onStartProblem,
}: Props) {
  const [problemLabel, setProblemLabel] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const isScience = subject === '科学'

  const triggerStart = () => {
    if (starting) return
    onStartProblem(problemLabel)
  }

  return (
    <View style={[styles.panel, isTablet && { flex: 3 }]}>
      <View style={styles.topRow}>
        <Text style={styles.eyebrow}>难题陪练模式</Text>
        <View style={styles.subjectSwitch}>
          {(['数学', '科学'] as const).map((sub) => {
            const active = subject === sub
            return (
              <Pressable
                key={sub}
                onPress={() => onChangeSubject?.(sub)}
                style={({ pressed }) => [
                  styles.subjectPill,
                  active && styles.subjectPillActive,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={[styles.subjectPillText, active && styles.subjectPillTextActive]}>
                  {sub === '科学' ? '🔬 科学' : '📐 数学'}
                </Text>
              </Pressable>
            )
          })}
        </View>
      </View>
      <Text style={styles.heroTitle}>
        {isScience ? '挑一道想啃透的科学难题' : '挑一道想认真啃的数学难题'}
      </Text>
      <Text style={styles.heroDesc}>
        {isScience
          ? '卡壳时给不剧透短提示，写完立刻核对步骤。'
          : '遇到几何或函数难题再开陪练，一次最多给 2 句短问句，绝不剧透答案。'}
      </Text>

      <View style={{ gap: 8 }}>
        <Text style={styles.label}>题号（可空）</Text>
        <TextInput
          value={problemLabel}
          onChangeText={setProblemLabel}
          placeholder="例如 第 22 题"
          placeholderTextColor="#5f8276"
          maxLength={24}
          onSubmitEditing={triggerStart}
          style={styles.input}
        />
        <Pressable
          onPress={() => setShowAdvanced((v) => !v)}
          style={({ pressed }) => [pressed && styles.pressed]}
        >
          <Text style={styles.mutedSmall}>
            {showAdvanced
              ? '▾ 收起进阶节奏设置'
              : `▸ 进阶设置（${DESK_RHYTHM_PRESETS.find((p) => p.key === rhythmKey)?.label || '常规'}${sleepGuard ? ` · ${sleepGuardHour}:00 睡眠守护` : ''}）`}
          </Text>
        </Pressable>
      </View>

      {showAdvanced && (
        <View style={{ gap: 10 }}>
          <View style={{ gap: 6 }}>
            <Text style={styles.label}>个人时间节奏（自动记忆）</Text>
            <View style={[styles.segmentRow, { flexWrap: 'wrap' }]}>
              {DESK_RHYTHM_PRESETS.map((p) => {
                const active = rhythmKey === p.key
                return (
                  <Pressable
                    key={p.key}
                    onPress={() => onChangeRhythm(p.key)}
                    style={({ pressed }) => [
                      styles.segmentBtn,
                      { minWidth: '46%' },
                      active && styles.segmentBtnActive,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={[styles.segmentText, active && styles.segmentTextActive]}>
                      {p.label}
                    </Text>
                  </Pressable>
                )
              })}
            </View>
          </View>

          <View style={styles.modeBar}>
            <View style={styles.modeBtns}>
              <Text style={styles.mutedSmall}>引导:</Text>
              <Pressable
                onPress={() => onChangeExperimentMode('A_timer')}
                style={({ pressed }) => [
                  styles.miniTab,
                  experimentMode === 'A_timer' && styles.miniTabActive,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.miniTabText}>A 固定时间</Text>
              </Pressable>
              <Pressable
                onPress={() => onChangeExperimentMode('B_vision')}
                style={({ pressed }) => [
                  styles.miniTab,
                  experimentMode === 'B_vision' && styles.miniTabActive,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.miniTabText}>B 纸面进度</Text>
              </Pressable>
            </View>
            <View style={[styles.switchRow, { flexWrap: 'wrap' }]}>
              <Text style={styles.mutedSmall}>{sleepGuardHour}:00 后收紧</Text>
              <View style={styles.modeBtns}>
                {DESK_SLEEP_HOURS.map((hr) => (
                  <Pressable
                    key={hr}
                    onPress={() => onChangeSleepGuardHour(hr)}
                    style={({ pressed }) => [
                      styles.miniTab,
                      sleepGuardHour === hr && styles.miniTabActive,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={styles.miniTabText}>{hr}点</Text>
                  </Pressable>
                ))}
              </View>
              <Switch
                value={sleepGuard}
                onValueChange={onChangeSleepGuard}
                trackColor={{ false: '#23453d', true: '#3f8c73' }}
                thumbColor="#daf1ce"
              />
            </View>
          </View>
        </View>
      )}

      <Pressable
        disabled={starting}
        onPress={triggerStart}
        style={({ pressed }) => [
          styles.primaryBtnLarge,
          starting && { opacity: 0.6 },
          pressed && styles.pressed,
        ]}
      >
        <Text style={styles.primaryBtnText}>{starting ? '正在开题…' : '开始这一题'}</Text>
      </Pressable>
    </View>
  )
})

export default DeskStartCard

const styles = StyleSheet.create({
  panel: {
    borderRadius: 24,
    borderWidth: 1,
    borderColor: '#21473f',
    backgroundColor: '#122d27',
    padding: 20,
    gap: 14,
  },
  eyebrow: { color: '#89b5a2', fontSize: 11, letterSpacing: 1.4, fontWeight: '600' },
  topRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  subjectSwitch: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  subjectPill: {
    borderRadius: 99,
    borderWidth: 1,
    borderColor: '#2a544b',
    backgroundColor: '#0e231f',
    paddingHorizontal: 11,
    paddingVertical: 5,
  },
  subjectPillActive: {
    backgroundColor: '#daf1ce',
    borderColor: '#b9e6b2',
  },
  subjectPillText: {
    color: '#b9d3c7',
    fontSize: 12,
    fontWeight: '600',
  },
  subjectPillTextActive: {
    color: '#11392e',
    fontWeight: '700',
  },
  heroTitle: { color: '#f5f6ee', fontSize: 22, fontWeight: '700' },
  heroDesc: { color: '#9dbab0', fontSize: 13, lineHeight: 20 },
  formRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  label: { color: '#a8c5b8', fontSize: 13 },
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
  segmentRow: { flexDirection: 'row', gap: 8 },
  segmentBtn: {
    flex: 1,
    minHeight: 44,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#2a544b',
    backgroundColor: '#0e231f',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  segmentBtnActive: { backgroundColor: '#daf1ce', borderColor: '#b9e6b2' },
  segmentText: { color: '#b9d3c7', fontSize: 12, fontWeight: '600' },
  segmentTextActive: { color: '#11392e' },
  modeBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#1f413a',
    backgroundColor: '#0f2521',
    padding: 10,
  },
  modeBtns: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  miniTab: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#254a41',
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  miniTabActive: { backgroundColor: '#225849', borderColor: '#4c8f7b' },
  miniTabText: { color: '#e6f3ec', fontSize: 12 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  mutedSmall: { color: '#8db2a2', fontSize: 12 },
  primaryBtnLarge: {
    minHeight: 52,
    borderRadius: 16,
    backgroundColor: '#daf1ce',
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtnText: { color: '#11392e', fontSize: 15, fontWeight: '700' },
  pressed: { opacity: 0.72, transform: [{ scale: 0.985 }] },
})
