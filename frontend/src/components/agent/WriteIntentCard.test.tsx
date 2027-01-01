import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import WriteIntentCard from './WriteIntentCard'
import { api, type WriteIntentCardData } from '../../api'

describe('WriteIntentCard', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('shows structured payload chips and handles 410 expiry gracefully', async () => {
    vi.spyOn(api, 'confirmWriteIntent').mockRejectedValue(new Error('HTTP 410 intent_expired'))
    const card: WriteIntentCardData = {
      card_type: 'write_intent',
      intent_id: 'wi_test_1',
      action_type: 'add_mistake',
      summary: '将这道二次函数题收入数学错题本',
      payload: {
        subject: '数学',
        knowledge_point: '二次函数顶点式',
        reason: '审题漏',
      },
      status: 'pending',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    }

    render(<WriteIntentCard card={card} />)
    expect(screen.getByText('数学')).toBeInTheDocument()
    expect(screen.getByText('二次函数顶点式')).toBeInTheDocument()
    expect(screen.getByText('错因：审题漏')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '确认执行' }))
    await waitFor(() => expect(screen.getByText('已过期')).toBeInTheDocument())
    expect(screen.getByText(/超过 10 分钟有效期/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '确认执行' })).not.toBeInTheDocument()
  })

  it('renders already-expired cards as expired immediately without action buttons', () => {
    const expiredCard: WriteIntentCardData = {
      card_type: 'write_intent',
      intent_id: 'wi_expired_1',
      action_type: 'checkin_task',
      summary: '完成今晚数学打卡',
      payload: { checkin_date: '2026-01-01' },
      status: 'pending',
      expires_at: '2020-01-01T00:00:00Z',
    }
    render(<WriteIntentCard card={expiredCard} />)
    expect(screen.getByText('已过期')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '确认执行' })).not.toBeInTheDocument()
  })
})
