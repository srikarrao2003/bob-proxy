#!/usr/bin/env node
/**
 * bob-serve — a tiny local OpenAI-compatible proxy for IBM Bob.
 *
 *   OpenCode ──HTTP──► bob-serve ──HTTP──► api.us-east.bob.ibm.com/inference/v1
 *
 * The proxy does four things and nothing else:
 *   1. authenticates to Bob with BOB_API_KEY (+ instance/team headers),
 *   2. forwards /v1/chat/completions byte-for-byte,
 *   3. exposes /v1/models and /health,
 *   4. records the token usage and credits Bob returns for every call,
 *      keyed by the OpenCode session id, and serves it at GET /usage.
 *
 * It never edits prompts, parses tool calls, spawns processes, or keeps sessions.
 * OpenCode owns the agent loop; Bob only answers as a model.
 *
 *   BOB_API_KEY=... node src/bob-serve.mjs
 */

import http from "node:http"
import { Readable } from "node:stream"
import { once } from "node:events"
import { USAGE_FILE, readUsage, recordUsage, summarize } from "./usage.mjs"

const VERSION = "2.1.0"

const HOST = process.env.BOB_BRIDGE_HOST ?? "127.0.0.1"
const PORT = Number(process.env.BOB_BRIDGE_PORT ?? "8787")
const GATEWAY = (process.env.BOB_GATEWAY_URL ?? "https://api.us-east.bob.ibm.com").replace(/\/+$/, "")
const API_KEY = process.env.BOB_API_KEY || process.env.BOBSHELL_API_KEY || ""
const LOCAL_KEY = process.env.BOB_BRIDGE_KEY || ""
const USER_AGENT = `bob-opencode-bridge/${VERSION}`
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

function isAuthorized(req) {
  if (!LOCAL_KEY) return true
  return req.headers.authorization === `Bearer ${LOCAL_KEY}`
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

/** OpenCode identifies the session on every model call. */
function sessionFromHeaders(headers) {
  const pick = (name) => {
    const value = headers[name]
    return typeof value === "string" && value.length > 0 ? value : null
  }
  return {
    session: pick("x-opencode-session-id") ?? pick("x-opencode-session"),
    parent: pick("x-opencode-parent-session-id"),
    project: pick("x-opencode-project"),
    directory: pick("x-opencode-directory"),
  }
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
  const meta = { ...session, model: parsed?.model ?? null, status: upstream.status }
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
  log("routes: GET /health, GET /v1/models, GET /usage, POST /v1/chat/completions")
})

function shutdown(signal) {
  log(`shutting down (${signal})`)
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 2000).unref()
}

process.on("SIGINT", () => shutdown("SIGINT"))
process.on("SIGTERM", () => shutdown("SIGTERM"))
