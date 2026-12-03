/**
 * Two conversations forked from one client tool loop.
 *
 * A generic OpenAI client that sends no session header gets a key derived from
 * its loop's first user text and first tool-call id (deriveToolLoopSessionId).
 * When the client forks a conversation, parent and child share that history,
 * so both derive the same key: one durable mapping, one turn lease. Each
 * branch's turn then rewrote the mapping the other needed, every later turn of
 * either replayed the whole history fresh (a full prompt-cache write), and a
 * request arriving during the other branch's turn waited out that turn first.
 *
 * Measured from the SDK calls themselves: a call without `resume` is a fresh
 * replay of the whole history; one with `resume` reads the stored session.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { assistantMessage, resolveMockSdkSessionId } from "./helpers"

interface QueryOptions { resume?: string; resumeSessionAt?: string; sessionId?: string }

let captured: Array<{ options?: QueryOptions }> = []
let holdNext: Promise<void> | undefined
let queryStarted: (() => void) | undefined

installSdkMock(() => ({
  query: (params: { options?: QueryOptions }) => {
    captured.push(params)
    const hold = holdNext
    holdNext = undefined
    const sessionId = resolveMockSdkSessionId(params.options, `fork-lineage-${captured.length}`)
    queryStarted?.()
    return (async function* () {
      if (hold) await hold
      yield { ...assistantMessage([{ type: "text", text: `reply ${captured.length}` }]), session_id: sessionId }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: { tool: () => {}, registerTool: () => ({}) } }),
  tool: () => ({}),
}), "proxy-fork-lineage.test.ts")

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: { tool: () => {}, registerTool: () => ({}) } }),
}))

const { createProxyServer } = await import("../proxy/server")
const { clearSessionCache, lookupSession, routeSessionBranch, sessionBranchKey, SESSION_BRANCH_SLOTS } = await import("../proxy/session/cache")
const { setSessionStoreDir, storeSharedSession } = await import("../proxy/sessionStore")
const { branchForkLineage, computeLineageHash, computeMessageHashes } = await import("../proxy/session/lineage")

const TOOL = {
  type: "function",
  function: {
    name: "read",
    description: "Read a file",
    parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
  },
}

type ChatMessage = Record<string, unknown>

/** 400 messages: an opening prompt, 199 tool rounds and a closing request. */
function sharedPrefix(run: string): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: "user", content: `${run}: audit the repository` }]
  for (let i = 0; i < 199; i++) {
    const id = `${run}-call-${i}`
    messages.push({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read", arguments: `{"file_path":"f${i}"}` } }] })
    messages.push({ role: "tool", tool_call_id: id, content: `contents of f${i}` })
  }
  messages.push({ role: "user", content: "summarise what you found" })
  return messages
}

type Side = "parent" | "child"
type Decision = "fresh" | "resume" | "fork"

function decision(options: QueryOptions | undefined): Decision {
  if (!options?.resume) return "fresh"
  return options.resumeSessionAt ? "fork" : "resume"
}

describe("forked conversations on one derived key", () => {
  let app: { fetch: (request: Request) => Response | Promise<Response> }
  let storeDir: string
  let savedPassthrough: string | undefined

  beforeAll(() => {
    storeDir = mkdtempSync(join(tmpdir(), "meridian-fork-lineage-"))
    setSessionStoreDir(storeDir)
    app = createProxyServer({ port: 0, host: "127.0.0.1", silent: true }).app
  })

  afterAll(() => {
    setSessionStoreDir(null)
    rmSync(storeDir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    // The client this models owns its tool loop.
    savedPassthrough = process.env.MERIDIAN_PASSTHROUGH
    process.env.MERIDIAN_PASSTHROUGH = "1"
    captured = []
    holdNext = undefined
    queryStarted = undefined
    await clearSessionCache()
  })

  afterEach(async () => {
    await clearSessionCache()
    if (savedPassthrough !== undefined) process.env.MERIDIAN_PASSTHROUGH = savedPassthrough
    else delete process.env.MERIDIAN_PASSTHROUGH
  })

  const post = async (messages: ChatMessage[], headers: Record<string, string>) =>
    app.fetch(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "dummy", ...headers },
      body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 200, stream: false, tools: [TOOL], messages }),
    }))

  /** Drives one conversation tree: a shared base turn, then each branch's turns. */
  function harness(run: string, headersFor: (side: Side) => Record<string, string>) {
    const history: Record<Side, ChatMessage[]> = { parent: [], child: [] }
    const decisions: Record<Side, Decision[]> = { parent: [], child: [] }
    let turn = 0

    const reply = async (response: Response): Promise<ChatMessage> => {
      // The body names the failure when a turn is refused.
      if (response.status !== 200) expect(await response.text()).toBe("")
      expect(response.status).toBe(200)
      const json = await response.json() as { choices: Array<{ message: ChatMessage }> }
      return { role: "assistant", content: json.choices[0]!.message.content }
    }

    return {
      decisions,
      async base() {
        const base = sharedPrefix(run)
        const answer = await reply(await post(base, headersFor("parent")))
        history.parent = [...base, answer]
        history.child = [...base, answer]
      },
      /** Sends one turn of a branch; resolves once it is answered. */
      start(side: Side) {
        const messages = [...history[side], { role: "user", content: `${side} turn ${++turn}` }]
        const index = captured.length
        const response = post(messages, headersFor(side))
        return {
          index,
          done: (async () => {
            const answer = await reply(await response)
            history[side] = [...messages, answer]
          })(),
          record() { decisions[side].push(decision(captured[index]?.options)) },
        }
      },
      async turn(side: Side) {
        const sent = this.start(side)
        await sent.done
        sent.record()
      },
    }
  }

  const fresh = (list: Decision[]) => list.filter(d => d === "fresh").length

  function report(name: string, decisions: Record<Side, Decision[]>, crossBranchWaits?: number) {
    console.log(`[fork-lineage] ${name}: parent fresh=${fresh(decisions.parent)} [${decisions.parent.join(",")}]`
      + ` child fresh=${fresh(decisions.child)} [${decisions.child.join(",")}]`
      + (crossBranchWaits === undefined ? "" : ` crossBranchWaits=${crossBranchWaits}`))
  }

  it("interleaved turns keep each branch resumable without a session header", async () => {
    const tree = harness("interleaved", () => ({}))
    await tree.base()
    for (let round = 0; round < 3; round++) {
      await tree.turn("parent")
      await tree.turn("child")
    }
    report("interleaved", tree.decisions)

    // The child's first request forks the parent's session at the reply they
    // share; from then on each branch resumes its own session.
    expect(tree.decisions.parent).toEqual(["resume", "resume", "resume"])
    expect(tree.decisions.child).toEqual(["fork", "resume", "resume"])
  })

  it("keeps both branches resumable across a restart", async () => {
    const tree = harness("restart", () => ({}))
    await tree.base()
    await tree.turn("parent")
    await tree.turn("child")
    // A new instance: nothing in flight or pending, the mappings in the store.
    app = createProxyServer({ port: 0, host: "127.0.0.1", silent: true }).app
    await tree.turn("parent")
    await tree.turn("child")
    report("restart", tree.decisions)

    expect(tree.decisions.parent).toEqual(["resume", "resume"])
    expect(tree.decisions.child).toEqual(["fork", "resume"])
  })

  /** Runs `side`'s turn while the other branch's turn is still in flight. */
  async function overlapped(tree: ReturnType<typeof harness>, held: Side, side: Side): Promise<boolean> {
    let release = () => {}
    holdNext = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { queryStarted = resolve })
    const slow = tree.start(held)
    await started
    queryStarted = undefined
    const quick = tree.start(side)
    const waited = await Promise.race([quick.done.then(() => false), Bun.sleep(1500).then(() => true)])
    release()
    await Promise.all([slow.done, quick.done])
    slow.record()
    quick.record()
    return waited
  }

  it("a branch never waits for, or evicts, the other branch's turn in flight", async () => {
    const tree = harness("overlap", () => ({}))
    await tree.base()
    let crossBranchWaits = 0
    // The child's first turn is in flight when the parent's next one arrives,
    // and so on: each request lands while the other branch holds a turn.
    if (await overlapped(tree, "child", "parent")) crossBranchWaits++
    if (await overlapped(tree, "parent", "child")) crossBranchWaits++
    if (await overlapped(tree, "child", "parent")) crossBranchWaits++
    await tree.turn("child")
    report("overlapped", tree.decisions, crossBranchWaits)

    expect(crossBranchWaits).toBe(0)
    // The child's first turn takes the shared head, so the parent's turn that
    // lands meanwhile resumes that head from a copy: nobody forks or replays.
    expect(tree.decisions.parent).toEqual(["resume", "resume", "resume"])
    expect(tree.decisions.child).toEqual(["resume", "resume", "resume", "resume"])
  })

  it("a distinct x-session-affinity per conversation keeps them fully independent", async () => {
    const keys: Record<Side, string> = { parent: `keyed-parent-${crypto.randomUUID()}`, child: `keyed-child-${crypto.randomUUID()}` }
    const keyed = harness("keyed", side => ({ "x-session-affinity": keys[side] }))
    await keyed.base()
    let crossBranchWaits = 0
    await keyed.turn("parent")
    if (await overlapped(keyed, "parent", "child")) crossBranchWaits++
    if (await overlapped(keyed, "child", "parent")) crossBranchWaits++
    await keyed.turn("child")
    report("keyed", keyed.decisions, crossBranchWaits)

    expect(crossBranchWaits).toBe(0)
    expect(fresh(keyed.decisions.parent)).toBe(0)
    // A key the store has never seen starts its conversation fresh.
    expect(keyed.decisions.child).toEqual(["fresh", "resume", "resume"])
  })
})

