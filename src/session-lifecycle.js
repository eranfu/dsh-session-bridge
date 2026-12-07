/**
 * [session-bridge-sender-patch 2026-11-03 -08:00]
 * Resuming an offline bridge session without overrides produced an undefined
 * {{model}} before request preparation: bridge 0.7.0 called agents.resume with
 * neither route options nor composition setup. Its create path also retained a
 * fixed selection that could override later UI choices. Use the Host's existing
 * Session Controller as the sole selection owner, not another priority algorithm.
 *
 * Verified against the actual DSH 0.2.2-rc.1 Session Controller/AgentLoop. The
 * controller.agents and controller.commands methods below are INTERNAL contracts;
 * capability checks fail explicitly if they change. Public resolveAgent restores
 * ordinary sessions and enforces ownership. No raw-resume or request-only fallback
 * is safe. Artifact tests exercise the Host's real selection functions; this is
 * not a claim that every future Host preserves these internal contracts.
 *
 * [session-bridge-sender-patch 2026-11-04 -06:00]
 * session_bridge_create and resume failed on Host 0.2.2-rc.1 with "requires ...
 * sessionController.agents.selectionFor": that Host removed selectionFor and
 * selectForNextRequest, and AgentLoop now gives each Agent an AgentModel
 * (agent.model.current/select) backed by the modelSelection projection. Use that
 * single owner and raise the floor rather than keep an untestable second path.
 * Its one-argument listener is installed only through composeAgent, so inherited
 * creation mounts the caller's preset id instead of joining its exact revision.
 * Lifecycle tests run these paths against the real 0.2.2-rc.1 archive.
 */

const resumeFlights = new WeakMap();
const OVERRIDE_KEYS = ['provider', 'model', 'reasoningEffort'];

function requireMethod(owner, name, label) {
  if (typeof owner?.[name] !== 'function') {
    throw new Error(`session bridge native lifecycle requires DSH 0.2.2-rc.1 contract: ${label}.${name}`);
  }
}

function nativeOwner(ctx) {
  const controller = ctx.get?.('sessionController');
  requireMethod(controller, 'resolveAgent', 'sessionController');
  const agents = controller.agents;
  for (const name of ['composeAgent', 'createAgent', 'agentOptions', 'serializeImageAdmission']) {
    requireMethod(agents, name, 'sessionController.agents');
  }
  requireMethod(controller.commands, 'requireModel', 'sessionController.commands');
  requireMethod(ctx.llm, 'resolveCallConfig', 'llm');
  requireMethod(ctx.agents, 'get', 'agents');
  requireMethod(ctx, 'on', 'context');
  // Cordis can return caller-scoped service proxies. Dedupe by their canonical
  // service target, not by a transient proxy from a second tool invocation.
  const identity = controller[Symbol.for('cordis.original')] ?? controller;
  return { controller, identity, agents, commands: controller.commands };
}

function overridesOf(options) {
  return Object.fromEntries(OVERRIDE_KEYS.flatMap(key =>
    typeof options?.[key] === 'string' && options[key] !== '' ? [[key, options[key]]] : []));
}

function modelOf(agent) {
  requireMethod(agent?.model, 'current', 'agent.model');
  requireMethod(agent.model, 'select', 'agent.model');
  return agent.model;
}

function selectionOf(agent) {
  // The native model owner, not this adapter, owns pending/header/default precedence.
  const selected = modelOf(agent).current();
  if (typeof selected?.provider !== 'string' || !selected.provider || typeof selected.model !== 'string' || !selected.model) {
    throw new Error('session bridge native selection is incomplete; refusing to publish an undefined model');
  }
  return { ...selected };
}

async function selectOverrides(ctx, native, agent, overrides, signal, assertAdmission) {
  return native.agents.serializeImageAdmission(agent, async () => {
    signal?.throwIfAborted();
    const previous = selectionOf(agent);
    const provider = overrides.provider ?? previous.provider;
    const model = overrides.model ?? previous.model;
    const changedRoute = provider !== previous.provider || model !== previous.model;
    const reasoningEffort = overrides.reasoningEffort ?? (changedRoute ? undefined : previous.reasoningEffort);
    const request = { sessionId: agent.id, provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
    await native.commands.requireModel(request);
    const resolved = await ctx.llm.resolveCallConfig({ provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) });
    const selected = {
      provider: resolved.provider,
      model: resolved.model,
      ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }),
    };
    // Public selectModel also saves the deployment default. Explicit bridge
    // overrides belong ONLY to this session, so reuse its native validated intent
    // owner directly; never invoke saveSelection or install another listener.
    signal?.throwIfAborted();
    assertAdmission?.();
    // Capture both ends inside the same admission callback: an earlier queued
    // native selection can change the baseline, and a later one must not be
    // mistaken for this operation's readback. Never claim a rejected/no-op write
    // succeeded, and never retry or roll back over a concurrent selection.
    const before = selectionOf(agent);
    modelOf(agent).select(selected);
    const after = selectionOf(agent);
    if (OVERRIDE_KEYS.some(key => after[key] !== selected[key])) {
      throw new Error('session bridge selection readback mismatch after dispatch; outcome unconfirmed, do not retry automatically');
    }
    return { before, after };
  });
}

