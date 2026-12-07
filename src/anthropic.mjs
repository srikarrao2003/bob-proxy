/**
 * Anthropic Messages API <-> OpenAI Chat Completions translation.
 *
 * Claude Code speaks the Anthropic Messages API. Bob speaks OpenAI. This module
 * converts a request in one direction and the response/stream in the other,
 * including tool use, tool results, images, stop reasons and usage.
 *
 * It is deliberately dependency-free and does not keep state between calls.
 */

const STOP_REASON = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  function_call: "tool_use",
  content_filter: "end_turn",
}

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/** Rough token estimate used only when the upstream does not report counts. */
export function estimateTokens(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "")
  return Math.max(1, Math.ceil(text.length / 4))
}

function textFromBlocks(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("")
}

function imagePart(block) {
  const source = block?.source
  if (!source) return null
  if (source.type === "base64" && source.data) {
    return {
      type: "image_url",
      image_url: {
        url: `data:${source.media_type ?? "image/png"};base64,${source.data}`,
      },
    }
  }
  if (source.type === "url" && source.url) {
    return { type: "image_url", image_url: { url: source.url } }
  }
  return null
}

function toolResultText(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block
        if (block?.type === "text") return block.text ?? ""
        if (block?.type === "image") return "[image omitted]"
        return ""
      })
      .join("\n")
  }
  if (content == null) return ""
  return JSON.stringify(content)
}

function convertToolChoice(choice) {
  if (!choice) return undefined
  switch (choice.type) {
    case "auto":
      return "auto"
    case "any":
      return "required"
    case "none":
      return "none"
    case "tool":
      return choice.name ? { type: "function", function: { name: choice.name } } : undefined
    default:
      return undefined
  }
}

function convertTools(tools) {
  if (!Array.isArray(tools)) return undefined
  const converted = tools
    .filter((tool) => tool && typeof tool.name === "string")
    .map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        parameters: tool.input_schema ?? { type: "object", properties: {} },
      },
    }))
  return converted.length > 0 ? converted : undefined
}

function convertUserMessage(message) {
  const content = message.content
  if (typeof content === "string") return [{ role: "user", content }]
  if (!Array.isArray(content)) return []

  const toolResults = []
  const parts = []

  for (const block of content) {
    if (!block) continue

    if (block.type === "tool_result") {
      const text = toolResultText(block.content)
      toolResults.push({
        role: "tool",
        tool_call_id: block.tool_use_id,
        content: text || (block.is_error ? "Error" : ""),
      })
      continue
    }

    if (block.type === "text" && typeof block.text === "string") {
      parts.push({ type: "text", text: block.text })
      continue
    }

    if (block.type === "image") {
      const part = imagePart(block)
      if (part) parts.push(part)
    }
  }

  // OpenAI requires tool messages immediately after the assistant tool_calls.
  const out = [...toolResults]
  if (parts.length === 1 && parts[0].type === "text") {
    out.push({ role: "user", content: parts[0].text })
  } else if (parts.length > 0) {
    out.push({ role: "user", content: parts })
  }
  return out
}

function convertAssistantMessage(message) {
  const content = message.content
  if (typeof content === "string") return [{ role: "assistant", content }]
  if (!Array.isArray(content)) return [{ role: "assistant", content: "" }]

  let text = ""
  const toolCalls = []

  for (const block of content) {
    if (!block) continue
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text
    } else if (block.type === "tool_use" && block.name) {
      toolCalls.push({
        id: block.id ?? `toolu_${toolCalls.length}`,
        type: "function",
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        },
      })
    }
    // thinking / redacted_thinking blocks have no OpenAI equivalent; drop them.
  }

  const out = { role: "assistant", content: text || (toolCalls.length ? null : "") }
  if (toolCalls.length > 0) out.tool_calls = toolCalls
  return [out]
}

