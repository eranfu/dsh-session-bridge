/**
 * 错误文案的唯一出口。
 *
 * dsh 0.2.3-alpha.4 改了 Cordis 的事件分发：`ctx.emit()` 现在会跑完全部监听器，
 * 再把它们的同步错误聚合成一个 `AggregateError` 抛出（message 形如
 * `one or more listeners of event "session/created" failed`），异步拒绝只记入
 * 各监听器自己的 logger。宿主内部用 emit 派发 `session/created` /
 * `session/disposed`，所以从 `agents.create()`、
 * `workspaceRegistry.archiveSession()` 这类调用冒出来的错误可能变成“只说有监听器
 * 失败、没说为什么”的聚合错误。
 *
 * 这里把 `.errors` 逐层展开并去重，让工具结果继续告诉调用方真正的失败原因；
 * 非聚合错误原样返回，所以旧宿主（没有该变更）上的文案完全不变。
 *
 * @param error - 任意抛出的值。
 * @returns 可直接拼进用户可见文案的单行描述（聚合错误展开为 `; ` 连接的原因）。
 */
export function describeError(error: unknown): string {
  // [dsh-session-bridge 2026-12-22 -06:00] A synthetic listener failure
  // [a, AggregateError([a, b])] printed a twice. Collect distinct leaves
  // before joining, preserving wire errors and bounding cyclic traversal.
  const seen = new Set<AggregateError>(), causes = new Set<string>()
  function collect(value: unknown): boolean {
    if (value instanceof AggregateError) {
      if (seen.has(value)) return true
      seen.add(value)
      let found = false
      for (const cause of value.errors) if (collect(cause)) found = true
      if (found) return true
    }
    const text = value instanceof Error ? value.message : String(value)
    if (text) causes.add(text)
    return !!text
  }
  collect(error)
  return causes.size ? [...causes].join('; ') : error instanceof Error ? error.message : ''
}