/**
 * [session-bridge-sender-patch 2026-11-10 -06:00]
 * A coordinator needed to switch an idle live session's model, but resume's
 * live branch returned before selection and silently ignored all overrides.
 * The DSH 0.2.2-rc.1 AgentLoop runMaintenance boundary rejects active work and
 * latches wakes until it settles; serializeImageAdmission orders this with
 * image-bearing prompt admission. Reuse selectOverrides so only this session's
 * intent changes (never saveSelection/default). Busy or open turns are refused,
 * not queued or retried. Offline tests use the archived Host methods; actual
 * live adoption remains a separate maintenance-window step.
 */
async function overrideLiveIdleAgent(ctx, native, agent, overrides) {
  requireMethod(agent, 'runMaintenance', 'agent');
  requireMethod(ctx.agents, 'turnBoundaryOf', 'agents');
  const refuse = reason => new Error(`session bridge live override refused for ${JSON.stringify(agent.id)}: ${reason}; existing selection unchanged, not queued or retried`);
  if (agent.status !== 'idle') throw refuse(`session is ${String(agent.status)}`);
  const boundary = ctx.agents.turnBoundaryOf(agent.session);
  if (boundary?.openTurnStartSeq !== null) throw refuse('a turn is still open');
  const assertAdmission = () => {
    if (ctx.agents.get(agent.id) !== agent) throw refuse('session was replaced or detached before admission');
    if (ctx.agents.turnBoundaryOf(agent.session)?.openTurnStartSeq !== null) throw refuse('a turn opened before admission');
  };
  let maintenance;
  try {
    maintenance = agent.runMaintenance(async signal => {
      signal.throwIfAborted();
      assertAdmission();
      return selectOverrides(ctx, native, agent, overrides, signal, assertAdmission);
    });
  } catch (error) {
    // Only the synchronous native admission rejection means "not applied".
    // Errors after dispatch/readback must retain their own outcome uncertainty.
    if (/already has active work/.test(String(error?.message))) throw refuse('session started work before admission');
    throw error;
  }
  return maintenance;
}

function routeText(selection) {
  return selection === undefined ? 'unknown' : `${selection.provider}/${selection.model}${selection.reasoningEffort === undefined ? '' : '/' + selection.reasoningEffort}`;
}

/** Render a live override result for the tool output. */
export function selectionChangeText(selection) {
  if (selection === null || typeof selection !== 'object') return '';
  const valid = value => value !== null && typeof value === 'object'
    && typeof value.provider === 'string' && typeof value.model === 'string'
    && (value.reasoningEffort === undefined || typeof value.reasoningEffort === 'string');
  if (!valid(selection.after) || (selection.appliedDuringResume !== true && !valid(selection.before))) return '';
  if (selection.appliedDuringResume === true) return '; overrides applied by the in-flight resume: ' + routeText(selection.after);
  return '; selection ' + routeText(selection.before) + ' -> ' + routeText(selection.after);
}

/**
 * Resume entry for a session the tool observed live. Without overrides this
 * keeps the exact live identity (no-op). With overrides it waits for a same
 * in-flight restore, or changes only an idle live session and reports
 * before/after read back from the native owner.
 */
export async function resumeLiveBridgeSession(ctx, sessionId, options = {}) {
  const native = nativeOwner(ctx);
  const overrides = overridesOf(options);
  const pending = resumeFlights.get(native.identity)?.get(sessionId);
  if (pending !== undefined || Object.keys(overrides).length === 0) {
    const agent = await resumeNativeBridgeAgent(ctx, sessionId, options);
    if (pending !== undefined && Object.keys(overrides).length > 0) {
      if (pending.selection === undefined) throw new Error('in-flight resume has no confirmed override readback; do not retry automatically');
      return { agent, selection: { appliedDuringResume: true, ...pending.selection } };
    }
    return { agent };
  }
  requireMethod(native.agents, 'liveAgent', 'sessionController.agents');
  const found = native.agents.liveAgent(sessionId);
  if (found === undefined) {
    throw new Error(`session ${JSON.stringify(sessionId)} is no longer live; override not applied, call session_bridge_resume again to restore it with overrides`);
  }
  if ('error' in found) throw found.error;
  const selection = await overrideLiveIdleAgent(ctx, native, found.agent, overrides);
  return { agent: found.agent, selection };
}

