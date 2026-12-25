export interface HydrationFailureInput {
  /** Hydrate request failed outright (SDK hydrationPromise rejected). */
  hydrationFailed: boolean
  /** Hydrate still in flight (one-time state fetch). */
  isHydrating: boolean
  hasMessages: boolean
  isStreaming: boolean
  /**
   * Last user message preview from thread metadata: proof the thread has
   * conversation history even when the transcript did not hydrate.
   */
  lastUserMessage?: string | null
}

/**
 * The empty state is untrustworthy when the thread demonstrably had
 * messages: a failed hydrate, or a settled empty stream on a thread whose
 * metadata records a prior user message (stale client stream after a run
 * the page never saw finish). Both must surface the "did not load" hint
 * instead of "no messages yet".
 */
export function shouldShowHydrationFailure(
  input: HydrationFailureInput
): boolean {
  const {
    hydrationFailed,
    isHydrating,
    hasMessages,
    isStreaming,
    lastUserMessage,
  } = input
  if (isHydrating || hasMessages || isStreaming) return false
  if (hydrationFailed) return true
  return (
    typeof lastUserMessage === "string" && lastUserMessage.trim() !== ""
  )
}