// ============================================================
// The routing decision and the branch point, directly
// ============================================================

const user = (content: unknown) => ({ role: "user", content })
const assistant = (content: unknown) => ({ role: "assistant", content })
/** A stored head of three messages; the session's reply sits at index 3. */
const head = [user("q0"), assistant("r0"), user("q1")]
const headState = {
  claudeSessionId: "sdk-head",
  lastAccess: 0,
  messageCount: head.length,
  lineageHash: computeLineageHash(head),
  messageHashes: computeMessageHashes(head),
  sdkMessageUuids: [null, "uuid-r0", null, "uuid-r1"],
}

describe("branchForkLineage", () => {
  it("rolls the stored session back to the last reply the histories share", () => {
    // The stored branch went on past the fork; this one asks something else.
    const stored = { ...headState, messageCount: 5, messageHashes: computeMessageHashes([...head, assistant("r1"), user("parent")]) }
    expect(branchForkLineage(stored, [...head, assistant("r1"), user("child"), user("more")]))
      .toEqual({ type: "undo", session: stored, prefixOverlap: 4, rollbackUuid: "uuid-r1" })
  })

  it("refuses a reply outside the verified prefix, a missing UUID and a pending tool result", () => {
    expect(branchForkLineage(headState, [user("q0"), assistant("edited"), user("q1")])).toBeUndefined()
    expect(branchForkLineage({ ...headState, sdkMessageUuids: [] }, [...head.slice(0, 2), user("other")])).toBeUndefined()
    expect(branchForkLineage(headState, [...head.slice(0, 2), user([{ type: "tool_result", tool_use_id: "t", content: "x" }])]))
      .toBeUndefined()
  })
})