/** Restore through the public ordinary-session resolver; never retry an uncertain result. */
export async function resumeNativeBridgeAgent(ctx, sessionId, options = {}) {
  const native = nativeOwner(ctx);
  const overrides = overridesOf(options);
  const signature = JSON.stringify(overrides);
  let flights = resumeFlights.get(native.identity);
  if (flights === undefined) resumeFlights.set(native.identity, flights = new Map());
  const existing = flights.get(sessionId);
  if (existing !== undefined) {
    if (existing.signature !== signature) throw new Error('session bridge resume already in flight with different overrides; not dispatching another resume');
    return existing.promise;
  }
  const alreadyLive = ctx.agents.get(sessionId);
  if (alreadyLive !== undefined) {
    if (Object.keys(overrides).length > 0) {
      throw new Error('session became live before cold-resume admission; overrides not applied, do not retry automatically');
    }
    return alreadyLive;
  }

  const flight = { signature, promise: undefined, selection: undefined };
  const promise = (async () => {
    let dispose;
    let selectedBeforeStart = false;
    try {
      if (Object.keys(overrides).length > 0) {
        // rc.5 awaits serial agent/created inside initialization maintenance,
        // before the restored inbox can run. Install only this explicit override
        // there, after native composition/selection setup. Applying it AFTER
        // resolveAgent returns would let queued/goal work race the first request.
        dispose = ctx.on('agent/created', async ({ agent, signal }) => {
          if (agent.id !== sessionId) return;
          signal?.throwIfAborted();
          flight.selection = await selectOverrides(ctx, native, agent, overrides, signal);
          signal?.throwIfAborted();
          selectedBeforeStart = true;
        });
      }
      const result = await native.controller.resolveAgent(sessionId);
      if ('error' in result) throw result.error;
      if (Object.keys(overrides).length > 0 && !selectedBeforeStart) {
        throw new Error('session became live before override admission; existing selection was not changed, do not retry automatically');
      }
      return result.agent;
    } finally {
      await dispose?.();
    }
  })();
  flight.promise = promise;
  flights.set(sessionId, flight);
  try {
    return await promise;
  } finally {
    if (flights.get(sessionId)?.promise === promise) flights.delete(sessionId);
  }
}

/** Create with native mutable selection and a durable identity for the actual preset. */
export async function createNativeBridgeAgent(ctx, options) {
  const native = nativeOwner(ctx);
  const requestedPreset = typeof options.agentPreset === 'string' && options.agentPreset.trim() !== '' ? options.agentPreset.trim() : undefined;
  let caller;
  let inheritedSelection;
  let inheritedPreset;
  if (options.caller !== undefined) {
    const session = options.caller.session;
    caller = ctx.agents.get(session?.id ?? session?.header?.id);
    if (caller === undefined || caller.session !== session) {
      throw new Error('session bridge create requires the exact live caller; refusing to invent inherited selection');
    }
    inheritedSelection = selectionOf(caller);
    requireMethod(ctx.agentPresets, 'composedPreset', 'agentPresets');
    inheritedPreset = ctx.agentPresets.composedPreset(caller.ctx);
  }
  const composition = await native.agents.composeAgent(requestedPreset ?? inheritedPreset);
  const overrides = overridesOf(options);
  // [session-bridge-sender-patch 2026-11-10 -06:00] Host AgentService.create
  // traces ownership to the accessing fiber. The old bridge call therefore made
  // ordinary sessions children of the replaceable bridge plugin. AgentLoop's
  // owner cleanup awaits whenIdle; an agent awaiting its owner's HMR/install can
  // form a cycle while PluginManager retains the profile lock. Use the existing
  // ordinary-session owner (also used for resume), not root ctx/timeout/detach.
  // Its createAgent keeps setup before publication, so inherited/explicit model
  // intent still precedes any first request. Offline owner tests cover this edge;
  // already-live old-owner agents are NOT transferred or stopped by this change.
  const agent = await native.agents.createAgent(options.sessionId, options.cwd, {
    ...composition,
    setup: async (agentCtx, agent) => {
      // Native create starts with default options; preserve the old inherited
      // route even for preset initializers that read model.current during mount,
      // not just for the first request after publication.
      if (inheritedSelection !== undefined) modelOf(agent).select(inheritedSelection);
      const commit = await composition.setup(agentCtx, agent);
      if (Object.keys(overrides).length > 0) await selectOverrides(ctx, native, agent, overrides);
      return commit;
    },
  });
  return { agent, selection: selectionOf(agent) };
}
