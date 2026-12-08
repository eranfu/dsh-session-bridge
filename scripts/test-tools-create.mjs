#!/usr/bin/env node
/**
 * Regression tests for `session_bridge_create` (src/tools.ts + src/session-create.ts).
 *
 * The create path was refactored into a shared `createBridgeSession()` because the
 * watchdog's loop transfer must create its successor session EXACTLY the same way
 * the tool does (target cwd resolution → native creation → workspace accounting →
 * registry record → optional first prompt + anchor). A silent divergence there
 * would produce successor sessions missing a field or with the wrong accounting.
 *
 * Creation goes through the Host's native Session Controller (src/session-lifecycle.js),
 * so this harness stubs that contract instead of `agents.create`: the created agent
 * carries its own model owner (current/select), and a caller's route is inherited
 * from that owner rather than from a request header. There is no raw `agents.create`
 * fallback — a missing native capability must fail before anything is published.
 *
 * Drives the real registered handler via Node type stripping: `npm test`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerBridgeTools } from '../src/tools.ts'
import { modelOwner, nativeController } from './native-controller-fixture.mjs'

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log('PASS ' + name)
  } catch (error) {
    failed += 1
    console.error('FAIL ' + name)
    console.error('     ' + (error instanceof Error ? error.message : String(error)))
  }
}

function tolerantCtx() {
  const target = {}
  return new Proxy(target, {
    get: (obj, prop) => {
      if (prop === 'then') return undefined
      if (!(prop in obj)) obj[prop] = () => undefined
      return obj[prop]
    },
  })
}

const WS = { id: 'ws-1', path: 'D:/ws-one', sessionIds: [] }
const CALLER_ROUTE = { provider: 'caller-provider', model: 'caller-model', reasoningEffort: 'high' }
const EXPLICIT_ROUTE = { provider: 'p1', model: 'm1' }
const CATALOG = { 'reasoner': { efforts: ['low', 'medium', 'high'], defaultEffort: 'low' }, 'plain': {} }

function harness(options = {}) {
  const registered = new Map()
  const events = []
  const records = []
  const touches = []
  const followups = []
  const attached = []
  const rawCreateCalls = []

  const caller = {
    id: 'caller',
    status: 'running',
    ctx: tolerantCtx(),
    model: modelOwner(CALLER_ROUTE),
    session: {
      id: 'caller',
      header: { cwd: options.callerCwd ?? 'D:/caller' },
      snapshotEvents: () => [],
    },
  }

  const published = []
  const native = nativeController({
    createThrows: options.createThrows === true,
    ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
    publish(sessionId, cwd) {
      const agent = {
        id: sessionId,
        status: 'idle',
        ctx: tolerantCtx(),
        session: {
          id: sessionId,
          header: { cwd },
          // A freshly created session reports its last event position; maxSeq reads
          // the snapshot, so an empty log yields -1 and the anchor is reported.
          get seq() { return events.length === 0 ? 0 : events[events.length - 1].seq + 1 },
          snapshotEvents: () => events,
        },
        followup(message) {
          followups.push(message)
          // Simulate the model answering the first prompt: the tool's wait must see a
          // NEW event after the baseline it captured before the prompt was sent.
          events.push({ seq: events.length, time: Date.now(), type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'pong' }] } } })
        },
      }
      published.push(agent)
      // rc.5 create publishes the agent first; the adapter then reads it back
      // through ctx.agents.get(), so it must be live at that point.
      live.set(sessionId, agent)
      return agent
    },
  })

  const live = new Map([[caller.id, caller]])
  const ctx = {
    // The coordination registrar injects storageDomain; the tool set cannot be
    // registered without a scope that provides it.
    inject(_names, callback) {
      callback({
        storageDomain: {
          async open() {
            const rows = new Map()
            return {
              table: () => ({
                async insert(row) { rows.set(row.id, row); return row },
                async get(id) { return rows.get(id) },
                async update(id, patch) { const row = rows.get(id); if (row) Object.assign(row, patch); return row },
                async delete(id) { rows.delete(id) },
                async query() { return [...rows.values()] },
                async list() { return [...rows.values()] },
              }),
              async close() {},
            }
          },
        },
        effect() {},
      })
    },
    tools: { register: (tool) => { registered.set(tool.name, tool) } },

    get: (name) => {
      if (name === 'teamConnectorReadback') {
        // Absent unless a test supplies it: absence must read as unobserved.
        if (options.connectors === undefined) return undefined;
        return {
          inspectRequired: () => options.connectors,
          // The owner owns the first task when a connector is required; it is the
          // only thing that can request the missing authorization.
          ...(options.firstTask === undefined ? {} : {
            beginFirstTask: async (agent, request) => options.firstTask({ ...request, sessionId: agent.id }),
          }),
        };
      }
      if (name === 'workingDirectory' && options.directoryFails === true) {
        // Present only for the failure case: entering the directory throws, which
        // must withhold the first prompt rather than send it somewhere else.
        return {
          async set(_agent, dir) { throw new Error('cannot enter ' + dir) },
          get: () => 'X:/elsewhere',
        };
      }
      if (name !== 'sessionController') return undefined;
      if (options.native === false) return undefined;
      // create({ title }) also reaches the official rename service.
      return { ...native.controller, rename: options.rename ?? (async (request) => ({ title: request.title, seq: 11 })) };
    },
    llm: native.llm,
    agents: {
      get: (id) => live.get(id),
      list: () => [...live.values()],
      // Kept only to prove the bridge never falls back to raw creation.
      create: async (createOptions) => { rawCreateCalls.push(createOptions); throw new Error('raw agents.create must not be used') },
      roots: () => [...live.values()],
      isOwnedBy: () => false,
    },
    workspaceRegistry: (() => {
      // A test may point the workspace at a real temporary directory.
      const ws = options.workspacePath === undefined ? WS : { ...WS, path: options.workspacePath }
      return {
        get: (id) => (id === ws.id ? ws : undefined),
        list: () => [ws],
        resolveByPath: async (cwd) => (cwd === ws.path
          ? { id: ws.id, path: ws.path, attachSession: async (sessionId) => { attached.push(sessionId) } }
          : undefined),
        archivedSessionIds: [],
      }
    })(),
    agentPresets: {
      composedPreset: () => 'caller-preset',
      composeFrom: () => 'caller-preset',
      mount: async () => undefined,
    },
    sessionPersistence: { open: async () => { throw new Error('not used') } },
    setInterval: () => 0,
    clearInterval: () => {},
    effect: () => {},
    on: () => () => {},
  }
  const registry = {
    record(entry) { records.push(entry) },
    touch(id) { touches.push(id) },
    all: async () => [],
    load: async () => {},
    persist: async () => {},
  }
  const monitor = { dispose() {}, start() {}, stop: () => false, list: () => [] }
  const favorites = { list: async () => [], has: async () => false, set: async () => ({ sessionIds: [], updatedAt: 0 }) }
  registerBridgeTools({ ctx, registry, monitor, favorites, policy: { loopGuard: false }, archive: {} })
  return {
    registered, caller, native, published, records, touches, followups, attached, rawCreateCalls,
    get createCalls() { return native.calls.create },
    // Creation requires a creator-chosen route; tests that are not about routing get
    // an explicit one (absent from any catalog, so it resolves unchanged). runRaw sends
    // exactly the given arguments.
    async run(args, withCaller = false) {
      return this.runRaw({ ...EXPLICIT_ROUTE, ...args }, withCaller)
    },
    async runRaw(args, withCaller = false) {
      const exec = {
        ...(withCaller ? { agent: caller } : {}),
        signal: new AbortController().signal,
      }
      return registered.get('session_bridge_create').execute(args, exec)
    },
  }
}

// --- creation contract ---------------------------------------------------------
await test('create: cwd target, first prompt, anchor and registry record', async () => {
  const h = harness()
  // A first prompt is attributed to the exact live caller, so pass one.
  const created = await h.run({ cwd: 'D:/target', prompt: '做 X', title: '任务会话' }, true)
  assert.match(created.sessionId, /^sb-/)
  assert.equal(created.cwd, 'D:/target')
  assert.equal(created.title, '任务会话')
  // The anchor is the maxSeq captured BEFORE the prompt; a brand-new session has an
  // empty log, so maxSeq is -1 — the same "count every event from the start" sentinel
  // session_bridge_wait documents.
  assert.equal(created.sinceSeq, -1)
  assert.equal(created.reply, undefined, 'waitForReply defaults to false')

  assert.equal(h.createCalls.length, 1)
  assert.equal(h.createCalls[0].sessionId, created.sessionId)
  assert.equal(h.createCalls[0].cwd, 'D:/target')
  assert.equal(h.followups.length, 1, 'first prompt delivered once')
  const firstText = h.followups[0].content[0].text
  assert.match(firstText, /^来源会话：/, 'the first prompt is an attributed relay')
  assert.match(firstText, /做 X$/, 'the prompt body is intact')
  assert.deepEqual(h.touches, [created.sessionId])
  assert.equal(h.records.length, 1)
  assert.equal(h.records[0].sessionId, created.sessionId)
  assert.equal(h.records[0].source, 'create')
  assert.equal(h.records[0].title, '任务会话')
  assert.equal(h.records[0].cwd, 'D:/target')
  assert.deepEqual(h.rawCreateCalls, [], 'creation never falls back to raw agents.create')
})

await test('create: no prompt means no followup, no anchor and no touch', async () => {
  const h = harness()
  const created = await h.run({ cwd: 'D:/target' })
  assert.equal(h.followups.length, 0)
  assert.equal(h.touches.length, 0)
  assert.equal(created.sinceSeq, undefined, 'nothing was sent, so there is no anchor')
  assert.equal(JSON.parse(JSON.stringify(created)).sinceSeq, undefined)
})

await test('create: an empty prompt is treated as no prompt', async () => {
  const h = harness()
  const created = await h.run({ cwd: 'D:/target', prompt: '   ' })
  assert.equal(h.followups.length, 0)
  assert.equal(created.sinceSeq, undefined)
})

await test('create: workspace accounting follows the resolved cwd', async () => {
  const h = harness()
  const created = await h.run({ cwd: 'D:/ws-one' })
  assert.equal(created.workspaceId, 'ws-1')
  assert.deepEqual(h.attached, [created.sessionId], 'session attached to its workspace')
  assert.equal(h.records[0].workspaceId, 'ws-1')
})

await test('create: workspaceId resolves to the workspace path', async () => {
  const h = harness()
  const created = await h.run({ workspaceId: 'ws-1' })
  assert.equal(created.cwd, 'D:/ws-one')
  assert.equal(created.workspaceId, 'ws-1')
})

await test('create: an unknown workspaceId is rejected before creating anything', async () => {
  const h = harness()
  await assert.rejects(() => h.run({ workspaceId: 'nope' }), /workspace not found: nope/)
  assert.equal(h.createCalls.length, 0)
})

await test('create: with no target and no caller cwd it refuses to guess', async () => {
  const h = harness()
  await assert.rejects(() => h.run({}), /cannot determine target working directory/)
  assert.equal(h.createCalls.length, 0)
})

// --- model / preset ownership through the native create entry -------------------
// The native create entry owns blank-root composition: the bridge does not borrow
// the caller's route or preset for a new session, and an explicit request is
// validated by the target's own model owner before any first prompt.
await test('create: a missing provider or model is refused before anything is created', async () => {
  for (const args of [{}, { provider: 'p1' }, { model: 'm1' }, { provider: ' ', model: 'm1' }, { provider: 'p1', model: '' }]) {
    const h = harness()
    await assert.rejects(() => h.runRaw({ cwd: 'D:/target', prompt: 'x', ...args }, true), /requires an explicit (provider|model)|missing required property "(provider|model)"/)
    assert.equal(h.createCalls.length, 0, 'no session for ' + JSON.stringify(args))
    assert.equal(h.published.length, 0)
    assert.equal(h.records.length, 0)
    assert.equal(h.followups.length, 0, 'the first task is never sent')
  }
})

await test('create: a model with efforts requires an explicit effort; the catalog default is never applied', async () => {
  const h = harness({ catalog: CATALOG })
  await assert.rejects(() => h.runRaw({ cwd: 'D:/target', provider: 'p', model: 'reasoner' }, true), /requires an explicit reasoningEffort .*catalog default "low"/)
  assert.equal(h.createCalls.length, 0)
  assert.equal(h.published.length, 0)
})

await test('create: an unsupported or blank effort is refused before anything is created', async () => {
  for (const args of [{ model: 'reasoner', reasoningEffort: 'xhigh' }, { model: 'plain', reasoningEffort: 'low' }, { model: 'reasoner', reasoningEffort: ' ' }]) {
    const h = harness({ catalog: CATALOG })
    await assert.rejects(() => h.runRaw({ cwd: 'D:/target', provider: 'p', ...args }, true), /Nothing was created/)
    assert.equal(h.createCalls.length, 0, 'no session for ' + JSON.stringify(args))
  }
})

await test('create: the chosen effort and a model without efforts are both honoured exactly', async () => {
  const h = harness({ catalog: CATALOG })
  const a = await h.runRaw({ cwd: 'D:/target', provider: 'p', model: 'reasoner', reasoningEffort: 'high' }, true)
  assert.deepEqual(a.settings.selection, { provider: 'p', model: 'reasoner', reasoningEffort: 'high' })
  const b = await h.runRaw({ cwd: 'D:/target', provider: 'p', model: 'plain' }, true)
  assert.deepEqual(b.settings.selection, { provider: 'p', model: 'plain' })
  assert.equal(h.createCalls.length, 2)
})

await test('create: the caller route is never inherited', async () => {
  const h = harness()
  await h.run({ cwd: 'D:/target' }, true)
  assert.deepEqual(h.published[0].model.current(), EXPLICIT_ROUTE, 'only the creator-chosen route applies')
  assert.equal(h.records[0].provider, 'p1')
  assert.equal(h.records[0].model, 'm1')
})

await test('create: an explicit route is applied to the new session and validated', async () => {
  const h = harness()
  await h.run({ cwd: 'D:/target', provider: 'p2', model: 'm2', reasoningEffort: 'low' }, true)
  assert.deepEqual(h.published[0].model.current(), { provider: 'p2', model: 'm2', reasoningEffort: 'low' })
  assert.deepEqual(h.native.calls.requireModel, [{ sessionId: h.published[0].id, provider: 'p2', model: 'm2', reasoningEffort: 'low' }],
    'the target model owner validates the requested route')
})

await test('create: an explicit agentPreset is requested and read back', async () => {
  const h = harness()
  await h.run({ cwd: 'D:/target', agentPreset: 'reviewer' }, true)
  assert.deepEqual(h.native.calls.create.map((call) => call.agentPreset), ['reviewer'])
})

await test('create: without a preset the native default applies and no preset is asserted', async () => {
  const h = harness()
  await h.run({ cwd: 'D:/target' })
  assert.deepEqual(h.published[0].model.current(), EXPLICIT_ROUTE)
  assert.deepEqual(h.native.calls.create.map((call) => call.agentPreset), [undefined], 'no caller preset is borrowed')
})

// --- first prompt is withheld rather than sent into a broken session ----------
await test('create: the settings readback names every field the caller needs', async () => {
  const h = harness()
  const created = await h.run({ cwd: 'D:/target', provider: 'p2', model: 'm2' }, true)
  assert.ok(created.settings !== undefined, 'the readback is reported')
  assert.equal(created.settings.firstPrompt, 'not-requested', 'no prompt was asked for')
  assert.deepEqual(created.settings.selection, { provider: 'p2', model: 'm2' })
  assert.deepEqual(created.settings.connectors, [])
  assert.equal(created.settings.teamwork, undefined, 'unrequested Team mode is absent, not false')
})

await test('create: a missing connector is never dispatched by the bridge itself', async () => {
  const h = harness({
    connectors: [{ id: 'github', state: 'not-enabled' }],
    firstTask: (request) => ({ sessionId: request.sessionId, messageId: request.input.id, phase: 'waiting' }),
  })
  const created = await h.run({ cwd: 'D:/target', prompt: '做 X', requiredConnectors: ['github'] }, true)
  assert.equal(created.settings.firstPrompt, 'pending-connectors')
  assert.deepEqual(created.settings.connectors, [{ id: 'github', state: 'not-enabled' }])
  assert.equal(h.followups.length, 0, 'the assignment was not dispatched into a session that cannot do it')
})

await test('create: a configured connector is submitted through the owner', async () => {
  const h = harness({
    connectors: [{ id: 'github', state: 'configured' }],
    firstTask: (request) => ({ sessionId: request.sessionId, messageId: request.input.id, phase: 'submitted' }),
  })
  const created = await h.run({ cwd: 'D:/target', prompt: '做 X', requiredConnectors: ['github'] }, true)
  assert.equal(created.settings.firstPrompt, 'submitted')
  assert.equal(h.followups.length, 0, 'the owner dispatched it')
})

// --- the connector owner owns the first task when a connector is required ------
// With requiredConnectors the bridge does not dispatch the first task itself: the
// connector owner does, because it is the only thing that can request the missing
// authorization and knows when admission actually happened.
await test('create: pending connectors keep the task for a later continuation', async () => {
  const h = harness({
    connectors: [{ id: 'github', state: 'not-enabled' }],
    firstTask: (request) => ({ sessionId: request.sessionId, messageId: request.input.id, phase: 'waiting' }),
  })
  const created = await h.run({ cwd: 'D:/target', prompt: '做 X', requiredConnectors: ['github'] }, true)
  assert.equal(created.settings.firstPrompt, 'pending-connectors')
  assert.equal(h.followups.length, 0, 'the bridge did not dispatch the task itself')
  assert.equal(created.baselineSeq, undefined, 'no baseline for a task that was not submitted')
})

await test('create: the owner reports admission and then the task is submitted', async () => {
  const h = harness({
    connectors: [{ id: 'github', state: 'configured' }],
    firstTask: (request) => ({ sessionId: request.sessionId, messageId: request.input.id, phase: 'submitted' }),
  })
  const created = await h.run({ cwd: 'D:/target', prompt: '做 X', requiredConnectors: ['github'] }, true)
  assert.equal(created.settings.firstPrompt, 'submitted')
  assert.equal(h.followups.length, 0, 'the owner dispatched it, not the bridge')
  assert.equal(created.sinceSeq, -1, 'the anchor is the pre-prompt position of a session with no events yet')
  assert.deepEqual(h.touches, [created.sessionId])
})

await test('create: a stopped decision is reported as stopped, not as delivered', async () => {
  const h = harness({
    connectors: [{ id: 'github', state: 'not-enabled' }],
    firstTask: (request) => ({ sessionId: request.sessionId, messageId: request.input.id, phase: 'stopped' }),
  })
  const created = await h.run({ cwd: 'D:/target', prompt: '做 X', requiredConnectors: ['github'] }, true)
  assert.equal(created.settings.firstPrompt, 'stopped-connectors')
  assert.equal(created.baselineSeq, undefined)
})

await test('create: a receipt for another session or message is not trusted', async () => {
  const h = harness({
    connectors: [{ id: 'github', state: 'configured' }],
    firstTask: () => ({ sessionId: 'someone-else', messageId: 'other', phase: 'submitted' }),
  })
  const created = await h.run({ cwd: 'D:/target', prompt: '做 X', requiredConnectors: ['github'] }, true)
  assert.equal(created.settings.firstPrompt, 'connector-delivery-unknown',
    'a mismatched receipt is unknown, never submitted')
  assert.equal(created.baselineSeq, undefined, 'no anchor is claimed for an unconfirmed send')
})

await test('create: an owner that throws leaves the delivery unknown and does not retry', async () => {
  const h = harness({
    connectors: [{ id: 'github', state: 'configured' }],
    firstTask: () => { throw new Error('owner unavailable') },
  })
  const created = await h.run({ cwd: 'D:/target', prompt: '做 X', requiredConnectors: ['github'] }, true)
  assert.equal(created.settings.firstPrompt, 'connector-delivery-unknown')
  assert.equal(h.followups.length, 0, 'nothing was retried through the bridge path')
})

await test('create: a connector request without a first-task owner cannot confirm delivery', async () => {
  const h = harness({ connectors: [{ id: 'github', state: 'configured' }] })
  const created = await h.run({ cwd: 'D:/target', prompt: '做 X', requiredConnectors: ['github'] }, true)
  assert.equal(created.settings.firstPrompt, 'connector-owner-unavailable')
  assert.equal(h.followups.length, 0)
})

await test('create: a working-directory failure withholds the first prompt', async () => {
  // A real directory tree, because the planner resolves paths on disk.
  const root = mkdtempSync(join(tmpdir(), 'sb-create-dir-'))
  const workspacePath = join(root, 'project')
  const subPath = join(workspacePath, 'packages', 'app')
  mkdirSync(subPath, { recursive: true })
  try {
    const h = harness({ directoryFails: true, workspacePath })
    const created = await h.run({ workspaceId: 'ws-1', cwd: subPath, prompt: '做 X' }, true)
    assert.equal(created.settings.firstPrompt, 'withheld-directory',
      'the assignment is withheld when the session could not enter its directory')
    assert.equal(h.followups.length, 0, 'nothing was dispatched into the wrong directory')
    assert.ok(created.workingDirectoryError !== undefined, 'the failure is reported for the caller')
  } finally {
    rmSync(root, { recursive: true, force: false })
  }
})

await test('create: a missing native controller fails before creation, with no raw fallback', async () => {
  const h = harness({ native: false })
  // With no caller, an unattributable first prompt is already refused, which is\n  // the earliest correct failure; without a prompt the native check fires.\n  await assert.rejects(() => h.run({ cwd: 'D:/target', prompt: '做 X' }), /requires an agent caller for sender attribution/)\n  await assert.rejects(() => h.run({ cwd: 'D:/target' }), /native lifecycle requires DSH 0\\.2\\.2-rc\\.1 contract: sessionController\\.resolveAgent/)
  assert.deepEqual(h.rawCreateCalls, [])
  assert.equal(h.published.length, 0, 'nothing was published')
  assert.equal(h.followups.length, 0, 'no prompt was dispatched')
})

await test('create: a native creation failure is reported once and never retried', async () => {
  const h = harness({ createThrows: true })
  await assert.rejects(() => h.run({ cwd: 'D:/target' }), /create failed \(stub\)/)
  assert.deepEqual(h.rawCreateCalls, [])
  assert.equal(h.followups.length, 0)
})

// --- waitForReply --------------------------------------------------------------
await test('create: waitForReply returns the first reply instead of an anchor', async () => {
  const h = harness()
  const created = await h.run({ cwd: 'D:/target', prompt: '做 X', waitForReply: true, timeoutMs: 5000 }, true)
  assert.equal(created.reply.message.text, 'pong')
  assert.equal(created.reply.timedOut, false)
  assert.equal(created.sinceSeq, undefined, 'a returned reply replaces the anchor')
})

await test('create: waitForReply without a prompt neither waits nor returns an anchor', async () => {
  const h = harness()
  const created = await h.run({ cwd: 'D:/target', waitForReply: true, timeoutMs: 1 })
  assert.equal(created.reply, undefined)
  assert.equal(created.sinceSeq, undefined)
})


await test('create: a non-empty title is written through the official rename service', async () => {
  const renamed = []
  const h = harness({ rename: async (request) => { renamed.push(request); return { title: request.title, seq: 11 } } })
  const created = await h.run({ cwd: 'D:/target', title: 'Readable title' })
  assert.deepEqual(renamed, [{ sessionId: created.sessionId, title: 'Readable title' }])
  assert.equal(created.title, 'Readable title', 'the confirmed title is reported back')
  assert.equal(created.titleSeq, 11)
})

await test('create: an omitted or blank title never calls the rename service', async () => {
  const renamed = []
  const h = harness({ rename: async (request) => { renamed.push(request); return { title: request.title, seq: 1 } } })
  await h.run({ cwd: 'D:/target' })
  await h.run({ cwd: 'D:/target', title: '   ' })
  assert.deepEqual(renamed, [], 'the Host title is left alone')
})

await test('create: a rename failure surfaces instead of a silently different UI title', async () => {
  const h = harness({ rename: async () => { throw new Error('rename service unavailable') } })
  await assert.rejects(() => h.run({ cwd: 'D:/target', title: 'Readable' }), /rename service unavailable/)
})
console.log('')
console.log(String(passed) + ' passed, ' + String(failed) + ' failed')
if (failed > 0) process.exit(1)
