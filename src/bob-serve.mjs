#!/usr/bin/env node
/**
 * bob-serve — a tiny local OpenAI-compatible proxy for IBM Bob.
 *
 *   OpenCode     ──OpenAI────►  bob-serve  ──HTTP──►  api.us-east.bob.ibm.com/inference/v1
 *   Pi           ──OpenAI────►  (127.0.0.1)
 *   Claude Code  ──Anthropic─►
 *
 * The proxy does five things and nothing else:
 *   1. authenticates to Bob with BOB_API_KEY (+ instance/team headers),
 *   2. forwards /v1/chat/completions byte-for-byte (OpenCode, Pi),
 *   3. translates /v1/messages to and from Bob (Claude Code),
 *   4. exposes /v1/models and /health,
 *   5. records the token usage and credits Bob returns for every call,
 *      keyed by the client session id, and serves it at GET /usage.
 *
 * It never spawns processes or keeps sessions. OpenCode, Pi, and Claude Code
 * own their agent loops; Bob only answers as a model.
 *
 *   BOB_API_KEY=... node src/bob-serve.mjs
 */

import http from "node:http"
import fs from "node:fs"
import { Readable } from "node:stream"
import { once } from "node:events"
import { USAGE_FILE, readUsage, recordUsage, summarize } from "./usage.mjs"
import {
  anthropicToOpenAI,
  openaiToAnthropic,
  createAnthropicStreamTranslator,
  estimateTokens,
  OpenAISseParser,
} from "./anthropic.mjs"

const VERSION = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version

const HOST = process.env.BOB_PROXY_HOST ?? "127.0.0.1"
const PORT = Number(process.env.BOB_PROXY_PORT ?? "8787")
const GATEWAY = (process.env.BOB_GATEWAY_URL ?? "https://api.us-east.bob.ibm.com").replace(/\/+$/, "")
const API_KEY = process.env.BOB_API_KEY || process.env.BOBSHELL_API_KEY || ""
const LOCAL_KEY = process.env.BOB_PROXY_KEY || ""
const USER_AGENT = `bob-proxy/${VERSION}`
const MAX_BODY_BYTES = 64 * 1024 * 1024
const PROFILE_TTL_MS = 10 * 60 * 1000
const MODELS_TTL_MS = 5 * 60 * 1000

let profile = null
let profileAt = 0
let profileInflight = null
let modelIds = null
let modelIdsAt = 0

const log = (...args) => console.error("[bob]", ...args)

function authHeaders() {
  return { authorization: `apikey ${API_KEY}`, "user-agent": USER_AGENT }
}

function upstreamHeaders(extra = {}) {
  return {
    ...authHeaders(),
    ...(profile?.instanceID ? { "x-instance-id": profile.instanceID } : {}),
    ...(profile?.teamID ? { "x-team-id": profile.teamID } : {}),
    ...extra,
  }
}

/** Fetch the caller's Bob instance/team once, then cache it. */
async function loadProfile(force = false) {
  if (!force && profile && Date.now() - profileAt < PROFILE_TTL_MS) return profile
  if (!force && profileInflight) return profileInflight

  profileInflight = (async () => {
    const response = await fetch(`${GATEWAY}/admin/v1/profile`, { headers: authHeaders() })
    const text = await response.text()
    if (!response.ok) throw new Error(`profile ${response.status}: ${text.slice(0, 300)}`)

    const body = JSON.parse(text)
    const instance = body.instances?.[0]
    if (!instance) throw new Error("this account has no Bob instance")

    profile = {
      instanceID: instance.instance_id,
      teamID: instance.teams?.[0]?.id ?? null,
      instanceName: instance.instance_name,
      plan: instance.plan_name,
    }
    profileAt = Date.now()
    log(`profile ${profile.instanceName} (${profile.instanceID}) team=${profile.teamID}`)
    return profile
  })()

  try {
    return await profileInflight
  } finally {
    profileInflight = null
  }
}

