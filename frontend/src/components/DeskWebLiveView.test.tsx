import { describe, expect, it, vi, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { api, ApiError } from '../api'
import DeskWebLiveView from './DeskWebLiveView'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('DeskWebLiveView', () => {
  it('stops polling immediately when live-frame meta fails with ApiError(404, session_not_found)', async () => {
    const metaSpy = vi
      .spyOn(api, 'getDeskLiveFrameMeta')
      .mockRejectedValue(new ApiError(404, 'session_not_found'))

    render(
      <DeskWebLiveView
        sessionId="sid-expired"
        cameraConnected
        paused={false}
        cameraSettings={{ live_view: true, zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard' }}
        onToggleLiveView={vi.fn()}
        onUpdateCameraSettings={vi.fn()}
      />
    )

    await waitFor(() => expect(screen.getByText('会话已结束或权限失效')).toBeInTheDocument())
    expect(metaSpy).toHaveBeenCalledTimes(1)
  })

  it('supports prominent header rotate and left/right 90-degree rotation controls', async () => {
    vi.spyOn(api, 'getDeskLiveFrameMeta').mockResolvedValue({
      has_live_frame: true,
      live_revision: 5,
      live_view: true,
      camera_connected: true,
      paused: false,
      ended: false,
      rotation: 0,
    })
    const onUpdateSettings = vi.fn()

    render(
      <DeskWebLiveView
        sessionId="sid-rot"
        cameraConnected
        paused={false}
        cameraSettings={{ live_view: true, zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard' }}
        onToggleLiveView={vi.fn()}
        onUpdateCameraSettings={onUpdateSettings}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: /旋转$/ }))
    expect(onUpdateSettings).toHaveBeenCalledWith({ rotation: 90 }, false)

    fireEvent.click(screen.getByRole('button', { name: /机位微调/ }))
    fireEvent.click(screen.getByRole('button', { name: /左转/ }))
    expect(onUpdateSettings).toHaveBeenCalledWith({ rotation: 270 }, false)

    fireEvent.click(screen.getByRole('button', { name: /右转 0°/ }))
    expect(onUpdateSettings).toHaveBeenCalledWith({ rotation: 90 }, false)
  })
})