describe("routeSessionBranch", () => {
  let storeDir: string
  let busy = new Set<string>()
  const base = "tool-loop:routing"
  const route = (messages: Array<{ role: string; content: unknown }>) =>
    routeSessionBranch(base, messages, slot => [slot], slot => busy.has(slot))

  beforeAll(() => {
    storeDir = mkdtempSync(join(tmpdir(), "meridian-branch-route-"))
    setSessionStoreDir(storeDir)
  })

  afterAll(() => {
    setSessionStoreDir(null)
    rmSync(storeDir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    busy = new Set()
    await clearSessionCache()
    await storeSharedSession(base, "sdk-head", head.length, headState.lineageHash, headState.messageHashes, headState.sdkMessageUuids)
  })

  const turn = [...head, assistant("r1"), user("next")]

  it("queues a turn behind its own branch's previous turn, still finishing", () => {
    expect(route(turn)).toEqual({ key: base })
    busy.add(base)
    expect(route([...turn, assistant("r2"), user("after")])).toEqual({ key: base })
  })

  it("gives a sibling arriving during the other branch's turn a slot of its own, resuming the shared head", () => {
    route(turn)
    busy.add(base)
    expect(route([...head, assistant("r1"), user("sibling")])).toEqual({ key: sessionBranchKey(base, 1), source: base })
  })

  it("replays rather than resume a busy head that lacks a reply in the history", () => {
    route(turn)
    busy.add(base)
    expect(route([...head, assistant("r1"), user("other"), assistant("not in that session"), user("again")]))
      .toEqual({ key: sessionBranchKey(base, 1) })
  })

  it("queues behind the busy branch whose last route the request extends furthest", async () => {
    expect(route(turn)).toEqual({ key: base })
    // Slot 1 holds that turn, so the next one continues it rather than slot 0.
    await storeSharedSession(sessionBranchKey(base, 1), "sdk-turn", turn.length, computeLineageHash(turn),
      computeMessageHashes(turn), [null, "uuid-r0", null, "uuid-r1", null, "uuid-r2"])
    const next = [...turn, assistant("r2"), user("after")]
    expect(route(next)).toEqual({ key: sessionBranchKey(base, 1) })
    busy.add(base).add(sessionBranchKey(base, 1))
    expect(route([...next, assistant("r3"), user("more")])).toEqual({ key: sessionBranchKey(base, 1) })
  })

  it("forks a slot whose session the request undoes into a slot of its own, tool result and all", async () => {
    // A forked parent returns with its tool result after the child took the
    // key's slot: an undo of the child's head, which only a fork may serve.
    const child = [...head, assistant("r1"), user("child")]
    await storeSharedSession(base, "sdk-child", child.length, computeLineageHash(child), computeMessageHashes(child),
      [null, "uuid-r0", null, "uuid-r1", null, "uuid-r2"])
    expect(route([...head, assistant("r1"), user([{ type: "tool_result", tool_use_id: "t1", content: "done" }])]))
      .toEqual({ key: sessionBranchKey(base, 1), source: base })
  })

  it("queues on the key itself when every slot is busy", () => {
    for (let index = 0; index < SESSION_BRANCH_SLOTS; index++) busy.add(sessionBranchKey(base, index))
    expect(route([...head, assistant("r1"), user("sibling")])).toEqual({ key: base })
  })

  it("takes over the least recently used idle slot when none is empty", async () => {
    const other = (index: number) => [user(`other ${index}`), assistant("x"), user("y")]
    for (let index = 1; index < SESSION_BRANCH_SLOTS; index++) {
      await Bun.sleep(5)
      const messages = other(index)
      await storeSharedSession(sessionBranchKey(base, index), `sdk-other-${index}`, messages.length,
        computeLineageHash(messages), computeMessageHashes(messages), [])
    }
    busy.add(base)
    expect(route([...head, assistant("r1"), user("sibling")])).toEqual({ key: sessionBranchKey(base, 1), source: base })
  })

  it("logs a branch fork as a fork, never as a fresh replay", async () => {
    const parent = [...head, assistant("r1"), user("parent")]
    await storeSharedSession(base, "sdk-parent", parent.length, computeLineageHash(parent), computeMessageHashes(parent),
      [null, "uuid-r0", null, "uuid-r1", null, "uuid-r2"])
    const logged = spyOn(console, "error").mockImplementation(() => {})
    try {
      const result = lookupSession(base, [...head, assistant("r1"), user("child"), user("more")], undefined, { branchFork: true })
      expect(result).toMatchObject({ type: "undo", rollbackUuid: "uuid-r1" })
      const lines = logged.mock.calls.map(call => String(call[0]))
      expect(lines.filter(line => line.includes("fresh replay") && !line.includes("instead of a fresh replay"))).toEqual([])
      expect(lines.filter(line => line.includes("Branch fork"))).toHaveLength(1)
      expect(lines.find(line => line.includes("Branch fork"))).toContain("stored verdict")
    } finally {
      logged.mockRestore()
    }
  })

  it("forks the slot sharing the most history when none continues, and never evicts it", async () => {
    const parent = [...head, assistant("r1"), user("parent")]
    await storeSharedSession(base, "sdk-parent", parent.length, computeLineageHash(parent), computeMessageHashes(parent),
      [null, "uuid-r0", null, "uuid-r1", null, "uuid-r2"])
    expect(route([...head, assistant("r1"), user("child")])).toEqual({ key: sessionBranchKey(base, 1), source: base })
  })
})