/** Discover model ids from Bob. Falls back to "premium". */
async function loadModels(force = false) {
  if (!force && modelIds && Date.now() - modelIdsAt < MODELS_TTL_MS) return modelIds
  try {
    await loadProfile()
    const response = await fetch(`${GATEWAY}/inference/v1/model/info`, { headers: upstreamHeaders() })
    if (!response.ok) throw new Error(`model/info ${response.status}`)
    const body = await response.json()
    const ids = (body.data ?? []).map((item) => item.model_name).filter(Boolean)
    if (ids.length > 0) {
      modelIds = ids
      modelIdsAt = Date.now()
    }
  } catch (error) {
    log(`model discovery failed: ${error.message}`)
  }
  if (!modelIds) modelIds = ["premium"]
  return modelIds
}

/**
 * Map whatever model name the client sent to a Bob model id.
 *
 * Claude Code sends Claude names (`claude-sonnet-4-6`, ...), which Bob does not
 * have. Prefer BOB_PROXY_MODEL, then a matching id, then the first Bob model.
 */
async function resolveModel(requested) {
  const ids = await loadModels()
  const configured = process.env.BOB_PROXY_MODEL

  if (configured && ids.includes(configured)) return configured
  if (typeof requested === "string") {
    if (ids.includes(requested)) return requested
    const tail = requested.slice(requested.lastIndexOf("/") + 1)
    if (ids.includes(tail)) return tail
  }
  return configured || ids[0] || "premium"
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  })
  res.end(payload)
}

function sendError(res, status, message) {
  sendJson(res, status, { error: { message, type: "bob_proxy_error" } })
}

function sendAnthropicError(res, status, type, message) {
  sendJson(res, status, { type: "error", error: { type, message } })
}

function isAuthorized(req) {
  if (!LOCAL_KEY) return true
  // Claude Code sends ANTHROPIC_AUTH_TOKEN as "Authorization: Bearer ...";
  // it sends ANTHROPIC_API_KEY as "x-api-key".
  return (
    req.headers.authorization === `Bearer ${LOCAL_KEY}` || req.headers["x-api-key"] === LOCAL_KEY
  )
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

/**
 * Bob's endpoint rejects a few OpenAI-compatible extras that OpenCode always sends.
 * Strip only those; everything else is forwarded untouched.
 */
function sanitizeRequest(body) {
  for (const tool of body.tools ?? []) {
    if (tool?.function && Object.hasOwn(tool.function, "strict")) delete tool.function.strict
  }
  delete body.parallel_tool_calls
  return body
}

/* ------------------------------------------------------------------ *
 * Usage tracking
 * ------------------------------------------------------------------ */

/** OpenCode, Pi, and Claude Code identify the session on model calls. */
function sessionFromHeaders(headers) {
  const pick = (name) => {
    const value = headers[name]
    return typeof value === "string" && value.length > 0 ? value : null
  }
  return {
    session:
      pick("x-opencode-session-id") ??
      pick("x-opencode-session") ??
      pick("x-claude-code-session-id") ??
      pick("x-session-id") ??
      pick("x-session-affinity") ??
      pick("x-client-request-id") ??
      pick("session_id"),
    parent: pick("x-opencode-parent-session-id"),
    project: pick("x-opencode-project") ?? pick("x-claude-code-project"),
    directory: pick("x-opencode-directory") ?? pick("x-claude-code-cwd"),
  }
}

function clientFromHeaders(headers) {
  const explicit = headers["x-bob-client"]
  if (typeof explicit === "string" && explicit.length > 0) return explicit
  if (headers["x-claude-code-session-id"]) return "claude"
  if (headers["x-session-affinity"] || headers["x-client-request-id"]) return "pi"
  return "opencode"
}

/* ------------------------------------------------------------------ *
 * SSE tee: forward bytes unchanged, remember the final usage chunk
 * ------------------------------------------------------------------ */

class SseUsageTap {
  constructor() {
    this.buffer = ""
    this.usage = null
    this.credits = null
  }

  push(chunk) {
    this.buffer = (this.buffer + chunk.toString("utf8")).replace(/\r\n/g, "\n")
    let index
    while ((index = this.buffer.indexOf("\n\n")) !== -1) {
      const event = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 2)
      this.consume(event)
    }
  }

  consume(event) {
    const payload = event
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
    if (!payload || payload === "[DONE]") return
    try {
      const json = JSON.parse(payload)
      if (json.usage) this.usage = json.usage
      if (typeof json.credits === "number") this.credits = json.credits
    } catch {
      // keepalive or non-JSON event
    }
  }

  finish() {
    if (this.buffer.trim()) this.consume(this.buffer)
    return { usage: this.usage, credits: this.credits }
  }
}

