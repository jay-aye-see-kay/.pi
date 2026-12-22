const STEP = 100_000
const NEAR_FULL = 0.85

/** Says when to remind: each time usage passes another 100k tokens, and once at 85% of the window. */
export function createReminder() {
  let peak = 0
  let isFalling = false
  let hasWarned = false

  return (tokens: number, window: number): string | undefined => {
    const fraction = tokens / window
    // Re-arm after a real reduction, without announcing milestones on the way down.
    if (tokens > peak) isFalling = false
    if (isFalling || peak - tokens >= Math.min(STEP, 0.15 * window)) {
      isFalling = true
      peak = tokens
      hasWarned = fraction >= NEAR_FULL
      return undefined
    }
    const hasCrossed = Math.floor(tokens / STEP) > Math.floor(peak / STEP)
    const isNearFull = fraction >= NEAR_FULL
    peak = Math.max(peak, tokens)
    if (!hasCrossed && (!isNearFull || hasWarned)) return undefined
    hasWarned ||= isNearFull

    return [
      `Context: ~${Math.round(tokens / 1000)}k of ${Math.round(window / 1000)}k tokens (${Math.round(fraction * 100)}%).`,
      'Prioritise finishing the task. No action required.',
      isNearFull ? 'Near capacity: consider a substantial edit with context_get and context_update at a natural break, before auto-compaction.'
        : tokens >= 300_000 ? 'Consider an edit with context_get and context_update if replanning or changing direction.' : '',
      'Small edits invalidate the prompt cache.',
    ].filter(Boolean).join(' ')
  }
}
