import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import React from 'react'
import renderer, { act } from 'react-test-renderer'
import AsyncStorage from '@react-native-async-storage/async-storage'
import DeskLiveCameraView from '../src/components/DeskLiveCameraView'
import DeskCameraPairingPanel from '../src/components/DeskCameraPairingPanel'
import {
  clearDeskDeviceRole,
  DESK_EXPOSURE_BIAS,
  loadDeskDeviceRole,
  nextDeskExposure,
  normalizeDeskExposure,
  saveDeskDeviceRole,
} from '../src/lib/deskDeviceRole'
import { isDeskSessionVisuallyEqual } from '../src/lib/deskPacing'
import { api, DeskSessionState } from '../src/lib/api'

function findByText(root: renderer.ReactTestInstance, text: string) {
  return root.findAll((node) => {
    if (String(node.type) !== 'Text') return false
    const children = node.props?.children
    if (typeof children === 'string') return children.includes(text)
    if (Array.isArray(children)) return children.join('').includes(text)
    return false
  })
}

function findPressableWithText(root: renderer.ReactTestInstance, text: string) {
  return root.find((node) => {
    if (typeof node.props?.onPress !== 'function') return false
    return findByText(node, text).length > 0
  })
}

function makeSession(overrides?: Partial<DeskSessionState>): DeskSessionState {
  return {
    session_id: 's_v32',
    experiment_mode: 'B_vision',
    default_subject: '数学',
    sleep_guard_enabled: true,
    sleep_guard_hour: 22,
    sleep_guard_active: false,
    slip_sentinel_enabled: true,
    pair_code: 'AB34CD',
    pair_code_expires_in: 600,
    camera_connected: true,
    camera_client: 'android-app',
    camera_last_seen_age_sec: 2,
    camera_settings: {
      zoom: 1,
      rotation: 0,
      dim_screen: false,
      exposure: 'standard',
      live_view: false,
    },
    has_live_frame: false,
    live_revision: 0,
    paused: false,
    occluded: false,
    ended: false,
    problem: null,
    ...overrides,
  }
}