/* ------------------------------------------------------------------ *
 * Chat forwarding
 * ------------------------------------------------------------------ */

async function forwardChat(req, res) {
  const raw = await readBody(req)
  let parsed = null
  try {
    parsed = JSON.parse(raw.toString("utf8"))
  } catch {
    return sendError(res, 400, "request body is not valid JSON")
  }

  await loadProfile()

  const payload = JSON.stringify(sanitizeRequest(parsed))

  const callUpstream = () =>
    fetch(`${GATEWAY}/inference/v1/chat/completions`, {
      method: "POST",
      headers: upstreamHeaders({
        "content-type": "application/json",
        accept: parsed?.stream ? "text/event-stream" : "application/json",
      }),
      body: payload,
    })

  let upstream = await callUpstream()

  // The cached instance/team may have changed. Refresh once, then retry.
  if (upstream.status === 401 || upstream.status === 403) {
    await upstream.body?.cancel()
    await loadProfile(true)
    upstream = await callUpstream()
  }

  const contentType = upstream.headers.get("content-type") ?? "application/json"
  const isSse = contentType.includes("text/event-stream")
  res.writeHead(upstream.status, {
    "content-type": contentType,
    "cache-control": "no-cache, no-transform",
    "x-accel-buffering": "no",
  })

  if (!upstream.body) return res.end()

  const session = sessionFromHeaders(req.headers)
  const meta = {
    ...session,
    client: clientFromHeaders(req.headers),
    model: parsed?.model ?? null,
    status: upstream.status,
  }
  const startedAt = Date.now()

  const stream = Readable.fromWeb(upstream.body)
  res.on("close", () => {
    if (!res.writableEnded) stream.destroy()
  })

  if (isSse) {
    const tap = new SseUsageTap()
    try {
      for await (const chunk of stream) {
        if (!res.write(chunk)) await once(res, "drain")
        tap.push(chunk)
      }
    } catch {
      // client disconnected or upstream reset
    }
    res.end()
    const { usage, credits } = tap.finish()
    recordUsage({ ...meta, stream: true, duration_ms: Date.now() - startedAt }, usage, credits, (error) =>
      log(`usage write failed: ${error.message}`),
    )
    return
  }

  const chunks = []
  try {
    for await (const chunk of stream) {
      chunks.push(chunk)
      if (!res.write(chunk)) await once(res, "drain")
    }
  } catch {
    // client disconnected or upstream reset
  }
  res.end()

  const body = Buffer.concat(chunks)
  let json = null
  try {
    json = JSON.parse(body.toString("utf8"))
  } catch {
    // error body
  }
  recordUsage(
    { ...meta, stream: false, duration_ms: Date.now() - startedAt },
    json?.usage ?? null,
    json?.usage?.credits ?? json?.credits ?? null,
    (error) => log(`usage write failed: ${error.message}`),
  )
}

/* ------------------------------------------------------------------ *
 * Anthropic Messages (Claude Code)
 * ------------------------------------------------------------------ */

async function writeRes(res, text) {
  if (!text) return
  if (!res.write(text)) await once(res, "drain")
}

function anthropicModelList(ids) {
  const data = ids.map((id) => ({
    type: "model",
    id,
    display_name: id,
    created_at: new Date().toISOString(),
  }))
  return {
    data,
    has_more: false,
    first_id: data[0]?.id ?? null,
    last_id: data[data.length - 1]?.id ?? null,
  }
}

