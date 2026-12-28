import React from 'react'
import { Image, ImageSourcePropType, Pressable, StyleSheet, Text, View } from 'react-native'
import type { DeskRegion } from '../lib/api'

type Props = {
  hasCleanFrame: boolean
  hasTextExtract?: boolean
  blueprintStatus: 'idle' | 'extracting' | 'solving' | 'ready' | 'failed'
  legible: boolean
  draftFrameCount: number
  draftAnalysisWarm: boolean
  hintsUsed: number
  maxHints: number
  redoMode?: '' | 'fading_1' | 'solo_0'
  paused: boolean
  occluded: boolean
  cameraConnected: boolean
  showThumbnails: boolean
  cleanImgSource?: ImageSourcePropType
  draftImgSource?: ImageSourcePropType
  cleanThumbSource?: ImageSourcePropType
  draftThumbSource?: ImageSourcePropType
  previewImgSource?: ImageSourcePropType
  cleanHighlightRegion?: DeskRegion | null
  draftHighlightRegion?: DeskRegion | null
  onOpenImage: (
    source: ImageSourcePropType,
    title: string,
    subtitle?: string,
    highlightRegion?: DeskRegion | null,
    highlightTone?: 'clean' | 'draft'
  ) => void
  onTriggerCaptureClean?: () => void
  onTriggerCaptureDraft?: () => void
  onOpenCropClean?: () => void
  onRetryPresolve?: () => void
  retryPresolveBusy?: boolean
  remoteBusy?: boolean
}

type StepTone = 'done' | 'active' | 'warn' | 'idle'

function StepNode({
  stepNum,
  title,
  status,
  tone,
  onPress,
  disabled = false,
}: {
  stepNum: string
  title: string
  status: string
  tone: StepTone
  onPress?: () => void
  disabled?: boolean
}) {
  const inner = (
    <>
      <View style={styles.stepTop}>
        <Text
          style={[
            styles.stepBadge,
            tone === 'done' && styles.stepBadgeDone,
            tone === 'active' && styles.stepBadgeActive,
            tone === 'warn' && styles.stepBadgeWarn,
          ]}
        >
          {stepNum}
        </Text>
        <Text style={styles.stepTitle} numberOfLines={1}>
          {title}
        </Text>
      </View>
      <Text
        style={[
          styles.stepStatus,
          tone === 'done' && styles.statusDoneText,
          tone === 'active' && styles.statusActiveText,
          tone === 'warn' && styles.statusWarnText,
        ]}
        numberOfLines={1}
      >
        {status}
      </Text>
    </>
  )
  const cardStyle = [
    styles.stepCard,
    tone === 'done' && styles.stepDone,
    tone === 'active' && styles.stepActive,
    tone === 'warn' && styles.stepWarn,
  ]
  if (onPress) {
    return (
      <Pressable
        disabled={disabled}
        onPress={onPress}
        style={({ pressed }) => [...cardStyle, !disabled && pressed && styles.pressed]}
      >
        {inner}
      </Pressable>
    )
  }
  return <View style={cardStyle}>{inner}</View>
}

/**
 * 实时答题态势条 + 关键画面双缩略图（竖屏 iPad / 单栏专注 / iPhone 时常驻可见，轻点即可全屏放大）.
 */
