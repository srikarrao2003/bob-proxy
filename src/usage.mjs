/**
 * Per-request Bob usage, persisted as JSONL and aggregated per OpenCode session.
 *
 * Shared by src/bob-serve.mjs (writes) and scripts/usage.mjs (reads).
 */

import os from "node:os"
import path from "node:path"
import fs from "node:fs"

export const STATE_DIR =
  process.env.BOB_USAGE_DIR ?? path.join(os.homedir(), ".local", "state", "bob-opencode-bridge")
export const USAGE_FILE = path.join(STATE_DIR, "usage.jsonl")

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/**
 * Normalise Bob/OpenAI usage into the shape OpenCode uses:
 * `input` excludes cache, `output` is completion tokens.
 *
 * Bob returns `credits` inside usage; Bob Shell treats that number as USD.
 */
export function normalizeUsage(usage, creditsOverride) {
  if (!usage || typeof usage !== "object") return null

  const prompt = num(usage.prompt_tokens ?? usage.input_tokens)
  const completion = num(usage.completion_tokens ?? usage.output_tokens)
  const promptDetails = usage.prompt_tokens_details ?? usage.input_tokens_details ?? {}
  const completionDetails = usage.completion_tokens_details ?? usage.output_tokens_details ?? {}

  const cacheRead = num(promptDetails.cached_tokens ?? usage.cache_read_input_tokens)
  const cacheWrite = num(
    promptDetails.cache_creation_tokens ??
      promptDetails.cache_write_tokens ??
      usage.cache_creation_input_tokens ??
      usage.cache_write_input_tokens,
  )
  const reasoning = num(completionDetails.reasoning_tokens ?? usage.reasoning_tokens)
  const input = Math.max(0, prompt - cacheRead - cacheWrite)
  const credits =
    typeof creditsOverride === "number"
      ? creditsOverride
      : typeof usage.credits === "number"
        ? usage.credits
        : null

  return {
    input,
    output: completion,
    reasoning,
    cache: { read: cacheRead, write: cacheWrite },
    prompt,
    completion,
    total: num(usage.total_tokens) || prompt + completion,
    credits,
  }
}

/** Append one normalised record. Returns the record, or null if usage was absent. */
export function recordUsage(meta, usage, credits, onError) {
  const normalized = normalizeUsage(usage, credits)
  if (!normalized) return null

  const record = {
    ts: new Date().toISOString(),
    ...meta,
    usage: normalized,
    credits: normalized.credits,
  }

  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    fs.appendFileSync(USAGE_FILE, `${JSON.stringify(record)}\n`)
  } catch (error) {
    if (onError) onError(error)
  }

  return record
}

/** Read every record. A partially written trailing line is ignored. */
export function readUsage() {
  let text
  try {
    text = fs.readFileSync(USAGE_FILE, "utf8")
  } catch {
    return []
  }

  const records = []
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    try {
      records.push(JSON.parse(line))
    } catch {
      // ignore torn line
    }
  }
  return records
}

export function emptyTotals() {
  return {
    requests: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
    credits: 0,
  }
}

function addTotals(target, record) {
  const usage = record.usage ?? {}
  target.requests += 1
  target.input += num(usage.input)
  target.output += num(usage.output)
  target.reasoning += num(usage.reasoning)
  target.cache.read += num(usage.cache?.read)
  target.cache.write += num(usage.cache?.write)
  target.credits += num(record.credits ?? usage.credits)
  return target
}

/** Aggregate records into totals, one row per session, one row per model. */
export function summarize(records) {
  const sessions = new Map()
  const models = new Map()
  const totals = emptyTotals()

  const ordered = [...records].sort((a, b) => String(a.ts).localeCompare(String(b.ts)))

  for (const record of ordered) {
    const key = record.session ?? "unknown"
    let session = sessions.get(key)
    if (!session) {
      session = {
        session: key,
        parent: record.parent ?? null,
        project: record.project ?? null,
        directory: record.directory ?? null,
        first: record.ts,
        last: record.ts,
        models: [],
        totals: emptyTotals(),
      }
      sessions.set(key, session)
    }
    session.last = record.ts
    if (record.model && !session.models.includes(record.model)) session.models.push(record.model)
    addTotals(session.totals, record)
    session.totals.tokens =
      session.totals.input +
      session.totals.output +
      session.totals.cache.read +
      session.totals.cache.write

    const modelKey = record.model ?? "unknown"
    const model = models.get(modelKey) ?? { model: modelKey, totals: emptyTotals() }
    addTotals(model.totals, record)
    model.totals.tokens =
      model.totals.input + model.totals.output + model.totals.cache.read + model.totals.cache.write
    models.set(modelKey, model)

    addTotals(totals, record)
  }

  totals.tokens = totals.input + totals.output + totals.cache.read + totals.cache.write

  return {
    usage_file: USAGE_FILE,
    totals,
    sessions: [...sessions.values()].sort((a, b) => String(b.last).localeCompare(String(a.last))),
    models: [...models.values()].sort((a, b) => b.totals.requests - a.totals.requests),
  }
}
