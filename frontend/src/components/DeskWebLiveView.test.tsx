import { describe, expect, it, vi, afterEach } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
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
})
