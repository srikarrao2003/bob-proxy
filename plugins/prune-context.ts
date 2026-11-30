import { Plugin } from "@opencode/plugin"

const envInt = (name: string, fallback: number): number => {
  const value = process.env[name]
  if (value == null || value.trim() === "") return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback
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

type AnyPart = Record<string, unknown> & { type?: string }
type AnyMessage = Record<string, unknown> & { role?: string; content?: unknown }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function serializedLength(value: unknown): number {
  return JSON.stringify(value)?.length ?? 0
}

function stub(text: string, limit: number, kind: string): string {
  if (text.length <= limit) return text
  const marker = `\n\n[${kind} pruned]`
  if (limit <= marker.length) return text.slice(0, limit)
  return `${text.slice(0, limit - marker.length)}${marker}`
}

function pruneResult(value: unknown, limit: number): unknown {
  if (typeof value === "string") return stub(value, limit, "tool output")
  if (!isRecord(value)) return value

  switch (value.type) {
    case "text":
    case "error":
      if (typeof value.value !== "string") return value
      return {
        ...value,
        value: stub(value.value, limit, value.type === "error" ? "tool error" : "tool output"),
      }

    case "json": {
      const size = serializedLength(value.value)
      if (size <= limit) return value
      return {
        ...value,
        value: {
          pruned: true,
          original_chars: size,
          note: "Tool output pruned to reduce context; re-run the tool if you need it.",
        },
      }
    }

    case "content": {
      if (!Array.isArray(value.value)) return value
      const size = serializedLength(value.value)
      if (size <= limit) return value
      return {
        ...value,
        value: [
          {
            type: "text",
            text: stub(
              `[tool output pruned: ${size} chars removed to reduce context; re-run the tool if needed]`,
              limit,
              "tool output",
            ),
          },
        ],
      }
    }

    default:
      return value
  }
}

function pruneToolMessage(message: AnyMessage, limit: number): void {
  if (typeof message.content === "string") {
    if (message.role === "tool") message.content = stub(message.content, limit, "tool output")
    return
  }

  if (!Array.isArray(message.content)) return

  for (const item of message.content) {
    if (!isRecord(item) || item.type !== "tool-result") continue
    const part = item as AnyPart
    if ("result" in part) part.result = pruneResult(part.result, limit)
    if ("output" in part) part.output = pruneResult(part.output, limit)
  }
}

function dropReasoning(message: AnyMessage): void {
  if (!Array.isArray(message.content)) return
  message.content = message.content.filter((part) => !isRecord(part) || part.type !== "reasoning")
}

function dropMedia(message: AnyMessage): void {
  if (!Array.isArray(message.content)) return
  message.content = message.content.map((part) =>
    isRecord(part) && part.type === "media"
      ? { type: "text", text: "[attachment pruned to reduce context]" }
      : part,
  )
}

export default Plugin.define({
  id: "bob-context-prune",
  async setup(ctx) {
    await ctx.session.hook("context", (event) => {
      if (event.model?.providerID !== PROVIDER) return

      // The context hook may receive objects backed by session history. Only edit a
      // request-local copy so pruning never compounds across later turns.
      const messages = structuredClone(event.messages) as AnyMessage[]
      event.messages = messages as typeof event.messages
      const cutoff = Math.max(0, messages.length - KEEP_MESSAGES)

      let before = 0
      let after = 0

      for (let index = 0; index < messages.length; index++) {
        const message = messages[index]
        if (!message) continue
        const old = index < cutoff

        before += serializedLength(message.content)
        pruneToolMessage(message, old ? OLD_TOOL_CHARS : TOOL_CHARS)

        if (old) {
          if (message.role === "assistant" && DROP_REASONING) dropReasoning(message)
          if (DROP_MEDIA && (message.role === "user" || message.role === "assistant")) {
            dropMedia(message)
          }
        }
        after += serializedLength(message.content)
      }

      if (DEBUG) {
        console.error(
          `[bob-prune] messages=${messages.length} cutoff=${cutoff} content_chars=${before}->${after}`,
        )
      }
    })
  },
})