const DeskLiveStatusStrip = React.memo(function DeskLiveStatusStrip({
  hasCleanFrame,
  hasTextExtract = false,
  blueprintStatus,
  legible,
  draftFrameCount,
  draftAnalysisWarm,
  hintsUsed,
  maxHints,
  redoMode = '',
  paused,
  occluded,
  cameraConnected,
  showThumbnails,
  cleanImgSource,
  draftImgSource,
  cleanThumbSource,
  draftThumbSource,
  previewImgSource,
  cleanHighlightRegion = null,
  draftHighlightRegion = null,
  onOpenImage,
  onTriggerCaptureClean,
  onTriggerCaptureDraft,
  onOpenCropClean,
  onRetryPresolve,
  retryPresolveBusy = false,
  remoteBusy = false,
}: Props) {
  const s1Tone: StepTone = hasCleanFrame || hasTextExtract ? 'done' : 'idle'
  const s1Text = hasCleanFrame
    ? '✓ 已定格'
    : hasTextExtract
      ? '✓ 题干已载入'
      : cameraConnected
        ? '待远程拍摄'
        : '可单机补拍'

  let s2Tone: StepTone = 'idle'
  let s2Text = '等待原题'
  const canRetryPresolve = Boolean(
    blueprintStatus === 'failed' && hasCleanFrame && !paused && onRetryPresolve
  )
  if (blueprintStatus === 'extracting') {
    s2Tone = 'active'
    s2Text = '识题中…'
  } else if (blueprintStatus === 'solving') {
    s2Tone = 'done'
    s2Text = '✓ 已识题·可求助'
  } else if (blueprintStatus === 'failed') {
    s2Tone = canRetryPresolve && retryPresolveBusy ? 'active' : 'warn'
    s2Text = canRetryPresolve
      ? retryPresolveBusy
        ? '重试中…'
        : '🔄 异常·点此重试'
      : '识题异常·可重拍'
  } else if (!legible) {
    s2Tone = 'warn'
    s2Text = '偏糊·建议重拍'
  } else if (blueprintStatus === 'ready') {
    s2Tone = 'done'
    s2Text = '● 蓝图就绪'
  } else if (hasTextExtract) {
    s2Tone = 'done'
    s2Text = '✓ 题干就绪'
  }

  let s3Tone: StepTone = 'idle'
  let s3Text = '待落笔'
  if (paused) {
    s3Tone = 'warn'
    s3Text = '已暂停·已清空'
  } else if (occluded) {
    s3Tone = 'warn'
    s3Text = '手部遮挡'
  } else if (draftFrameCount > 0) {
    s3Tone = draftAnalysisWarm ? 'done' : 'active'
    s3Text = draftAnalysisWarm ? `已同步${draftFrameCount}帧·热缓存` : `已同步${draftFrameCount}帧`
  }

  let s4Tone: StepTone = 'idle'
  let s4Text = `${hintsUsed}/${maxHints} 可随时求助`
  if (maxHints === 0) {
    s4Tone = 'done'
    s4Text = '🏆 零提示挑战'
  } else if (hintsUsed >= maxHints) {
    s4Tone = 'warn'
    s4Text = `${hintsUsed}/${maxHints} 已给齐`
  } else if (hintsUsed > 0) {
    s4Tone = 'done'
    s4Text = `已用 ${hintsUsed}/${maxHints} · 还可求助`
  }

  const liveSecondarySource = draftImgSource || previewImgSource
  const liveSecondaryThumb = draftThumbSource || draftImgSource || previewImgSource
  const liveSecondaryTitle = draftImgSource ? '最新纸面草稿 (Tn)' : '实时机位取景'

  return (
    <View style={styles.wrap}>
      {redoMode ? (
        <View style={[styles.redoBanner, redoMode === 'solo_0' && styles.redoBannerSolo]}>
          <Text style={[styles.redoBannerText, redoMode === 'solo_0' && styles.redoBannerTextSolo]}>
            {redoMode === 'solo_0'
              ? '🏆 零提示独立挑战（已撤除脚手架 · 独立写完自动打卡掌握）'
              : '🔁 错题撤脚手架重做（线索收紧至 1 条 · 独立写完自动打卡掌握）'}
          </Text>
        </View>
      ) : null}

      {/* 4 步实时答题管道态势条 */}
      <View style={styles.stepperRow}>
        <StepNode stepNum="①" title="原题定格" status={s1Text} tone={s1Tone} />
        <StepNode
          stepNum="②"
          title="识题预解"
          status={s2Text}
          tone={s2Tone}
          onPress={canRetryPresolve ? onRetryPresolve : undefined}
          disabled={retryPresolveBusy}
        />
        <StepNode stepNum="③" title="草稿感知" status={s3Text} tone={s3Tone} />
        <StepNode stepNum="④" title="启发线索" status={s4Text} tone={s4Tone} />
      </View>

      {/* 非分屏侧栏态下直接展示关键双图缩略卡片（原题 T0 + 最新草稿/实时取景），消除“黑箱盲写感” */}
      {showThumbnails && (
        <View style={styles.thumbRow}>
          <Pressable
            onPress={() => {
              if (cleanImgSource) {
                onOpenImage(
                  cleanImgSource,
                  '干净原题 (T0)',
                  cleanHighlightRegion
                    ? `已标出待核对条件：${cleanHighlightRegion.label}`
                    : '仅核对题干与几何配图，不含解答',
                  cleanHighlightRegion,
                  'clean'
                )
              } else if (cameraConnected && !paused && onTriggerCaptureClean && !remoteBusy) {
                onTriggerCaptureClean()
              }
            }}
            style={({ pressed }) => [
              styles.thumbCard,
              cleanHighlightRegion && styles.thumbCardHighlight,
              pressed && styles.pressed,
            ]}
          >
            <View style={styles.thumbHeader}>
              <Text style={styles.thumbLabel}>📄 干净原题 (T0)</Text>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                {cleanImgSource && !paused && onOpenCropClean ? (
                  <Pressable
                    onPress={(e) => {
                      e.stopPropagation?.()
                      onOpenCropClean()
                    }}
                    style={({ pressed }) => [styles.cropMiniBtn, pressed && styles.pressed]}
                  >
                    <Text style={styles.cropMiniText}>✂️ 选单题</Text>
                  </Pressable>
                ) : null}
                <Text style={cleanHighlightRegion ? styles.thumbHintAmber : styles.thumbHint}>
                  {cleanImgSource
                    ? cleanHighlightRegion
                      ? '🎯 已标条件·放大'
                      : '🔍 放大'
                    : cameraConnected
                      ? '点击拍摄'
                      : '未定格'}
                </Text>
              </View>
            </View>
            {cleanImgSource ? (
              <Image
                source={cleanThumbSource || cleanImgSource}
                style={styles.thumbImg}
                resizeMode="contain"
              />
            ) : (
              <View style={styles.thumbEmpty}>
                <Text style={styles.thumbEmptyText}>
                  {cameraConnected ? '轻点让摄像头拍原题' : '暂未定格原题图'}
                </Text>
              </View>
            )}
          </Pressable>

          <Pressable
            onPress={() => {
              if (liveSecondarySource) {
                onOpenImage(
                  liveSecondarySource,
                  liveSecondaryTitle,
                  draftImgSource
                    ? draftHighlightRegion
                      ? `已标出草稿疑点行：${draftHighlightRegion.label}`
                      : draftAnalysisWarm
                        ? '草稿预分析已热缓存，求助可 3 秒内响应'
                        : '最新同步的草稿画面（暂停即清空）'
                    : '摄像头当前取景构图',
                  draftImgSource ? draftHighlightRegion : null,
                  'draft'
                )
              } else if (cameraConnected && !paused && onTriggerCaptureDraft && !remoteBusy) {
                onTriggerCaptureDraft()
              }
            }}
            style={({ pressed }) => [
              styles.thumbCard,
              draftHighlightRegion && styles.thumbCardHighlight,
              pressed && styles.pressed,
            ]}
          >
            <View style={styles.thumbHeader}>
              <Text style={styles.thumbLabel}>
                {draftImgSource ? '✍️ 最新草稿' : '🔭 实时取景'}
              </Text>
              <Text style={draftHighlightRegion ? styles.thumbHintAmber : styles.thumbHint}>
                {liveSecondarySource
                  ? draftHighlightRegion
                    ? '🎯 已标疑点·放大'
                    : draftAnalysisWarm
                      ? '🔥 已预热·放大'
                      : '🔍 放大'
                  : cameraConnected
                    ? '点击同步'
                    : '待落笔'}
              </Text>
            </View>
            {liveSecondarySource ? (
              <Image
                source={liveSecondaryThumb}
                style={styles.thumbImg}
                resizeMode="contain"
              />
            ) : (
              <View style={styles.thumbEmpty}>
                <Text style={styles.thumbEmptyText}>
                  {paused ? '已暂停，草稿图已清空' : '落笔停顿 2 秒后自动回显'}
                </Text>
              </View>
            )}
          </Pressable>
        </View>
      )}
    </View>
  )
})