/** Convert an Anthropic Messages request body to an OpenAI Chat Completions body. */
export function anthropicToOpenAI(body, model) {
  const messages = []

  const system = textFromBlocks(body.system)
  if (system) messages.push({ role: "system", content: system })

  for (const message of body.messages ?? []) {
    if (!message?.role) continue
    if (message.role === "assistant") messages.push(...convertAssistantMessage(message))
    else messages.push(...convertUserMessage(message))
  }

  const out = {
    model,
    messages,
    max_tokens: body.max_tokens ?? 4096,
    stream: Boolean(body.stream),
  }

  if (typeof body.temperature === "number") out.temperature = body.temperature
  if (typeof body.top_p === "number") out.top_p = body.top_p
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    out.stop = body.stop_sequences
  }

  const tools = convertTools(body.tools)
  if (tools) out.tools = tools

  const toolChoice = convertToolChoice(body.tool_choice)
  if (toolChoice !== undefined) out.tool_choice = toolChoice

  // Ask Bob to include token usage in the final stream chunk.
  if (out.stream) out.stream_options = { include_usage: true }

  return out
}

function safeParse(value) {
  if (value == null || value === "") return {}
  if (typeof value === "object") return value
  try {
    return JSON.parse(value)
  } catch {
    return {}
  }
}

function toAnthropicUsage(usage) {
  const prompt = num(usage?.prompt_tokens ?? usage?.input_tokens)
  const completion = num(usage?.completion_tokens ?? usage?.output_tokens)
  const details = usage?.prompt_tokens_details ?? usage?.input_tokens_details ?? {}
  const cacheRead = num(details.cached_tokens ?? usage?.cache_read_input_tokens)
  const cacheWrite = num(
    details.cache_creation_tokens ??
      details.cache_write_tokens ??
      usage?.cache_creation_input_tokens ??
      usage?.cache_write_input_tokens,
  )

  return {
    input_tokens: Math.max(0, prompt - cacheRead - cacheWrite),
    output_tokens: completion,
    ...(cacheRead > 0 ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cache_creation_input_tokens: cacheWrite } : {}),
  }
}

/** Convert a non-streaming OpenAI Chat Completions response to an Anthropic message. */
export function openaiToAnthropic(body, model) {
  const choice = body?.choices?.[0] ?? {}
  const message = choice.message ?? {}
  const content = []

  const text = typeof message.content === "string" ? message.content : textFromBlocks(message.content)
  if (text) content.push({ type: "text", text })

  for (const call of message.tool_calls ?? []) {
    if (!call?.function?.name) continue
    content.push({
      type: "tool_use",
      id: call.id ?? `toolu_${content.length}`,
      name: call.function.name,
      input: safeParse(call.function.arguments),
    })
  }

  return {
    id: body?.id ? `msg_${body.id}` : `msg_${Date.now().toString(36)}`,
    type: "message",
    role: "assistant",
    model,
    content: content.length > 0 ? content : [{ type: "text", text: "" }],
    stop_reason: STOP_REASON[choice.finish_reason] ?? "end_turn",
    stop_sequence: null,
    usage: toAnthropicUsage(body?.usage),
  }
}

function sse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/**
 * Translate OpenAI streaming chunks into Anthropic SSE events.
 *
 * Call push() with each parsed OpenAI chunk (or null for [DONE]) and finish()
 * once the upstream stream ends. Both return the SSE text to forward.
 */
