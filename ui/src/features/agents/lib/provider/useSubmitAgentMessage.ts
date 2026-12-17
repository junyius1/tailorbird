import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useStreamContext as useAgentThreadStream } from "@langchain/react"

import type { SendAgentMessageVariables } from "@/features/agents/lib/queries"
import type { AgentThread } from "@/features/agents/lib/types"
import { AgentsApiError, agentsApi } from "@/features/agents/lib/api"
import {
  agentThreadKeys,
  setAgentThreadStatus,
} from "@/features/agents/lib/queries"

/**
 * Construct the message content for the LangGraph run.
 *
 * @param vars - The variables for the message.
 * @returns The message content.
 */
function messageContent(vars: SendAgentMessageVariables) {
  const text = vars.content.trim()
  const imageBlocks =
    vars.images?.map((image) => ({
      type: "image",
      base64: image.base64,
      mime_type: image.mimeType,
      ...(image.fileName ? { file_name: image.fileName } : {}),
    })) ?? []
  return [...imageBlocks, ...(text ? [{ type: "text", text }] : [])]
}

function appendQueuedMessage(
  thread: AgentThread,
  vars: SendAgentMessageVariables,
  id: string,
  createdAt: number
): AgentThread {
  return {
    ...thread,
    queuedMessages: [
      ...(thread.queuedMessages ?? []),
      {
        id,
        content: vars.content.trim(),
        images: vars.images,
        createdAt,
      },
    ],
  }
}

/**
 * User-initiated sends from the prompt bar. Prefer this over calling `stream.submit`
 * directly so cache updates and the busy-thread queue path stay consistent.
 *
 * Every send probes the dashboard `/messages` endpoint first, because it is the
 * single source of truth for "subtask or new task": it answers 200 only when a
 * live run actually exists on the server (thread busy AND a pending/running
 * run), so the decision never depends on the client's `stream.isLoading` flag.
 *
 * - 200: the message is queued in the thread store and `check_message_queue`
 *   injects it into the *current* run before the next model call — the mid-run
 *   follow-up path shared with Slack, Linear, and GitHub webhooks. The
 *   "Queued next" bubble is shown once the probe confirms the accept.
 * - 409: no live run. Either the thread is idle, or `stream.isLoading` is
 *   stale — the SDK seeds it `true` at hydration whenever the checkpoint still
 *   has a pending `next` node (a run interrupted mid-call) and only a terminal
 *   lifecycle event clears it, which this browser never receives when the run
 *   died server-side. Trusting that flag queued the message into a run that no
 *   longer exists — the "new input becomes a subtask of the unfinished task"
 *   bug. Start a fresh run with the message as a new task instead.
 *
 * The "Queued next" bubble is only shown after a 200, never before the probe
 * resolves, so an idle or stale send never flashes a bubble that a fresh run
 * then supersedes (the probe is a local round trip, so the delay is
 * imperceptible).
 *
 * @param threadId - The ID of the thread to submit the message to.
 * @returns The mutation object.
 */
export function useSubmitAgentMessage(threadId: string) {
  const queryClient = useQueryClient()
  const stream = useAgentThreadStream()

  return useMutation({
    mutationFn: async (vars: SendAgentMessageVariables) => {
      const queuedAt = Date.now()
      const queuedId = `queued-${queuedAt}-${Math.random().toString(36).slice(2)}`
      const showQueued = () =>
        queryClient.setQueryData<AgentThread>(
          agentThreadKeys.detail(threadId),
          (prev) =>
            prev ? appendQueuedMessage(prev, vars, queuedId, queuedAt) : prev
        )
      try {
        await agentsApi.queueMessage(threadId, {
          content: vars.content,
          images: vars.images,
          model_id: vars.model_id,
          effort: vars.effort,
          plan_mode: vars.plan_mode,
        })
        // 200: a live run accepted the message as a follow-up (subtask).
        showQueued()
        return
      } catch (error) {
        if (!(error instanceof AgentsApiError) || error.status !== 409) {
          throw error
        }
        // 409: no live run on the server (idle thread, or a stale client
        // loading flag from a run that died without a terminal event). The
        // message was NOT queued — start it as a new task.
        const configurable: Record<string, unknown> = {}
        if (vars.model_id && vars.effort) {
          configurable.agent_model_id = vars.model_id
          configurable.agent_effort = vars.effort
        }
        if (vars.plan_mode) {
          configurable.plan_mode = true
        }
        if (vars.sandbox_type) {
          configurable.sandbox_type = vars.sandbox_type
        }
        const config =
          Object.keys(configurable).length > 0 ? { configurable } : undefined

        // Don't await: `stream.submit` resolves only when the run *finishes*, so
        // awaiting would keep the mutation `isPending` (and the prompt bar
        // disabled) for the entire run, blocking the user from queueing a
        // follow-up while it streams.
        void stream
          .submit(
            { messages: [{ type: "human", content: messageContent(vars) }] },
            { config }
          )
          .catch(() => {
            // The run failed to start (e.g. expired OAuth token → 401, or a
            // 409 active-run race), but `onSuccess` already optimistically set
            // `status: "running"`. Surface the failure and clear the busy state
            // instead of leaving the thread falsely running.
            setAgentThreadStatus(queryClient, threadId, "error")
          })
        return
      }
    },
    onSuccess: () => {
      setAgentThreadStatus(queryClient, threadId, "running")
    },
  })
}