async function forwardAnthropic(req, res) {
  const raw = await readBody(req)
  let parsed = null
  try {
    parsed = JSON.parse(raw.toString("utf8"))
  } catch {
    return sendAnthropicError(res, 400, "invalid_request_error", "request body is not valid JSON")
  }

  const model = await resolveModel(parsed.model)
  const openaiBody = anthropicToOpenAI(parsed, model)
  const payload = JSON.stringify(sanitizeRequest(openaiBody))

  await loadProfile()

  const callUpstream = () =>
    fetch(`${GATEWAY}/inference/v1/chat/completions`, {
      method: "POST",
      headers: upstreamHeaders({
        "content-type": "application/json",
        accept: openaiBody.stream ? "text/event-stream" : "application/json",
      }),
      body: payload,
    })

  let upstream = await callUpstream()

  if (upstream.status === 401 || upstream.status === 403) {
    await upstream.body?.cancel()
    await loadProfile(true)
    upstream = await callUpstream()
  }

  const session = sessionFromHeaders(req.headers)
  const meta = {
    ...session,
    client: "claude",
    requested_model: parsed?.model ?? null,
    model,
    status: upstream.status,
  }
  const startedAt = Date.now()

  if (!upstream.ok) {
    const text = await upstream.text()
    let message = text
    try {
      message = JSON.parse(text)?.error?.message ?? text
    } catch {
      // plain text error
    }
    return sendAnthropicError(
      res,
      upstream.status,
      upstream.status === 429 ? "rate_limit_error" : "api_error",
      message,
    )
  }

  if (!openaiBody.stream) {
    const text = await upstream.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      return sendAnthropicError(res, 502, "api_error", text.slice(0, 500))
    }

    recordUsage(
      { ...meta, stream: false, duration_ms: Date.now() - startedAt },
      json?.usage ?? null,
      json?.usage?.credits ?? json?.credits ?? null,
      (error) => log(`usage write failed: ${error.message}`),
    )
    return sendJson(res, 200, openaiToAnthropic(json, parsed?.model ?? model))
  }

  const contentType = upstream.headers.get("content-type") ?? ""
  if (!upstream.body || !contentType.includes("text/event-stream")) {
    // Upstream ignored `stream`; translate the complete JSON response instead.
    const text = await upstream.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      return sendAnthropicError(res, 502, "api_error", text.slice(0, 500))
    }
    recordUsage(
      { ...meta, stream: false, duration_ms: Date.now() - startedAt },
      json?.usage ?? null,
      json?.usage?.credits ?? json?.credits ?? null,
      (error) => log(`usage write failed: ${error.message}`),
    )
    return sendJson(res, 200, openaiToAnthropic(json, parsed?.model ?? model))
  }

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  })

  const ping = setInterval(() => {
    if (!res.writableEnded) res.write(`event: ping\ndata: {"type":"ping"}\n\n`)
  }, 15000)
  ping.unref?.()

  const translator = createAnthropicStreamTranslator({
    model: parsed?.model ?? model,
    inputTokens: estimateTokens(openaiBody),
  })
  const parser = new OpenAISseParser()
  const stream = Readable.fromWeb(upstream.body)
  let usage = null
  let credits = null

  res.on("close", () => {
    clearInterval(ping)
    if (!res.writableEnded) stream.destroy()
  })

  const handle = async (events) => {
    for (const json of events) {
      if (json === null) continue
      if (json.usage) usage = json.usage
      if (typeof json.credits === "number") credits = json.credits
      await writeRes(res, translator.push(json))
    }
  }

  try {
    for await (const chunk of stream) {
      await handle(parser.push(chunk))
    }
    await handle(parser.flush())
  } catch {
    // client disconnected or upstream reset
  } finally {
    clearInterval(ping)
  }

  await writeRes(res, translator.finish(usage))
  res.end()

  recordUsage(
    { ...meta, stream: true, duration_ms: Date.now() - startedAt },
    usage,
    credits ?? usage?.credits ?? null,
    (error) => log(`usage write failed: ${error.message}`),
  )
}

