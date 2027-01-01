import { afterEach, describe, expect, it } from '@jest/globals'
import {
  getFeedbackAttentionCount,
  setFeedbackAttentionCount,
  subscribeFeedbackAttention,
} from '../src/lib/feedbackAttentionBus'

describe('feedbackAttentionBus', () => {
  afterEach(() => {
    setFeedbackAttentionCount(0)
  })

  it('notifies subscribers immediately and on updates, clamping invalid values to 0', () => {
    const seen: number[] = []
    const unsub = subscribeFeedbackAttention((n) => seen.push(n))
    expect(seen).toEqual([0])

    setFeedbackAttentionCount(2)
    expect(getFeedbackAttentionCount()).toBe(2)
    expect(seen).toEqual([0, 2])

    // 相同值不重复广播
    setFeedbackAttentionCount(2)
    expect(seen).toEqual([0, 2])

    // 负数或 NaN 归零
    setFeedbackAttentionCount(-3)
    expect(getFeedbackAttentionCount()).toBe(0)
    expect(seen).toEqual([0, 2, 0])

    unsub()
    setFeedbackAttentionCount(5)
    expect(seen).toEqual([0, 2, 0])
  })
})
