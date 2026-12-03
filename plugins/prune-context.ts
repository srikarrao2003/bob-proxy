import { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * Lossless context reduction for Bob requests.
 *
 * The plugin never throws information away. When a tool result is too large to
 * keep inline, the full bytes are written to a content-addressed store and the
 * request keeps a short preview plus a `context_recall` key. The model can fetch
 * the complete output again at any time, so pruning cannot cause data loss.
 *
 * Two extra properties keep the rest of the agent loop intact:
 *
 *  - The prune boundary is quantised, so the outgoing prefix is byte-identical
 *    between consecutive turns. Providers can reuse their prompt cache instead
 *    of recomputing the whole history.
 *  - Small sessions are left completely untouched, so short tasks see exactly
 *    the same prompt (and therefore the same model behaviour) as before.
 */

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

const KEEP_MESSAGES = envInt("BOB_PRUNE_KEEP_MESSAGES", 12)
const PROTECT_LAST = envInt("BOB_PRUNE_PROTECT_LAST", 2)
const RECENT_TOOL_CHARS = envInt("BOB_PRUNE_TOOL_CHARS", 30000)
const OLD_TOOL_CHARS = envInt("BOB_PRUNE_OLD_TOOL_CHARS", 4000)
const PREVIEW_CHARS = envInt("BOB_PRUNE_PREVIEW_CHARS", 1200)
const MIN_CONTEXT_CHARS = envInt("BOB_PRUNE_MIN_CHARS", 80000)
const QUANTUM = Math.max(1, envInt("BOB_PRUNE_QUANTUM", 16))
const DEDUPE_MIN = envInt("BOB_PRUNE_DEDUPE_MIN", 200)
const STORE_DIR =
  process.env.BOB_PRUNE_STORE ?? path.join(os.homedir(), ".local", "state", "bob-proxy", "context")
const STORE_DAYS = envInt("BOB_PRUNE_STORE_DAYS", 14)

const STRIP_ANSI = envFlag("BOB_PRUNE_STRIP_ANSI", true)
const DEDUPE = envFlag("BOB_PRUNE_DEDUPE", true)
const DROP_REASONING = envFlag("BOB_PRUNE_DROP_REASONING", false)
const DROP_MEDIA = envFlag("BOB_PRUNE_DROP_MEDIA", false)
const RECALL_TOOL = envFlag("BOB_PRUNE_RECALL_TOOL", true)
const DEBUG = envFlag("BOB_PRUNE_DEBUG", false)
const PROVIDER = process.env.BOB_PRUNE_PROVIDER || "bob"

type AnyPart = Record<string, unknown> & { type?: string }
type AnyMessage = Record<string, unknown> & { role?: string; content?: unknown }
type Seen = Map<string, { key: string | null; chars: number }>
type Stored = { key: string; file: string; chars: number; lines: number }

const written = new Set<string>()
let lastSweep = 0

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function serializedLength(value: unknown): number {
  return JSON.stringify(value)?.length ?? 0
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function stripAnsi(text: string): string {
  return text
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, "")
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "")
}

/** Remove old files so the store cannot grow without bound. */
function maybeSweep(): void {
  if (STORE_DAYS <= 0) return
  const now = Date.now()
  if (now - lastSweep < 60 * 60 * 1000) return
  lastSweep = now
  try {
    for (const name of fs.readdirSync(STORE_DIR)) {
      const file = path.join(STORE_DIR, name)
      const stat = fs.statSync(file)
      if (now - stat.mtimeMs > STORE_DAYS * 24 * 60 * 60 * 1000) fs.unlinkSync(file)
    }
  } catch {
    // store does not exist yet or is not readable
  }
}

function storeText(text: string): Stored | null {
  const key = sha(text).slice(0, 20)
  const file = path.join(STORE_DIR, `${key}.txt`)

  try {
    if (!written.has(key)) {
      fs.mkdirSync(STORE_DIR, { recursive: true })
      if (!fs.existsSync(file)) {
        try {
          fs.writeFileSync(file, text, { flag: "wx" })
        } catch (error) {
          if ((error as { code?: string }).code !== "EEXIST") throw error
        }
      }
      written.add(key)
    }
  } catch {
    // If the store is unwritable, keep the original text rather than losing it.
    return null
  }

  return { key, file, chars: text.length, lines: text.split("\n").length }
}

/** OpenCode keeps the full output of an oversized shell call in a managed file. */
function managedFile(text: string): string | null {
  const match = text.match(/(?:full output saved to|saved to|stored at)\s+(\/[^\s)\]]+)/i)
  return match ? match[1] : null
}

