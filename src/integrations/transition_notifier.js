/**
 * Deduplicates meaningful lifecycle notifications (startup, disconnect,
 * reconnect, resume, permanent failure) so a flapping connection cannot spam
 * the owner. The key defines the transition; the window suppresses repeats.
 */
export function createTransitionNotifier({ notify = async () => false, now = Date.now, windowMs = 60_000 } = {}) {
  const sentAt = new Map()
  return {
    async send(key, text, overrideWindowMs = windowMs) {
      const at = now()
      const previous = sentAt.get(key)
      if (previous != null && at - previous < overrideWindowMs) return false
      // Mark before delivery so concurrent callers cannot double-send.
      sentAt.set(key, at)
      const delivered = await notify(text)
      return Boolean(delivered)
    },
    reset() {
      sentAt.clear()
    },
    size() {
      return sentAt.size
    },
  }
}
