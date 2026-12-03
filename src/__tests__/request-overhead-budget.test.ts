/**
 * Proxy overhead of a long agent turn as the session store fills up.
 *
 * Turns of a 450-message OpenAI-format conversation (~1.5 MB with tool calls)
 * run through the HTTP layer with a mocked SDK, first on an empty store, then
 * on a store and transcript sidecar seeded to the size a busy proxy reaches
 * (5,000 mappings, each pinning a live transcript). The metric is the one
 * telemetry records: wall time minus queue waits minus the SDK call.
 *
 * Bookkeeping that grew with the store once dominated it: each lifecycle step
 * re-validated the whole sidecar and each GC pin collection re-walked and
 * re-hashed every mapping, so a full store cost about seven times an empty
 * one per turn. The budget is that ratio, which a slow runner does not move.
 */
import { describe, it, expect, afterAll } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { assistantMessage, blockStop, messageDelta, messageStart, messageStop, resolveMockSdkSessionId, textBlockStart, textDelta } from "./helpers"

const REPLY = "Done."
const SEEDED_MAPPINGS = 5_000
const ROUNDS = 5
// Measured: ~2.8x after the fix, ~6.5-7.5x before it.
const MAX_FULL_TO_EMPTY_RATIO = 4.5

installSdkMock(() => ({
  query: (params: any) => {
    const sessionId = resolveMockSdkSessionId(params?.options, "overhead-session")
    return (async function* () {
      if (typeof params.prompt !== "string") for await (const _ of params.prompt) { /* drain */ }
      for (const message of [
        messageStart(), textBlockStart(0), textDelta(0, REPLY), blockStop(0), messageDelta("end_turn"), messageStop(),
        assistantMessage([{ type: "text", text: REPLY }]),
        { type: "result", subtype: "success", is_error: false, result: REPLY, usage: { input_tokens: 10, output_tokens: 5 } },
      ]) yield { ...message, session_id: sessionId }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "overhead", instance: { tool: () => {}, registerTool: () => ({}) } }),
  tool: () => ({}),
}), "request-overhead-budget.test.ts")

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: { tool: () => {}, registerTool: () => ({}) } }),
}))

const { createProxyServer } = await import("../proxy/server")
const { setSessionStoreDir, parseStoreDocument, serializeLegacyStore } = await import("../proxy/sessionStore")
const { telemetryStore } = await import("../telemetry")

const SESSION_DIR = mkdtempSync(join(tmpdir(), "meridian-overhead-"))
setSessionStoreDir(SESSION_DIR)

function filler(length: number, seed: number): string {
  let text = ""
  while (text.length < length) text += `line ${seed} of tool output: const value${seed} = compute(${text.length});\n`
  return text.slice(0, length)
}

/** An agent loop: system prompt, then tool call / tool result pairs. */
function history(count: number): unknown[] {
  const messages: unknown[] = [{ role: "system", content: filler(24_000, 0) }, { role: "user", content: "Refactor the parser module." }]
  for (let i = 0; messages.length < count - 1; i++) {
    const id = `call_${i.toString(36).padStart(8, "0")}`
    messages.push({
      role: "assistant",
      content: i % 3 === 0 ? filler(400, i) : null,
      tool_calls: [{ id, type: "function", function: { name: `tool_${i % 94}`, arguments: JSON.stringify({ path: `src/file${i}.ts` }) } }],
    })
    messages.push({ role: "tool", tool_call_id: id, content: filler(6_500, i) })
  }
  messages.push({ role: "user", content: "Continue." })
  return messages.slice(0, count)
}

