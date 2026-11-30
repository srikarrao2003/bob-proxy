import { Plugin } from "@opencode/plugin"

/**
 * bob-context-prune
 *
 * Chat-completions is stateless: every model call re-sends the whole session.
 * This plugin shortens the outgoing request just before dispatch, without
 * changing the persisted session:
 *
 *   - old tool results are replaced with a short stub,
 *   - old reasoning parts are dropped,
 *   - old images/attachments are replaced with a text note,
 *   - every tool result is capped at a maximum size.
 *
 * Recent messages are left untouched. Only the `bob` provider is affected.
 *
 * Tunables (environment variables, read once when the plugin loads):
 *   BOB_PRUNE_KEEP_MESSAGES   trailing messages kept intact      (default 10)
 *   BOB_PRUNE_OLD_TOOL_CHARS  max chars for older tool results    (default 2000)
 *   BOB_PRUNE_TOOL_CHARS      max chars for any tool result       (default 30000)
 *   BOB_PRUNE_DROP_REASONING  "0" to keep old reasoning           (default "1")
 *   BOB_PRUNE_DROP_MEDIA      "0" to keep old attachments         (default "1")
 *   BOB_PRUNE_DEBUG           "1" to log savings to stderr        (default "0")
 *   BOB_PRUNE_PROVIDER        provider to prune                    (default "bob")
 */

const envInt = (name: string, fallback: number): number => {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

const envFlag = (name: string, fallback: boolean): boolean => {
  const value = process.env[name]
  if (value == null || value === "") return fallback
  return !["0", "false", "no", "off"].includes(value.toLowerCase())
}

const KEEP_MESSAGES = envInt("BOB_PRUNE_KEEP_MESSAGES", 10)
const OLD_TOOL_CHARS = envInt("BOB_PRUNE_OLD_TOOL_CHARS", 2000)
const TOOL_CHARS = envInt("BOB_PRUNE_TOOL_CHARS", 30000)
const DROP_REASONING = envFlag("BOB_PRUNE_DROP_REASONING", true)
const DROP_MEDIA = envFlag("BOB_PRUNE_DROP_MEDIA", true)
const DEBUG = envFlag("BOB_PRUNE_DEBUG", false)
const PROVIDER = process.env.BOB_PRUNE_PROVIDER || "bob"

type AnyPart = Record<string, any>
type AnyMessage = Record<string, any>

function stub(text: string, limit: number, kind: string): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n\n[${kind} pruned: ${text.length - limit} of ${text.length} chars removed to reduce context; re-run the tool if needed]`
}

/** Shrink one `tool-result` value, keeping its type so the provider still accepts it. */
function pruneResult(result: any, limit: number): any {
  if (!result || typeof result !== "object") return result

  switch (result.type) {
    case "text":
    case "error": {
      if (typeof result.value !== "string") return result
      const kind = result.type === "error" ? "tool error" : "tool output"
      return { ...result, value: stub(result.value, limit, kind) }
    }

    case "json": {
      let json: string
      try {
        json = JSON.stringify(result.value)
      } catch {
        return result
      }
      if (json.length <= limit) return result
      return {
        ...result,
        value: {
          pruned: true,
          original_chars: json.length,
          note: "Tool output pruned to reduce context; re-run the tool if you need it.",
        },
      }
    }

    case "content": {
      if (!Array.isArray(result.value)) return result
      let size: number
      try {
        size = JSON.stringify(result.value).length
      } catch {
        return result
      }
      if (size <= limit) return result
      return {
        ...result,
        value: [
          {
            type: "text",
            text: `[tool output pruned: ${size} chars removed to reduce context; re-run the tool if needed]`,
          },
        ],
      }
    }

    default:
      return result
  }
}

function pruneToolMessage(message: AnyMessage, limit: number): void {
  if (!Array.isArray(message.content)) {
    if (typeof message.content === "string") {
      message.content = stub(message.content, limit, "tool output")
    }
    return
  }

  for (const part of message.content as AnyPart[]) {
    if (!part || typeof part !== "object") continue
    if (part.type !== "tool-result") continue

    if (part.result) part.result = pruneResult(part.result, limit)

    // AI SDK shape fallback, in case a future version uses `output`.
    if (part.output) {
      if (typeof part.output === "string") {
        part.output = stub(part.output, limit, "tool output")
      } else if (part.output.type === "text" && typeof part.output.value === "string") {
        part.output.value = stub(part.output.value, limit, "tool output")
      }
    }
  }
}

function dropReasoning(message: AnyMessage): void {
  if (!Array.isArray(message.content)) return
  message.content = (message.content as AnyPart[]).filter((part) => part?.type !== "reasoning")
}

function dropMedia(message: AnyMessage): void {
  if (!Array.isArray(message.content)) return
  message.content = (message.content as AnyPart[]).map((part) =>
    part?.type === "media" ? { type: "text", text: "[attachment pruned to reduce context]" } : part,
  )
}

function estimateChars(message: AnyMessage): number {
  try {
    return JSON.stringify(message.content)?.length ?? 0
  } catch {
    return 0
  }
}

export default Plugin.define({
  id: "bob-context-prune",
  async setup(ctx) {
    await ctx.session.hook("context", (event) => {
      if (event.model?.providerID !== PROVIDER) return

      const messages = event.messages as AnyMessage[]
      const cutoff = Math.max(0, messages.length - KEEP_MESSAGES)

      let before = 0
      let after = 0

      for (let index = 0; index < messages.length; index++) {
        const message = messages[index]
        const old = index < cutoff

        if (message.role === "tool") {
          before += estimateChars(message)
          pruneToolMessage(message, old ? OLD_TOOL_CHARS : TOOL_CHARS)
          after += estimateChars(message)
          continue
        }

        if (!old) continue
        if (message.role === "assistant" && DROP_REASONING) dropReasoning(message)
        if (DROP_MEDIA && (message.role === "user" || message.role === "assistant")) dropMedia(message)
      }

      if (DEBUG) {
        console.error(
          `[bob-prune] messages=${messages.length} cutoff=${cutoff} tool_chars=${before}->${after} saved=${before - after}`,
        )
      }
    })
  },
})
