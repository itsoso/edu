import { afterEach, describe, expect, jest, test } from '@jest/globals'
import React from 'react'
import renderer, { act } from 'react-test-renderer'
import { Dimensions, Modal, StyleSheet, Text, TextInput, View } from 'react-native'
import { SafeAreaInsetsContext, type EdgeInsets } from 'react-native-safe-area-context'
import {
  MODAL_SUPPORTED_ORIENTATIONS,
  useResponsive,
  useSafeInsetsSafe,
  type ResponsiveInfo,
} from '../src/lib/responsive'
import SplitView from '../src/components/SplitView'
import ImageLightboxModal from '../src/components/ImageLightboxModal'
import DeskFirstStepDrillModal from '../src/components/DeskFirstStepDrillModal'
import DeskParkModal from '../src/components/DeskParkModal'
import DeskCameraScreen from '../src/screens/DeskCameraScreen'

const DEFAULT_WINDOW = Dimensions.get('window')
const DEFAULT_SCREEN = Dimensions.get('screen')

function setWindowSize(width: number, height: number) {
  const dims = { width, height, scale: 3, fontScale: 1 }
  Dimensions.set({ window: dims, screen: dims })
}

describe('iPhone Duo responsive layout & asymmetric safe areas', () => {
  afterEach(() => {
    Dimensions.set({ window: DEFAULT_WINDOW, screen: DEFAULT_SCREEN })
    jest.restoreAllMocks()
  })

  function captureResponsive(
    width: number,
    height: number,
    insets: EdgeInsets | null,
  ): ResponsiveInfo {
    setWindowSize(width, height)
    let latest!: ResponsiveInfo
    function Probe() {
      latest = useResponsive()
      return null
    }
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        insets ? (
          <SafeAreaInsetsContext.Provider value={insets}>
            <Probe />
          </SafeAreaInsetsContext.Provider>
        ) : (
          <Probe />
        ),
      )
    })
    act(() => {
      tree.unmount()
    })
    return latest
  }

  test('computes Duo outer folded, unfolded portrait, unfolded landscape, and asymmetric insets accurately', () => {
    // 1. iPhone Duo folded outer cover (390x844)
    const outer = captureResponsive(390, 844, { top: 59, right: 0, bottom: 34, left: 0 })
    expect(outer.usableWidth).toBe(390)
    expect(outer.usableHeight).toBe(751)
    expect(outer.isCompact).toBe(true)
    expect(outer.isTablet).toBe(false)
    expect(outer.isLargeTablet).toBe(false)
    expect(outer.gridCols).toBe(2)
    expect(outer.hPadding).toBe(16)

    // 2. iPhone Duo unfolded inner portrait (669x951, symmetric side insets)
    const innerPortrait = captureResponsive(669, 951, { top: 20, right: 0, bottom: 20, left: 0 })
    expect(innerPortrait.usableWidth).toBe(669)
    expect(innerPortrait.usableHeight).toBe(911)
    expect(innerPortrait.isCompact).toBe(false)
    expect(innerPortrait.isMedium).toBe(true)
    expect(innerPortrait.isTablet).toBe(true)
    expect(innerPortrait.isLargeTablet).toBe(false)
    expect(innerPortrait.gridCols).toBe(3)
    expect(innerPortrait.hPadding).toBeGreaterThanOrEqual(20)

    // 3. iPhone Duo inner portrait with asymmetric side safe area (right: 72, left: 8 -> usableWidth 589)
    const innerAsym = captureResponsive(669, 951, { top: 20, right: 72, bottom: 20, left: 8 })
    expect(innerAsym.usableWidth).toBe(589)
    expect(innerAsym.isCompact).toBe(true)
    expect(innerAsym.isTablet).toBe(false)

    // 4. iPhone Duo unfolded inner landscape with asymmetric left safe area (951x669, left: 96, right: 8 -> usableWidth 847)
    const innerLandscapeAsym = captureResponsive(951, 669, {
      top: 20,
      right: 8,
      bottom: 20,
      left: 96,
    })
    expect(innerLandscapeAsym.usableWidth).toBe(847)
    expect(innerLandscapeAsym.usableHeight).toBe(629)
    expect(innerLandscapeAsym.isLandscape).toBe(true)
    expect(innerLandscapeAsym.isTablet).toBe(true)
    expect(innerLandscapeAsym.isMedium).toBe(true)
    expect(innerLandscapeAsym.isLargeTablet).toBe(false)

    // 5. iPhone Duo unfolded inner landscape symmetric (951x669, side 20 each -> usableWidth 911)
    const innerLandscapeWide = captureResponsive(951, 669, {
      top: 20,
      right: 20,
      bottom: 20,
      left: 20,
    })
    expect(innerLandscapeWide.usableWidth).toBe(911)
    expect(innerLandscapeWide.isLargeTablet).toBe(true)
    expect(innerLandscapeWide.gridCols).toBe(4)
  })

  test('useSafeInsetsSafe gracefully falls back to zero insets without SafeAreaProvider', () => {
    let insets!: EdgeInsets
    function Probe() {
      insets = useSafeInsetsSafe()
      return null
    }
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(<Probe />)
    })
    expect(insets).toEqual({ top: 0, right: 0, bottom: 0, left: 0 })
    act(() => {
      tree.unmount()
    })
  })

  test('SplitView adapts dynamically to usableWidth across Duo unfold and asymmetric insets', () => {
    // Unfolded Duo portrait (usableWidth = 669 >= 640): dual-pane renders both list and detail
    setWindowSize(669, 951)
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <SafeAreaInsetsContext.Provider value={{ top: 20, right: 0, bottom: 20, left: 0 }}>
          <SplitView list={<Text>LIST_PANE</Text>} detail={<Text>DETAIL_PANE</Text>} />
        </SafeAreaInsetsContext.Provider>,
      )
    })
    const textsWide = tree.root.findAllByType(Text).map((n) => n.props.children)
    expect(textsWide).toContain('LIST_PANE')
    expect(textsWide).toContain('DETAIL_PANE')
    const viewsWide = tree.root.findAllByType(View)
    const listContainer = viewsWide.find((v) => StyleSheet.flatten(v.props.style)?.width === 268)
    expect(listContainer).toBeDefined()

    // Same 669 window, but asymmetric right inset shrinks usableWidth to 589 (< 640): collapses to single pane
    act(() => {
      tree.update(
        <SafeAreaInsetsContext.Provider value={{ top: 20, right: 72, bottom: 20, left: 8 }}>
          <SplitView list={<Text>LIST_PANE</Text>} detail={<Text>DETAIL_PANE</Text>} />
        </SafeAreaInsetsContext.Provider>,
      )
    })
    const textsCollapsed = tree.root.findAllByType(Text).map((n) => n.props.children)
    expect(textsCollapsed).not.toContain('LIST_PANE')
    expect(textsCollapsed).toContain('DETAIL_PANE')

    act(() => {
      tree.unmount()
    })
  })

  test('ImageLightboxModal and DeskFirstStepDrillModal apply asymmetric insets and landscape orientations', () => {
    setWindowSize(951, 669)
    const asymInsets: EdgeInsets = { top: 20, right: 8, bottom: 20, left: 96 }

    let lbTree!: renderer.ReactTestRenderer
    act(() => {
      lbTree = renderer.create(
        <SafeAreaInsetsContext.Provider value={asymInsets}>
          <ImageLightboxModal
            visible
            source={{ uri: 'https://edu.executor.life/sample.jpg' }}
            title="几何题原图"
            onClose={jest.fn()}
          />
        </SafeAreaInsetsContext.Provider>,
      )
    })
    const lbModal = lbTree.root.findByType(Modal)
    expect(lbModal.props.supportedOrientations).toEqual(MODAL_SUPPORTED_ORIENTATIONS)
    const lbBackdrop = lbTree.root
      .findAllByType(View)
      .find((v) => {
        const s = StyleSheet.flatten(v.props.style)
        return s?.paddingLeft === 96 && s?.paddingRight === 8
      })
    expect(lbBackdrop).toBeDefined()
    act(() => {
      lbTree.unmount()
    })

    let drillTree!: renderer.ReactTestRenderer
    act(() => {
      drillTree = renderer.create(
        <SafeAreaInsetsContext.Provider value={{ top: 20, right: 72, bottom: 20, left: 8 }}>
          <DeskFirstStepDrillModal
            visible
            authToken="tok"
            onClose={jest.fn()}
            drill={{
              focus_reason: 'aux_line',
              focus_label: '辅助线卡壳',
              source_count: 1,
              real_photo_cards: [
                {
                  mistake_id: 11,
                  log_id: 3,
                  title: '旋转构造全等',
                  topic_tag: '几何辅助线',
                  stuck_reason_label: '辅助线卡壳',
                  question_text: '已知正方形 ABCD',
                  image_url: '/api/mistakes/11/image',
                  first_step_goal: '先标出旋转中心',
                  self_check_clue: '观察公共顶点',
                },
              ],
              drills: [],
            }}
          />
        </SafeAreaInsetsContext.Provider>,
      )
    })
    const drillModal = drillTree.root.findByType(Modal)
    expect(drillModal.props.supportedOrientations).toEqual(MODAL_SUPPORTED_ORIENTATIONS)
    const drillRoot = drillTree.root
      .findAllByType(View)
      .find((v) => {
        const s = StyleSheet.flatten(v.props.style)
        return s?.paddingLeft === 8 && s?.paddingRight === 72
      })
    expect(drillRoot).toBeDefined()
    // usableHeight = 669 - 40 = 629 -> canvasHeight = round(629 * 0.42) = 264
    const canvasBox = drillTree.root
      .findAllByType(View)
      .find((v) => StyleSheet.flatten(v.props.style)?.height === 264)
    expect(canvasBox).toBeDefined()
    act(() => {
      drillTree.unmount()
    })
  })

  test('DeskParkModal preserves user input across live Duo fold -> unfold resize', () => {
    setWindowSize(390, 844)
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <SafeAreaInsetsContext.Provider value={{ top: 59, right: 0, bottom: 34, left: 0 }}>
          <DeskParkModal visible onClose={jest.fn()} onSubmit={jest.fn()} />
        </SafeAreaInsetsContext.Provider>,
      )
    })

    const inputs = tree.root.findAllByType(TextInput)
    act(() => {
      inputs[0].props.onChangeText('已证出两个三角形相似')
      inputs[1].props.onChangeText('不会利用梯形中位线')
    })

    // Simulate live unfolding iPhone Duo into asymmetric landscape 951x669
    act(() => {
      setWindowSize(951, 669)
      tree.update(
        <SafeAreaInsetsContext.Provider value={{ top: 20, right: 8, bottom: 20, left: 96 }}>
          <DeskParkModal visible onClose={jest.fn()} onSubmit={jest.fn()} />
        </SafeAreaInsetsContext.Provider>,
      )
    })

    const inputsAfter = tree.root.findAllByType(TextInput)
    expect(inputsAfter[0].props.value).toBe('已证出两个三角形相似')
    expect(inputsAfter[1].props.value).toBe('不会利用梯形中位线')
    expect(tree.root.findByType(Modal).props.supportedOrientations).toEqual(
      MODAL_SUPPORTED_ORIENTATIONS,
    )
    act(() => {
      tree.unmount()
    })
  })

  test('DeskCameraScreen switches pairing layout to side-by-side on Duo unfolded landscape without losing code input', async () => {
    setWindowSize(390, 844)
    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <SafeAreaInsetsContext.Provider value={{ top: 59, right: 0, bottom: 34, left: 0 }}>
          <DeskCameraScreen navigation={{ goBack: jest.fn() }} />
        </SafeAreaInsetsContext.Provider>,
      )
    })

    const inputBefore = tree.root.findByType(TextInput)
    act(() => {
      inputBefore.props.onChangeText('a1b2c3')
    })
    expect(tree.root.findByType(TextInput).props.value).toBe('A1B2C3')

    // Unfold to Duo landscape 951x669 with asymmetric left safe area
    await act(async () => {
      setWindowSize(951, 669)
      tree.update(
        <SafeAreaInsetsContext.Provider value={{ top: 20, right: 8, bottom: 20, left: 96 }}>
          <DeskCameraScreen navigation={{ goBack: jest.fn() }} />
        </SafeAreaInsetsContext.Provider>,
      )
    })

    // Pairing code survives transition and pairBody switches to horizontal row layout
    expect(tree.root.findByType(TextInput).props.value).toBe('A1B2C3')
    const wideBody = tree.root.findAllByType(View).find((v) => {
      const s = StyleSheet.flatten(v.props.style)
      return s?.flexDirection === 'row' && s?.gap === 12 && s?.paddingRight === 12
    })
    expect(wideBody).toBeDefined()

    act(() => {
      tree.unmount()
    })
  })
})