const TOOLS = Array.from({ length: 94 }, (_, i) => ({
  type: "function",
  function: {
    name: `tool_${i}`,
    description: `Tool ${i}. `.repeat(20),
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
}))

/** Clone the existing mappings' shape into a production-sized store, each
 *  clone pinning its own live transcript the way a long-lived proxy's do. */
function seedStore(mappings: number): void {
  const storePath = join(SESSION_DIR, "sessions.json")
  const sidecarPath = join(SESSION_DIR, "session-gc.json")
  const document = parseStoreDocument(readFileSync(storePath, "utf8"))
  const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"))
  const template = Object.values(document.sessions)[0]!
  const transcript = template.currentTranscript!
  const sessions = { ...document.sessions }
  const now = Date.now()
  for (let i = 0; i < mappings; i++) {
    const messages = i % 25 === 0 ? 450 : 12
    const sessionId = crypto.randomUUID()
    const locator = { sessionId, configDir: transcript.configDir, projectDir: transcript.projectDir }
    const key = createHash("sha256").update(locator.configDir).update("\0").update(sessionId).digest("hex")
    const counter = (sidecar.meta.fenceSlots[key.slice(0, 4)] ?? 0) + 1
    sidecar.meta.fenceSlots[key.slice(0, 4)] = counter
    const generation = `r:${key}:${counter}`
    sidecar.resources[key] = { key, generation, locator, state: "live", createdAt: now, updatedAt: now, attempts: 0 }
    const pick = <T>(values: T[] | undefined): T[] => Array.from({ length: messages }, (_, j) => values![j % values!.length]!)
    sessions[`seed-${i}`] = {
      ...template,
      claudeSessionId: sessionId,
      generationId: crypto.randomUUID(),
      messageCount: messages,
      messageHashes: pick(template.messageHashes),
      messageBlockHashes: pick(template.messageBlockHashes),
      sdkMessageUuids: pick(template.sdkMessageUuids),
      currentTranscript: { ...locator, lifecycleGeneration: generation },
    }
  }
  writeFileSync(storePath, serializeLegacyStore({ sessions, meta: document.meta }))
  writeFileSync(sidecarPath, `${JSON.stringify(sidecar)}\n`)
}

const proxies: ReturnType<typeof createProxyServer>[] = []
afterAll(async () => {
  for (const proxy of proxies) await proxy.closeBackend?.()
  rmSync(SESSION_DIR, { recursive: true, force: true })
})

type App = ReturnType<typeof createProxyServer>["app"]

async function turn(app: App, messages: unknown[], key: string) {
  const response = await app.fetch(new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-session-affinity": key },
    body: JSON.stringify({ model: "claude-opus-4-5", stream: true, messages, tools: TOOLS }),
  }))
  expect(response.status).toBe(200)
  await response.text()
  return telemetryStore.getRecent({ limit: 1 })[0]!
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!

/** Median overhead of a fresh 448-message turn and of its resume. */
async function measure(app: App, opening: unknown[], resumed: unknown[], label: string) {
  const overhead = { new: [] as number[], continuation: [] as number[] }
  for (let round = 0; round < ROUNDS; round++) {
    const first = await turn(app, opening, `${label}-${round}`)
    const second = await turn(app, resumed, `${label}-${round}`)
    expect(first.lineageType).toBe("new")
    expect(second.lineageType).toBe("continuation")
    overhead.new.push(first.proxyOverheadMs)
    overhead.continuation.push(second.proxyOverheadMs)
  }
  return { new: median(overhead.new), continuation: median(overhead.continuation) }
}

describe("request overhead budget", () => {
  it("keeps 450-message turns on a 5,000-mapping store within a fixed multiple of an empty store", async () => {
    const proxy = createProxyServer({ port: 0, host: "127.0.0.1" })
    proxies.push(proxy)
    const opening = history(448)
    const resumed = [...opening, { role: "assistant", content: REPLY }, { role: "user", content: "Next." }]
    expect(JSON.stringify(resumed).length).toBeGreaterThan(1_400_000)

    await turn(proxy.app, opening, "warmup")
    const empty = await measure(proxy.app, opening, resumed, "empty")
    seedStore(SEEDED_MAPPINGS)
    const full = await measure(proxy.app, opening, resumed, "full")

    const summary = `overhead ms empty/full: new ${empty.new}/${full.new}, resumed ${empty.continuation}/${full.continuation}`
    expect(full.new / empty.new, summary).toBeLessThan(MAX_FULL_TO_EMPTY_RATIO)
    expect(full.continuation / empty.continuation, summary).toBeLessThan(MAX_FULL_TO_EMPTY_RATIO)
  }, 60_000)
})
