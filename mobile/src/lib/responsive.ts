/**
 * iPhone / iPhone Duo (折叠外屏 ↔ 展开内屏 669×951 / 951×669) / iPad Pro 响应式布局辅助.
 *
 * 原则（对齐 Apple iPhone Duo HIG）：
 * - 不按设备名识别 Duo，也不把宽屏硬等同于 iPad；
 * - 始终使用「当前窗口尺寸减去左右/上下不对称安全区后的实际可用空间 (usableWidth / usableHeight)」做断点与留白计算；
 * - 折叠/展开、旋转、分屏尺寸实时变化，绝不静态缓存 Dimensions.get('window')。
 *
 * 断点（基于 usableWidth）：
 *   < 600:      紧凑单栏（常规 iPhone / iPhone Duo 外屏折起态 / 窄分屏，对应 isCompact）
 *   600 ~ 899:  中宽屏区间（对应 isMedium；其中 >= 640 记为 isTablet，作为双栏 SplitView 最小舒适宽度，覆盖 iPhone Duo 内屏竖屏 669pt）
 *   >= 900:     大宽屏（iPhone Duo 内屏横屏 951pt / iPad Pro，对应 isLargeTablet）
 */
import { useContext } from 'react'
import { useWindowDimensions } from 'react-native'
import { SafeAreaInsetsContext, type EdgeInsets } from 'react-native-safe-area-context'

const ZERO_INSETS: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 }

/**
 * 供 React Native `<Modal supportedOrientations={...}>` 复用，
 * 防止 iOS / iPhone Duo 展开横屏（951×669）或旋转时 Modal 被默认锁死在竖屏。
 */
export const MODAL_SUPPORTED_ORIENTATIONS: Array<
  'portrait' | 'portrait-upside-down' | 'landscape' | 'landscape-left' | 'landscape-right'
> = ['portrait', 'portrait-upside-down', 'landscape', 'landscape-left', 'landscape-right']

/**
 * 安全读取四边不对称安全区（即便在单测未包 SafeAreaProvider 时也能优雅返回 0，绝不抛错）.
 */
export function useSafeInsetsSafe(): EdgeInsets {
  const ctx = useContext(SafeAreaInsetsContext)
  return ctx ?? ZERO_INSETS
}

export type ResponsiveInfo = {
  width: number
  height: number
  insets: EdgeInsets
  /** 扣除左右不对称安全区后的实际可用宽度（iPhone Duo 折叠/旋转核心指标） */
  usableWidth: number
  /** 扣除上下安全区后的实际可用高度 */
  usableHeight: number
  /** < 600: 紧凑单栏 */
  isCompact: boolean
  /** 600..899: Duo 内屏竖屏 / 小平板 */
  isMedium: boolean
  /** >= 640: 足以舒适呈现宽屏留白或双栏（含 iPhone Duo 展开态与 iPad） */
  isTablet: boolean
  /** >= 900: 大宽屏（Duo 展开横屏 / iPad Pro） */
  isLargeTablet: boolean
  isLandscape: boolean
  /** 内容区最大宽度 (读长文体验). 紧凑屏返回 undefined. */
  maxContent: number | undefined
  /** 推荐网格列数 (quick-links / 卡片列表). */
  gridCols: number
  /** 推荐水平内边距（基于 usableWidth 计算，避免与 SafeAreaView 左右避让双重叠加）. */
  hPadding: number
}

export function useResponsive(): ResponsiveInfo {
  const { width, height } = useWindowDimensions()
  const insets = useSafeInsetsSafe()
  const usableWidth = Math.max(0, width - insets.left - insets.right)
  const usableHeight = Math.max(0, height - insets.top - insets.bottom)

  const isCompact = usableWidth < 600
  const isMedium = usableWidth >= 600 && usableWidth < 900
  const isTablet = usableWidth >= 640
  const isLargeTablet = usableWidth >= 900
  const isLandscape = width > height

  // 宽屏读长文舒适宽度：大宽屏 860，中宽屏（含 Duo 内屏竖屏 669pt）取 min(720, usableWidth - 40)
  const maxContent = isLargeTablet ? 860 : isTablet ? Math.min(720, Math.max(560, usableWidth - 40)) : undefined

  // 水平 padding 基于 usableWidth（外层 SafeAreaView 已负责避让不对称 left/right）
  const hPadding = isTablet
    ? Math.max(20, Math.round((usableWidth - (maxContent ?? usableWidth)) / 2))
    : 16

  let gridCols = 2
  if (isLargeTablet) gridCols = 4
  else if (isTablet) gridCols = 3

  return {
    width,
    height,
    insets,
    usableWidth,
    usableHeight,
    isCompact,
    isMedium,
    isTablet,
    isLargeTablet,
    isLandscape,
    maxContent,
    gridCols,
    hPadding,
  }
}