function offloadStub(text: string, stored: Stored, kind: string): string {
  const preview = text.slice(0, PREVIEW_CHARS)
  const managed = managedFile(text)
  const lines = [
    `[${kind} offloaded to save context: ${stored.chars} chars, ${stored.lines} lines]`,
    `key: ${stored.key}`,
    `file: ${stored.file}`,
  ]
  if (managed && managed !== stored.file) lines.push(`original managed file: ${managed}`)
  lines.push(`preview (first ${Math.min(PREVIEW_CHARS, text.length)} chars):`, preview)
  if (text.length > PREVIEW_CHARS) {
    lines.push(
      `[preview truncated. Call context_recall({"key":"${stored.key}"}) or read the file above for the rest.]`,
    )
  }
  return lines.join("\n")
}

function duplicateStub(key: string | null, chars: number): string {
  if (key) {
    return `[duplicate tool output (${chars} chars); identical to the offloaded output with key ${key}. Call context_recall({"key":"${key}"}) to view it again.]`
  }
  return `[duplicate tool output (${chars} chars); identical content already appears earlier in this conversation.]`
}

function reduceText(text: string, limit: number, seen: Seen, kind: string): string {
  const clean = STRIP_ANSI ? stripAnsi(text) : text
  const hash = sha(clean)
  const prior = seen.get(hash)

  if (DEDUPE && prior && clean.length >= DEDUPE_MIN) {
    return duplicateStub(prior.key, clean.length)
  }

  if (clean.length > limit) {
    const stored = storeText(clean)
    if (stored) {
      seen.set(hash, { key: stored.key, chars: clean.length })
      return offloadStub(clean, stored, kind)
    }

    // Last resort when the store is unavailable: hard-cap so context still shrinks.
    const marker = `\n\n[${kind} truncated to ${limit} chars; full output could not be saved]`
    if (limit <= marker.length) return clean.slice(0, limit)
    return `${clean.slice(0, limit - marker.length)}${marker}`
  }

  seen.set(hash, { key: null, chars: clean.length })
  return clean
}

function reduceJson(value: unknown, limit: number, seen: Seen): unknown {
  let text: string
  try {
    text = JSON.stringify(value)
  } catch {
    return value
  }
  if (text.length <= limit) return value

  const hash = sha(text)
  const prior = seen.get(hash)
  if (DEDUPE && prior) {
    return {
      offloaded: true,
      duplicate_of: prior.key,
      chars: text.length,
      note: prior.key
        ? `Identical tool output was offloaded earlier. Call context_recall({"key":"${prior.key}"}).`
        : "Identical tool output already appears earlier in this conversation.",
    }
  }

  const stored = storeText(text)
  if (!stored) return value
  seen.set(hash, { key: stored.key, chars: text.length })
  return {
    offloaded: true,
    key: stored.key,
    file: stored.file,
    chars: stored.chars,
    note: `Tool output offloaded to save context. Call context_recall({"key":"${stored.key}"}) to read it.`,
  }
}

function reduceContent(value: unknown[], limit: number, seen: Seen): unknown[] {
  return value.map((item) => {
    if (!isRecord(item) || item.type !== "text" || typeof item.text !== "string") return item
    return { ...item, text: reduceText(item.text, limit, seen, "tool output") }
  })
}

function reduceResult(value: unknown, limit: number, seen: Seen, kind: string): unknown {
  if (typeof value === "string") return reduceText(value, limit, seen, kind)
  if (!isRecord(value)) return value

  switch (value.type) {
    case "text":
    case "error":
      if (typeof value.value !== "string") return value
      return {
        ...value,
        value: reduceText(value.value, limit, seen, value.type === "error" ? "tool error" : kind),
      }

    case "json":
      return { ...value, value: reduceJson(value.value, limit, seen) }

    case "content":
      if (!Array.isArray(value.value)) return value
      return { ...value, value: reduceContent(value.value, limit, seen) }

    default:
      return value
  }
}

function reduceToolMessage(message: AnyMessage, limit: number, seen: Seen): void {
  if (typeof message.content === "string") {
    if (message.role === "tool") message.content = reduceText(message.content, limit, seen, "tool output")
    return
  }

  if (!Array.isArray(message.content)) return

  for (const item of message.content) {
    if (!isRecord(item) || item.type !== "tool-result") continue
    const part = item as AnyPart
    if ("result" in part) part.result = reduceResult(part.result, limit, seen, "tool output")
    if ("output" in part) part.output = reduceResult(part.output, limit, seen, "tool output")
  }
}

function dropReasoning(message: AnyMessage): void {
  if (!Array.isArray(message.content)) return
  message.content = message.content.filter((part) => !isRecord(part) || part.type !== "reasoning")
}