describe('Build 32 双角色持久化、实时画面窗与硬件摄像头桥接指引', () => {
  beforeEach(async () => {
    await AsyncStorage.clear()
    jest.restoreAllMocks()
  })

  it('deskDeviceRole 正确持久化摄像头/观测台角色并支持一键重置，曝光循环符合预期', async () => {
    expect(await loadDeskDeviceRole()).toBeNull()
    expect(await saveDeskDeviceRole('camera')).toBe(true)
    expect(await loadDeskDeviceRole()).toBe('camera')
    expect(await saveDeskDeviceRole('observatory')).toBe(true)
    expect(await loadDeskDeviceRole()).toBe('observatory')
    expect(await clearDeskDeviceRole()).toBe(true)
    expect(await loadDeskDeviceRole()).toBeNull()

    expect(normalizeDeskExposure('anti_glare')).toBe('anti_glare')
    expect(normalizeDeskExposure('unknown')).toBe('standard')
    expect(nextDeskExposure('standard')).toBe('anti_glare')
    expect(nextDeskExposure('anti_glare')).toBe('bright')
    expect(nextDeskExposure('bright')).toBe('standard')
    expect(DESK_EXPOSURE_BIAS.anti_glare).toBeLessThan(DESK_EXPOSURE_BIAS.standard)
    expect(DESK_EXPOSURE_BIAS.bright).toBeGreaterThan(DESK_EXPOSURE_BIAS.standard)
  })

  it('DeskLiveCameraView 遇到 404 会话失效时立即提示并停止继续轮询', async () => {
    const err404 = Object.assign(new Error('session_not_found'), { status: 404 })
    const spy = jest.spyOn(api, 'getDeskLiveFrameMeta').mockRejectedValue(err404)
    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <DeskLiveCameraView
          sessionId="s_gone"
          authToken="tok"
          cameraConnected
          paused={false}
          cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
          onToggleLiveView={jest.fn()}
          onUpdateCameraSettings={jest.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(findByText(tree.root, '会话已结束或权限失效').length).toBeGreaterThan(0)
    act(() => tree.unmount())
  })

  it('isDeskSessionVisuallyEqual 感知 live_view/exposure/has_live_frame 变化，且不因 live_revision 抖动整页重绘', () => {
    const base = makeSession()
    const revTickOnly = makeSession({ live_revision: 15 })
    expect(isDeskSessionVisuallyEqual(base, revTickOnly)).toBe(true)

    const liveOn = makeSession({
      camera_settings: { ...base.camera_settings!, live_view: true },
    })
    expect(isDeskSessionVisuallyEqual(base, liveOn)).toBe(false)

    const expChanged = makeSession({
      camera_settings: { ...base.camera_settings!, exposure: 'anti_glare' },
    })
    expect(isDeskSessionVisuallyEqual(base, expChanged)).toBe(false)

    const liveReady = makeSession({ has_live_frame: true })
    expect(isDeskSessionVisuallyEqual(base, liveReady)).toBe(false)
  })

  it('DeskLiveCameraView 折叠态展示专注隐屏，展开态支持变焦/曝光/定格与一键隐屏', () => {
    jest.spyOn(api, 'getDeskLiveFrameMeta').mockResolvedValue({
      has_live_frame: false,
      live_revision: 0,
      live_view: true,
      camera_connected: true,
      paused: false,
      ended: false,
    })
    const onToggleLiveView = jest.fn()
    const onUpdateSettings = jest.fn()
    const onCaptureClean = jest.fn()

    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskLiveCameraView
          sessionId="s_v32"
          authToken="tok"
          cameraConnected
          paused={false}
          cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: false }}
          onToggleLiveView={onToggleLiveView}
          onUpdateCameraSettings={onUpdateSettings}
          onCaptureClean={onCaptureClean}
        />
      )
    })

    expect(findByText(tree.root, '专注隐屏中').length).toBeGreaterThan(0)
    act(() => {
      findPressableWithText(tree.root, '实时画面').props.onPress()
    })
    expect(onToggleLiveView).toHaveBeenCalledWith(true)

    act(() => {
      tree.update(
        <DeskLiveCameraView
          sessionId="s_v32"
          authToken="tok"
          cameraConnected
          paused={false}
          cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
          onToggleLiveView={onToggleLiveView}
          onUpdateCameraSettings={onUpdateSettings}
          onCaptureClean={onCaptureClean}
        />
      )
    })

    act(() => {
      findPressableWithText(tree.root, '1.5×').props.onPress()
      findPressableWithText(tree.root, '标准').props.onPress()
      findPressableWithText(tree.root, '定格原题').props.onPress()
      findPressableWithText(tree.root, '专注隐屏').props.onPress()
    })

    expect(onUpdateSettings).toHaveBeenCalledWith({ zoom: 1.5 }, false)
    expect(onUpdateSettings).toHaveBeenCalledWith({ exposure: 'anti_glare' }, false)
    expect(onCaptureClean).toHaveBeenCalledTimes(1)
    expect(onToggleLiveView).toHaveBeenCalledWith(false)
    act(() => tree.unmount())
  })

  it('DeskCameraPairingPanel 未连相机时可展开 USB/RTSP 独立硬件摄像头配对命令', () => {
    const sess = makeSession({ camera_connected: false, pair_code: 'XY98ZW' })
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskCameraPairingPanel
          isTablet={false}
          session={sess}
          config={null}
          pairUrl="https://edu.executor.life/desk?code=XY98ZW"
          trustedCameras={[]}
          remoteShutterBusy={false}
          onOpenSession={jest.fn()}
          onCapturePreview={jest.fn()}
          onUpdateCameraSettings={jest.fn()}
          onRefreshPairCode={jest.fn()}
          onRevokeTrustedCamera={jest.fn()}
        />
      )
    })

    expect(findByText(tree.root, 'desk_cam_bridge.py').length).toBe(0)
    act(() => {
      findPressableWithText(tree.root, 'USB/RTSP').props.onPress()
    })
    expect(findByText(tree.root, 'desk_cam_bridge.py').length).toBeGreaterThan(0)
    expect(findByText(tree.root, 'XY98ZW').length).toBeGreaterThan(0)
    act(() => tree.unmount())
  })
})
