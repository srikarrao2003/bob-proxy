#!/usr/bin/env node
/**
 * Show Bob token usage and credits, aggregated per OpenCode session.
 *
 *   node scripts/usage.mjs                 # all sessions
 *   node scripts/usage.mjs ses_abc123      # one session, one row per request
 *   node scripts/usage.mjs --json          # machine-readable
 *
 * Reads the JSONL written by bob-serve, so it works even when the proxy is
 * stopped. Override the location with BOB_USAGE_DIR.
 */

import { USAGE_FILE, readUsage, summarize } from "../src/usage.mjs"

const argv = process.argv.slice(2)
const asJson = argv.includes("--json")
const session = argv.find((arg) => !arg.startsWith("-"))

const fmtInt = (value) => Number(value ?? 0).toLocaleString("en-US")
const fmtUsd = (value) => `$${Number(value ?? 0).toFixed(6)}`

function fmtTime(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return "-"
  const pad = (n) => String(n).padStart(2, "0")
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function table(headers, rows, align = []) {
  const widths = headers.map((header, index) =>
    Math.max(String(header).length, ...rows.map((row) => String(row[index] ?? "").length)),
  )
  const line = (cells) =>
    cells
      .map((cell, index) => {
        const text = String(cell ?? "")
        return align[index] === "right" ? text.padStart(widths[index]) : text.padEnd(widths[index])
      })
      .join("  ")
      .trimEnd()
  console.log(line(headers))
  console.log(widths.map((width) => "-".repeat(width)).join("  "))
  for (const row of rows) console.log(line(row))
}

const records = readUsage()

if (records.length === 0) {
  console.log(`no Bob usage recorded yet (${USAGE_FILE})`)
  process.exit(0)
}

if (session) {
  const mine = records.filter((record) => record.session === session)
  if (mine.length === 0) {
    console.error(`no usage recorded for session ${session}`)
    process.exit(1)
  }

  const summary = summarize(mine)
  if (asJson) {
    console.log(JSON.stringify({ ...summary, events: mine }, null, 2))
    process.exit(0)
  }

  const totals = summary.totals
  console.log(`session   ${session}`)
  console.log(`usage     ${USAGE_FILE}`)
  console.log(
    `total     ${totals.requests} requests · input ${fmtInt(totals.input)} · cache read ${fmtInt(
      totals.cache.read,
    )} · cache write ${fmtInt(totals.cache.write)} · output ${fmtInt(totals.output)} · ${fmtUsd(
      totals.credits,
    )}`,
  )
  console.log()

  table(
    ["TIME", "MODEL", "STREAM", "INPUT", "CACHE-R", "CACHE-W", "OUTPUT", "CREDITS"],
    mine.map((record) => [
      fmtTime(record.ts),
      record.model ?? "-",
      record.stream ? "yes" : "no",
      fmtInt(record.usage?.input),
      fmtInt(record.usage?.cache?.read),
      fmtInt(record.usage?.cache?.write),
      fmtInt(record.usage?.output),
      fmtUsd(record.credits),
    ]),
    [null, null, null, "right", "right", "right", "right", "right"],
  )
  process.exit(0)
}

const summary = summarize(records)

if (asJson) {
  console.log(JSON.stringify(summary, null, 2))
  process.exit(0)
}

console.log(`usage     ${USAGE_FILE}`)
console.log(
  `${summary.totals.requests} requests · ${summary.sessions.length} sessions · ${fmtInt(
    summary.totals.tokens,
  )} tokens · ${fmtUsd(summary.totals.credits)}`,
)
console.log()

table(
  ["SESSION", "MODEL", "REQ", "INPUT", "CACHE-R", "CACHE-W", "OUTPUT", "CREDITS", "LAST"],
  summary.sessions.map((row) => [
    row.session,
    row.models.join(",") || "-",
    fmtInt(row.totals.requests),
    fmtInt(row.totals.input),
    fmtInt(row.totals.cache.read),
    fmtInt(row.totals.cache.write),
    fmtInt(row.totals.output),
    fmtUsd(row.totals.credits),
    fmtTime(row.last),
  ]),
  [null, null, "right", "right", "right", "right", "right", "right", null],
)

console.log()
table(
  ["TOTAL", "REQ", "INPUT", "CACHE-R", "CACHE-W", "OUTPUT", "CREDITS"],
  [
    [
      "",
      fmtInt(summary.totals.requests),
      fmtInt(summary.totals.input),
      fmtInt(summary.totals.cache.read),
      fmtInt(summary.totals.cache.write),
      fmtInt(summary.totals.output),
      fmtUsd(summary.totals.credits),
    ],
  ],
  [null, "right", "right", "right", "right", "right", "right"],
)
