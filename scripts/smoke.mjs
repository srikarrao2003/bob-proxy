#!/usr/bin/env node
/**
 * Smoke test for bob-serve.
 *
 *   1. /health
 *   2. /v1/models
 *   3. one text completion
 *   4. one tool call (proves native tool_calls work)
 *
 * Costs a fraction of a cent. Run the proxy first:
 *   BOB_API_KEY=... node src/bob-serve.mjs
 */

const BASE = process.env.BOB_BRIDGE_URL ?? "http://127.0.0.1:8787"
const KEY = process.env.BOB_BRIDGE_KEY ?? ""
const headers = {
  "content-type": "application/json",
  ...(KEY ? { authorization: `Bearer ${KEY}` } : {}),
}

let failures = 0

function check(name, ok, detail) {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`)
  if (!ok) failures += 1
}

async function get(path) {
  const response = await fetch(`${BASE}${path}`, { headers })
  return { status: response.status, body: await response.json() }
}

async function post(path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* leave null */
  }
  return { status: response.status, body: json, text }
}

const health = await get("/health")
check("health", health.status === 200 && health.body?.ok === true, health.body?.profile?.instanceName)

const models = await get("/v1/models")
check("models", models.status === 200 && Array.isArray(models.body?.data), `${models.body?.data?.length ?? 0} models`)

const text = await post("/v1/chat/completions", {
  model: "premium",
  stream: false,
  messages: [{ role: "user", content: "Reply with exactly: pong" }],
})
check(
  "text completion",
  text.status === 200 && text.body?.choices?.[0]?.message?.content?.toLowerCase().includes("pong"),
  text.body?.choices?.[0]?.message?.content?.slice(0, 40),
)

const tool = await post("/v1/chat/completions", {
  model: "premium",
  stream: false,
  messages: [{ role: "user", content: "What is the weather in Paris? Use the get_weather tool." }],
  tools: [
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "Get the weather for a city",
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
    },
  ],
  tool_choice: "auto",
})
const call = tool.body?.choices?.[0]?.message?.tool_calls?.[0]
check(
  "tool call",
  tool.status === 200 && call?.function?.name === "get_weather",
  call ? `${call.function.name}(${call.function.arguments})` : tool.text.slice(0, 80),
)

process.exit(failures === 0 ? 0 : 1)
