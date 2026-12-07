/**
 * Minimal synthetic stand-in for the Host's native Session Controller, shared by
 * the create and monitor tests. It models only the contract the bridge adapter
 * (src/session-lifecycle.js) calls: the public create entry, a per-agent model
 * owner (current/select), model validation and call-config resolution. It is not
 * proof that a real Host behaves this way; the adapter's capability checks guard
 * that at runtime.
 */
export function modelOwner(initial) {
  let current = { ...initial }
  return { current: () => ({ ...current }), select(selection) { current = { ...selection } } }
}

/**
 * @param {object} options
 * @param {(sessionId: string, cwd: string) => object} options.publish  creates and registers the live agent stub
 * @param {object} [options.defaultSelection]  route a fresh native agent starts with
 * @param {boolean} [options.createThrows]  make native creation fail
 */
export function nativeController({ publish, defaultSelection = { provider: 'default-provider', model: 'default-model' }, createThrows = false }) {
  const calls = { compose: [], create: [], requireModel: [] }
  const controller = {
    async resolveAgent() { return { error: new Error('resume is not used by this fixture') } },
    // rc.5 owns blank-root composition: the bridge calls this one public entry and
    // then reads the agent back through ctx.agents.get().
    async create(request) {
      calls.compose.push(request)
      if (createThrows) throw new Error('create failed (stub)')
      const agent = publish(request.sessionId, request.cwd)
      agent.model ??= modelOwner(defaultSelection)
      calls.create.push({ sessionId: request.sessionId, cwd: request.cwd, agentPreset: request.agentPreset })
      return { sessionId: request.sessionId, cwd: request.cwd, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) }
    },
    // The override path reads these through nativeOwner's capability probe. They
    // are internal contracts; the adapter fails explicitly when they change.
    agents: {
      async composeAgent(preset) { calls.compose.push(preset); return { preset } },
      async createAgent() { throw new Error('the bridge uses the public create entry') },
      agentOptions: () => ({}),
      async serializeImageAdmission(_agent, operation) { return operation() },
    },
    commands: { async requireModel(request) { calls.requireModel.push(request) } },
  }
  const llm = { async resolveCallConfig(config) { return { ...config } } }
  return { controller, llm, calls }
}