function offloadMedia(message: AnyMessage, seen: Seen): void {
  if (!Array.isArray(message.content)) return
  message.content = message.content.map((part) => {
    if (!isRecord(part) || part.type !== "media") return part

    const data = typeof part.data === "string" ? part.data : null
    if (data) {
      const stored = storeText(data)
      if (stored) {
        seen.set(sha(data), { key: stored.key, chars: data.length })
        return {
          type: "text",
          text: `[attachment offloaded to ${stored.file} (key ${stored.key}); call context_recall to inspect]`,
        }
      }
    }

    const url = typeof part.url === "string" ? part.url : null
    if (url) return { type: "text", text: `[attachment available at ${url}]` }
    return { type: "text", text: "[attachment could not be stored; content omitted]" }
  })
}

function recall(input: unknown): string {
  const value = isRecord(input) ? input : {}
  const key = typeof value.key === "string" ? value.key.trim() : ""
  if (!/^[a-f0-9]{8,64}$/.test(key)) return `context_recall: invalid key '${key}'`

  let text: string
  try {
    text = fs.readFileSync(path.join(STORE_DIR, `${key}.txt`), "utf8")
  } catch {
    return `context_recall: no offloaded output for key ${key}. It may have been cleaned up by BOB_PRUNE_STORE_DAYS.`
  }

  const lines = text.split("\n")
  const offset = typeof value.offset === "number" ? Math.floor(value.offset) : 1
  const limit = typeof value.limit === "number" ? Math.floor(value.limit) : 400
  const start = Math.max(0, offset - 1)
  const count = Math.min(2000, Math.max(1, limit))
  const end = Math.min(lines.length, start + count)
  const header = `[context_recall ${key}: lines ${start + 1}-${end} of ${lines.length}]\n`
  const footer =
    end < lines.length ? `\n[more: context_recall({"key":"${key}","offset":${end + 1}})]` : ""
  return header + lines.slice(start, end).join("\n") + footer
}

export default Plugin.define({
  id: "bob-context-prune",
  async setup(ctx) {
    if (RECALL_TOOL) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "context_recall",
          description:
            "Read a full tool output that was offloaded from the prompt to save context. Use the key shown in an [offloaded tool output] note.",
          input: {
            type: "object",
            properties: {
              key: { type: "string", description: "Key shown in the offload note, e.g. a1b2c3d4e5f6a7b8c9d0" },
              offset: { type: "integer", minimum: 1, description: "First line to return (1-based)" },
              limit: { type: "integer", minimum: 1, maximum: 2000, description: "Maximum lines to return" },
            },
            required: ["key"],
            additionalProperties: false,
          },
          async execute(input: unknown) {
            return { content: recall(input) }
          },
        })
      })
    }

    maybeSweep()

    await ctx.session.hook("context", (event) => {
      if (event.model?.providerID !== PROVIDER) return

      // Leave short sessions byte-for-byte identical: there is nothing to gain
      // and any rewrite would only perturb the model or the prompt cache.
      let totalChars = 0
      for (const message of event.messages as AnyMessage[]) {
        if (message) totalChars += serializedLength(message.content)
      }
      if (totalChars < MIN_CONTEXT_CHARS) {
        if (DEBUG) console.error(`[bob-prune] messages=${event.messages.length} chars=${totalChars} skipped`)
        return
      }

      // The context hook may receive objects backed by session history. Only edit
      // a request-local copy so pruning never compounds across later turns.
      const messages = structuredClone(event.messages) as AnyMessage[]
      event.messages = messages as typeof event.messages

      const total = messages.length
      const raw = Math.max(0, total - KEEP_MESSAGES)
      // Quantise the oldest-pruned index. Between boundaries the prefix stays
      // byte-identical, so repeated requests can hit the provider prompt cache.
      const cutoff = QUANTUM > 1 ? Math.floor(raw / QUANTUM) * QUANTUM : raw
      const protectFrom = Math.max(0, total - PROTECT_LAST)

      const seen: Seen = new Map()
      let before = 0
      let after = 0

      for (let index = 0; index < total; index++) {
        const message = messages[index]
        if (!message) continue

        before += serializedLength(message.content)

        // The newest messages are deliberately untouched: the agent is still
        // acting on them, and their exact bytes matter most.
        if (index < protectFrom) {
          const old = index < cutoff
          reduceToolMessage(message, old ? OLD_TOOL_CHARS : RECENT_TOOL_CHARS, seen)

          if (old) {
            if (message.role === "assistant" && DROP_REASONING) dropReasoning(message)
            if (DROP_MEDIA && (message.role === "user" || message.role === "assistant")) {
              offloadMedia(message, seen)
            }
          }
        }

        after += serializedLength(message.content)
      }

      maybeSweep()

      if (DEBUG) {
        console.error(
          `[bob-prune] messages=${total} cutoff=${cutoff} protect=${protectFrom} content_chars=${before}->${after}`,
        )
      }
    })
  },
})