/* ------------------------------------------------------------------ *
 * Server
 * ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`)
  const route = url.pathname.replace(/\/+$/, "") || "/"

  if (!isAuthorized(req)) return sendError(res, 401, "unauthorized")

  try {
    if (req.method === "GET" && route === "/health") {
      return sendJson(res, 200, {
        ok: true,
        version: VERSION,
        gateway: GATEWAY,
        profile,
        models: await loadModels(),
        usage_file: USAGE_FILE,
        uptime_s: Math.round(process.uptime()),
      })
    }

    if (req.method === "GET" && (route === "/v1/models" || route === "/models")) {
      const ids = await loadModels()
      if (req.headers["anthropic-version"]) return sendJson(res, 200, anthropicModelList(ids))
      return sendJson(res, 200, {
        object: "list",
        data: ids.map((id) => ({
          id,
          object: "model",
          created: Math.floor(Date.now() / 1000),
          owned_by: "ibm-bob",
        })),
      })
    }

    if (req.method === "GET" && route.startsWith("/v1/models/")) {
      const id = decodeURIComponent(route.slice("/v1/models/".length))
      const ids = await loadModels()
      if (req.headers["anthropic-version"]) {
        if (!ids.includes(id)) return sendAnthropicError(res, 404, "not_found_error", `unknown model ${id}`)
        return sendJson(res, 200, {
          type: "model",
          id,
          display_name: id,
          created_at: new Date().toISOString(),
        })
      }
      if (!ids.includes(id)) return sendError(res, 404, `unknown model ${id}`)
      return sendJson(res, 200, {
        id,
        object: "model",
        created: Math.floor(Date.now() / 1000),
        owned_by: "ibm-bob",
      })
    }

    if (req.method === "GET" && route === "/usage") {
      const records = readUsage()
      const session = url.searchParams.get("session")
      if (session) {
        const mine = records.filter((record) => record.session === session)
        if (mine.length === 0) return sendError(res, 404, `no usage recorded for session ${session}`)
        return sendJson(res, 200, { ...summarize(mine), events: mine })
      }
      return sendJson(res, 200, summarize(records))
    }

    if (req.method === "POST" && route === "/v1/messages/count_tokens") {
      // Token counting is optional for Claude Code; a character-based estimate
      // is enough for its context meter.
      const raw = await readBody(req)
      let body = null
      try {
        body = JSON.parse(raw.toString("utf8"))
      } catch {
        return sendAnthropicError(res, 400, "invalid_request_error", "request body is not valid JSON")
      }
      return sendJson(res, 200, { input_tokens: estimateTokens(body) })
    }

    if (req.method === "POST" && route === "/v1/messages") {
      return await forwardAnthropic(req, res)
    }

    if (req.method === "POST" && (route === "/v1/chat/completions" || route === "/chat/completions")) {
      return await forwardChat(req, res)
    }

    return sendError(res, 404, `no route for ${req.method} ${route}`)
  } catch (error) {
    log(`request failed: ${error.stack ?? error.message}`)
    if (!res.headersSent) return sendError(res, 502, error.message)
    return res.end()
  }
})

if (!API_KEY) {
  log("BOB_API_KEY is not set. Export it before starting this proxy.")
  process.exit(1)
}

await loadProfile().catch((error) => log(`startup profile failed: ${error.message}`))
await loadModels().catch(() => {})

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}`)
  log(`gateway ${GATEWAY}`)
  log(`usage ${USAGE_FILE}`)
  log(
    "routes: GET /health, GET /v1/models, GET /usage, POST /v1/chat/completions, POST /v1/messages",
  )
})

function shutdown(signal) {
  log(`shutting down (${signal})`)
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 2000).unref()
}

process.on("SIGINT", () => shutdown("SIGINT"))
process.on("SIGTERM", () => shutdown("SIGTERM"))