export function createAnthropicStreamTranslator({ model, inputTokens = 0 }) {
  let messageId = `msg_${Date.now().toString(36)}`
  let nextIndex = 0
  let textIndex = null
  let textStarted = false
  let finishReason = null
  let outputTokens = 0
  let started = false
  const toolStates = new Map()

  function start() {
    if (started) return ""
    started = true
    return (
      sse("message_start", {
        type: "message_start",
        message: {
          id: messageId,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: inputTokens, output_tokens: 0 },
        },
      }) + sse("ping", { type: "ping" })
    )
  }

  function ensureTextBlock() {
    if (textIndex != null) return ""
    textIndex = nextIndex++
    textStarted = true
    return sse("content_block_start", {
      type: "content_block_start",
      index: textIndex,
      content_block: { type: "text", text: "" },
    })
  }

  function ensureToolBlock(state) {
    if (state.started || !state.name) return ""
    state.started = true
    return sse("content_block_start", {
      type: "content_block_start",
      index: state.blockIndex,
      content_block: { type: "tool_use", id: state.id, name: state.name, input: {} },
    })
  }

  function toolDelta(state, partialJson) {
    return sse("content_block_delta", {
      type: "content_block_delta",
      index: state.blockIndex,
      delta: { type: "input_json_delta", partial_json: partialJson },
    })
  }

  function push(json) {
    if (!started && json?.id) messageId = `msg_${json.id}`
    let out = start()

    if (json?.usage) {
      outputTokens = num(json.usage.completion_tokens ?? json.usage.output_tokens) || outputTokens
    }

    const choice = json?.choices?.[0]
    if (!choice) return out
    const delta = choice.delta ?? {}

    if (typeof delta.content === "string" && delta.content.length > 0) {
      out += ensureTextBlock()
      out += sse("content_block_delta", {
        type: "content_block_delta",
        index: textIndex,
        delta: { type: "text_delta", text: delta.content },
      })
    }

    for (const call of delta.tool_calls ?? []) {
      const key = call.index ?? 0
      let state = toolStates.get(key)
      if (!state) {
        state = {
          blockIndex: nextIndex++,
          id: call.id ?? `toolu_${key}`,
          name: "",
          started: false,
          buffered: "",
        }
        toolStates.set(key, state)
      }

      if (call.id) state.id = call.id
      if (call.function?.name) state.name = call.function.name

      out += ensureToolBlock(state)

      const args = call.function?.arguments
      if (typeof args === "string" && args.length > 0) {
        if (state.started) out += toolDelta(state, args)
        else state.buffered += args
      }

      if (state.started && state.buffered) {
        out += toolDelta(state, state.buffered)
        state.buffered = ""
      }
    }

    if (choice.finish_reason) finishReason = choice.finish_reason
    return out
  }

  function finish(usage) {
    let out = start()
    if (usage) {
      outputTokens = num(usage.completion_tokens ?? usage.output_tokens) || outputTokens
    }

    const blocks = []
    if (textStarted) blocks.push(textIndex)

    for (const state of toolStates.values()) {
      if (!state.started) {
        // The name never arrived in a delta; still emit a complete block.
        state.started = true
        out += sse("content_block_start", {
          type: "content_block_start",
          index: state.blockIndex,
          content_block: {
            type: "tool_use",
            id: state.id,
            name: state.name || "unknown",
            input: {},
          },
        })
        if (state.buffered) {
          out += toolDelta(state, state.buffered)
          state.buffered = ""
        }
      } else if (state.buffered) {
        out += toolDelta(state, state.buffered)
        state.buffered = ""
      }
      blocks.push(state.blockIndex)
    }

    blocks.sort((a, b) => a - b)
    for (const index of blocks) {
      out += sse("content_block_stop", { type: "content_block_stop", index })
    }

    out += sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: STOP_REASON[finishReason] ?? "end_turn", stop_sequence: null },
      usage: { output_tokens: outputTokens },
    })
    out += sse("message_stop", { type: "message_stop" })
    return out
  }

  return { push, finish }
}

/** Split an OpenAI SSE byte stream into parsed JSON payloads (`null` for [DONE]). */
export class OpenAISseParser {
  constructor() {
    this.buffer = ""
  }

  push(chunk) {
    this.buffer = (this.buffer + chunk.toString("utf8")).replace(/\r\n/g, "\n")
    return this.drain(false)
  }

  flush() {
    return this.drain(true)
  }

  drain(final) {
    const events = []
    let index

    while ((index = this.buffer.indexOf("\n\n")) !== -1) {
      const event = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 2)
      this.consume(event, events)
    }

    if (final && this.buffer.trim()) {
      this.consume(this.buffer, events)
      this.buffer = ""
    }

    return events
  }

  consume(event, events) {
    const payload = event
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")

    if (!payload) return
    if (payload === "[DONE]") {
      events.push(null)
      return
    }

    try {
      events.push(JSON.parse(payload))
    } catch {
      // keepalive or non-JSON event
    }
  }
}
