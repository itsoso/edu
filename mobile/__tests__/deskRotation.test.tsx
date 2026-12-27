import { afterEach, describe, expect, it, jest } from '@jest/globals'
import React from 'react'
import { Pressable, Text } from 'react-native'
import renderer, { act } from 'react-test-renderer'
import DeskLiveCameraView from '../src/components/DeskLiveCameraView'
import DeskYesterdayReviewCard from '../src/components/DeskYesterdayReviewCard'
import ImageLightboxModal from '../src/components/ImageLightboxModal'
import { api, deskImageSource } from '../src/lib/api'

function extractText(node: renderer.ReactTestInstance): string {
  return node.findAllByType(Text).map((t) => {
    const c = t.props.children
    if (Array.isArray(c)) return c.map((x) => (x == null ? '' : String(x))).join('')
    return c == null ? '' : String(c)
  }).join('')
}

function findPressableWithText(root: renderer.ReactTestInstance, substr: string) {
  const found = root.findAllByType(Pressable).find((p) => extractText(p).includes(substr))
  if (!found) {
    throw new Error(`Pressable containing "${substr}" not found`)
  }
  return found
}

afterEach(() => {
  jest.restoreAllMocks()
})

describe('Desk 画面旋转交互与全屏图旋转', () => {
  it('DeskLiveCameraView 顶栏与底栏均提供清晰的一键左/右旋转按钮', () => {
    jest.spyOn(api, 'getDeskLiveFrameMeta').mockResolvedValue({
      has_live_frame: true,
      live_revision: 12,
      live_view: true,
      camera_connected: true,
      paused: false,
      ended: false,
      rotation: 0,
    })
    const onUpdateSettings = jest.fn()

    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskLiveCameraView
          sessionId="sid_rot_pad"
          authToken="tok"
          cameraConnected
          paused={false}
          cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
          onToggleLiveView={jest.fn()}
          onUpdateCameraSettings={onUpdateSettings}
        />
      )
    })

    act(() => {
      findPressableWithText(tree.root, '🔄 旋转').props.onPress()
      findPressableWithText(tree.root, '↺ 左转').props.onPress()
      findPressableWithText(tree.root, '↻ 右转 0°').props.onPress()
    })

    expect(onUpdateSettings).toHaveBeenNthCalledWith(1, { rotation: 90 }, false)
    expect(onUpdateSettings).toHaveBeenNthCalledWith(2, { rotation: 270 }, false)
    expect(onUpdateSettings).toHaveBeenNthCalledWith(3, { rotation: 90 }, false)
    act(() => tree.unmount())
  })

  it('ImageLightboxModal 支持左转/右转 90° 查看并在切换图片时自动归零', () => {
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <ImageLightboxModal
          visible
          source={{ uri: 'https://edu.executor.life/api/desk/sessions/s1/clean-frame?rev=1' }}
          title="干净原题 (T0)"
          onClose={jest.fn()}
        />
      )
    })

    act(() => {
      findPressableWithText(tree.root, '↻ 右转').props.onPress()
    })
    expect(extractText(tree.root)).toContain('↻ 右转 90°')

    act(() => {
      findPressableWithText(tree.root, '↺ 左转').props.onPress()
      findPressableWithText(tree.root, '↺ 左转').props.onPress()
    })
    expect(extractText(tree.root)).toContain('↻ 右转 270°')

    // 切换新图片源后自动复位 0°
    act(() => {
      tree.update(
        <ImageLightboxModal
          visible
          source={{ uri: 'https://edu.executor.life/api/desk/sessions/s1/clean-frame?rev=2' }}
          title="干净原题 (T0)"
          onClose={jest.fn()}
        />
      )
    })
    expect(extractText(tree.root)).not.toContain('270°')
    act(() => tree.unmount())
  })

  it('deskImageSource 支持 thumb 轻量化参数，且 DeskYesterdayReviewCard 在昨晚记录为空时展示错题本待攻克卡片', () => {
    const thumbSrc = deskImageSource('sid_1', 'draft-frame', 7, 'tok', { thumb: true })
    expect(thumbSrc.uri).toContain('/draft-frame?rev=7&thumb=1')
    const fullSrc = deskImageSource('sid_1', 'draft-frame', 7, 'tok')
    expect(fullSrc.uri).toContain('/draft-frame?rev=7')
    expect(fullSrc.uri).not.toContain('thumb=1')

    const onRedoErrorbook = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskYesterdayReviewCard
          items={[]}
          totalPending={0}
          errorbookSuggestions={[
            { mistake_id: 45, subject: '科学', title: '滑轮组机械效率', reason: '计算错' },
          ]}
          onMarkTransfer={jest.fn()}
          onRedoErrorbook={onRedoErrorbook}
        />
      )
    })

    expect(extractText(tree.root)).toContain('错题本待攻克')
    expect(extractText(tree.root)).toContain('滑轮组机械效率')
    act(() => {
      findPressableWithText(tree.root, '上灯杆重做').props.onPress()
    })
    expect(onRedoErrorbook).toHaveBeenCalledWith(45, 'fading_1')
    act(() => tree.unmount())
  })
})
