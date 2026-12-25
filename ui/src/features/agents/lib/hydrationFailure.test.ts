import { describe, expect, it } from "vitest"

import { shouldShowHydrationFailure } from "./hydrationFailure"

const base = {
  hydrationFailed: false,
  isHydrating: false,
  hasMessages: false,
  isStreaming: false,
  lastUserMessage: null as string | null | undefined,
}

describe("shouldShowHydrationFailure", () => {
  it("shows the hint when the hydrate request failed", () => {
    expect(
      shouldShowHydrationFailure({ ...base, hydrationFailed: true })
    ).toBe(true)
  })

  it("shows the hint for a settled empty stream on a thread with prior history", () => {
    expect(
      shouldShowHydrationFailure({
        ...base,
        lastUserMessage: "看看这个目录的源码",
      })
    ).toBe(true)
  })

  it("keeps the empty state for a genuinely fresh thread", () => {
    expect(shouldShowHydrationFailure(base)).toBe(false)
  })

  it("keeps the empty state when the thread's last message is blank", () => {
    expect(
      shouldShowHydrationFailure({ ...base, lastUserMessage: "   " })
    ).toBe(false)
  })

  it("never overrides live or in-flight streams", () => {
    expect(
      shouldShowHydrationFailure({
        ...base,
        isStreaming: true,
        lastUserMessage: "hi",
      })
    ).toBe(false)
    expect(
      shouldShowHydrationFailure({
        ...base,
        isHydrating: true,
        hydrationFailed: true,
        lastUserMessage: "hi",
      })
    ).toBe(false)
  })
})
