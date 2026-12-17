/** @vitest-environment jsdom */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { useSubmitAgentMessage } from "./useSubmitAgentMessage"
import type { AgentThread } from "@/features/agents/lib/types"
import type { SidebarThreads } from "@/features/agents/lib/api"
import { AgentsApiError } from "@/features/agents/lib/api"
import { agentThreadKeys } from "@/features/agents/lib/queries"

const stream = {
  isLoading: false,
  submit: vi.fn(() => Promise.resolve(undefined)),
}

vi.mock("@langchain/react", () => ({
  useStreamContext: () => stream,
}))

const queueMessage = vi.fn()

vi.mock("@/features/agents/lib/api", () => ({
  agentsApi: { queueMessage: () => queueMessage() },
  AgentsApiError: class extends Error {
    constructor(
      public readonly status: number,
      message: string
    ) {
      super(message)
    }
  },
}))

const THREAD_ID = "thread-1"

function setup() {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  })
  const thread = {
    id: THREAD_ID,
    status: "idle",
    messages: [],
  } as unknown as AgentThread
  client.setQueryData(agentThreadKeys.detail(THREAD_ID), thread)
  client.setQueryData<SidebarThreads>(
    agentThreadKeys.sidebar({
      activeLimit: 50,
      resolvedLimit: 20,
      includeAutomations: false,
    }),
    {
      active: { items: [thread], limit: 50, hasMore: false },
      resolved: { items: [], limit: 20, hasMore: false },
    }
  )
  const queuedCounts: Array<number> = []
  client.getQueryCache().subscribe(() => {
    const current = client.getQueryData<AgentThread>(
      agentThreadKeys.detail(THREAD_ID)
    )
    queuedCounts.push(current?.queuedMessages?.length ?? 0)
  })
  const { result } = renderHook(() => useSubmitAgentMessage(THREAD_ID), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })
  return { client, queuedCounts, result }
}

function queuedMessages(client: QueryClient) {
  return client.getQueryData<AgentThread>(agentThreadKeys.detail(THREAD_ID))
    ?.queuedMessages
}

function sidebarStatus(client: QueryClient) {
  return client.getQueriesData<SidebarThreads>({
    queryKey: ["agent-threads", "lists", "sidebar"],
  })[0]?.[1]?.active.items[0]?.status
}

beforeEach(() => {
  stream.isLoading = false
  stream.submit.mockClear()
  queueMessage.mockReset()
  queueMessage.mockResolvedValue(undefined)
})

describe("useSubmitAgentMessage", () => {
  it("never flashes a queued bubble when the send starts a new run", async () => {
    queueMessage.mockRejectedValueOnce(new AgentsApiError(409, "no active run"))
    const { client, queuedCounts, result } = setup()

    await result.current.mutateAsync({ content: "hi", images: [] })

    await waitFor(() => expect(stream.submit).toHaveBeenCalled())
    expect(sidebarStatus(client)).toBe("running")
    expect(queuedCounts.every((count) => count === 0)).toBe(true)
  })

  it("shows the queued bubble once a run this client never joined accepts it", async () => {
    const { client, result } = setup()

    await result.current.mutateAsync({ content: "hi", images: [] })

    expect(queuedMessages(client)).toHaveLength(1)
    expect(stream.submit).not.toHaveBeenCalled()
  })

  it("shows the queued bubble after the live run accepts it while this client streams", async () => {
    stream.isLoading = true
    let acceptQueue: () => void = () => {}
    queueMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          acceptQueue = () => resolve(undefined)
        })
    )
    const { client, result } = setup()

    result.current.mutate({ content: "hi", images: [] })
    // Wait until the probe is in flight, then let it resolve with an accept.
    await waitFor(() => expect(queueMessage).toHaveBeenCalledTimes(1))
    acceptQueue()
    // The bubble is revealed once the probe confirms the accept.
    await waitFor(() => expect(queuedMessages(client)).toHaveLength(1), {
      timeout: 2000,
    })
  })

  it("starts a fresh task when the client flag is stale and the server has no live run", async () => {
    stream.isLoading = true
    queueMessage.mockRejectedValueOnce(new AgentsApiError(409, "no active run"))
    const { client, queuedCounts, result } = setup()

    await result.current.mutateAsync({ content: "new task", images: [] })

    await waitFor(() => expect(stream.submit).toHaveBeenCalled())
    expect(stream.submit).toHaveBeenCalledTimes(1)
    // The message is dispatched as the input of a fresh run (a new task),
    // with an empty configurable override (no model/effort/plan/sandbox set).
    expect(stream.submit).toHaveBeenCalledWith(
      {
        messages: [
          { type: "human", content: [{ type: "text", text: "new task" }] },
        ],
      },
      { config: undefined }
    )
    // No "Queued next" bubble ever appears: the message became a new task,
    // not a subtask of the (nonexistent) live run.
    expect(queuedMessages(client)).toBeUndefined()
    expect(queuedCounts.every((count) => count === 0)).toBe(true)
  })
})