export default DeskLiveStatusStrip

const styles = StyleSheet.create({
  wrap: {
    gap: 10,
  },
  redoBanner: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(110, 231, 183, 0.35)',
    backgroundColor: 'rgba(16, 70, 56, 0.4)',
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  redoBannerSolo: {
    borderColor: 'rgba(250, 204, 21, 0.45)',
    backgroundColor: 'rgba(92, 62, 16, 0.38)',
  },
  redoBannerText: {
    color: '#a7f3d0',
    fontSize: 12,
    fontWeight: '700',
  },
  redoBannerTextSolo: {
    color: '#fde68a',
  },
  stepperRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  stepCard: {
    flex: 1,
    minWidth: 118,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#1f443c',
    backgroundColor: '#0e2420',
    paddingHorizontal: 10,
    paddingVertical: 7,
    gap: 2,
  },
  stepDone: {
    borderColor: 'rgba(110, 231, 183, 0.38)',
    backgroundColor: 'rgba(16, 70, 56, 0.45)',
  },
  stepActive: {
    borderColor: 'rgba(250, 204, 21, 0.45)',
    backgroundColor: 'rgba(78, 56, 16, 0.35)',
  },
  stepWarn: {
    borderColor: 'rgba(251, 146, 60, 0.48)',
    backgroundColor: 'rgba(92, 42, 16, 0.35)',
  },
  stepTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  stepBadge: {
    color: '#6d9486',
    fontSize: 11,
    fontWeight: '700',
  },
  stepBadgeDone: { color: '#6ee7b7' },
  stepBadgeActive: { color: '#fde68a' },
  stepBadgeWarn: { color: '#fdba74' },
  stepTitle: {
    color: '#b7d4c7',
    fontSize: 11,
    fontWeight: '600',
  },
  stepStatus: {
    color: '#7da294',
    fontSize: 11,
    fontWeight: '600',
  },
  statusDoneText: { color: '#a7f3d0' },
  statusActiveText: { color: '#fde68a' },
  statusWarnText: { color: '#fed7aa' },
  thumbRow: {
    flexDirection: 'row',
    gap: 10,
  },
  thumbCard: {
    flex: 1,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#255046',
    backgroundColor: '#0c201c',
    overflow: 'hidden',
  },
  thumbCardHighlight: {
    borderColor: '#fcd34d',
  },
  thumbHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: '#112c26',
    borderBottomWidth: 1,
    borderBottomColor: '#1d4038',
  },
  thumbLabel: {
    color: '#d9eee3',
    fontSize: 11,
    fontWeight: '700',
  },
  thumbHint: {
    color: '#8fd4b6',
    fontSize: 10,
    fontWeight: '600',
  },
  thumbHintAmber: {
    color: '#fcd34d',
    fontSize: 10,
    fontWeight: '700',
  },
  cropMiniBtn: {
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#357362',
    backgroundColor: '#14382f',
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  cropMiniText: {
    color: '#daf1ce',
    fontSize: 10,
    fontWeight: '700',
  },
  thumbImg: {
    width: '100%',
    height: 112,
    backgroundColor: 'rgba(0,0,0,0.4)',
  },
  thumbEmpty: {
    height: 112,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 10,
  },
  thumbEmptyText: {
    color: '#6e9486',
    fontSize: 11,
    textAlign: 'center',
  },
  pressed: {
    opacity: 0.78,
    transform: [{ scale: 0.985 }],
  },
})
