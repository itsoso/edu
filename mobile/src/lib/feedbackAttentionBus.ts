type Listener = (count: number) => void

let currentCount = 0
const listeners = new Set<Listener>()

export function getFeedbackAttentionCount(): number {
  return currentCount
}

export function setFeedbackAttentionCount(count: number): void {
  const safe = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
  if (safe === currentCount) return
  currentCount = safe
  listeners.forEach((fn) => {
    try {
      fn(safe)
    } catch {
      /* ignore listener errors */
    }
  })
}

export function subscribeFeedbackAttention(listener: Listener): () => void {
  listeners.add(listener)
  listener(currentCount)
  return () => {
    listeners.delete(listener)
  }
}
