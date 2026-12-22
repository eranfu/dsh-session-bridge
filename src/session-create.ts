import { planBridgeTarget, enterBridgeWorkingDirectory, installBridgeWorkspaceGrants, bridgeTargetFields, bridgeTargetLines } from './workspace-target.js';
import { agentMessageWithSender } from './sender-attribution.js';
import { createNativeBridgeAgent } from './session-lifecycle.js';
/**
 * 会话创建：`session_bridge_create` 工具与守护循环的「循环转移」共用同一条路径。
 *
 * 抽出这一层的理由：转移必须"先建好新会话、确认成功，再取消原会话"，否则创建失败
 * 就会丢任务；两处各写一份创建逻辑迟早漂移（模型继承、预设组合、workspace 记账、
 * 桥侧登记、followup 锚点，任何一处漏掉都会让新会话行为不同）。所以只保留一份实现，
 * tools 与 monitor 都调它。
 *
 * 原生模型选择与预设恢复由 session-lifecycle.js 统一接入，避免创建路径固定
 * 旧选择并覆盖后续 UI 选择；纯逻辑测试仍不必加载宿主包。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import {
  attachSessionToWorkspace,
  maxSeq,
  resolveTargetCwd,
  sessionEvents,
  workspaceByPath,
  type LiveAgentLike,
  type TargetCwdArgs,
} from './core.ts'
import type { BridgeRegistry } from './registry.ts'

/** Caller identity and cwd only. The native controller owns model selection. */
export interface BridgeSessionCaller {
  ctx: Context
  session: {
    readonly id: string
    header: { cwd?: string }
    requestHeader?: () => { config?: { provider?: string; model?: string; reasoningEffort?: string } } | undefined
  }
}

/** 创建参数：workspaceId/cwd 目标解析 + 可选标题/首条提示/模型覆盖。 */
export interface CreateBridgeSessionOptions extends TargetCwdArgs {
  /** 调用方（工具调用时的当前 agent），只用于发送者归属与 cwd；模型从不继承，预设缺省走原生默认。 */
  caller?: BridgeSessionCaller
  /** 调用方 cwd（优先于 caller.session.header.cwd，供工具显式传入）。 */
  callerCwd?: string
  title?: string
  prompt?: string
  agentPreset?: string
  teamwork?: boolean
  requiredConnectors?: string[]
  /** 创建者明确选择的路由：provider/model 必填；模型提供 effort 档位时 reasoningEffort 也必填（session-lifecycle.js requireExplicitRoute）。 */
  provider: string
  model: string
  reasoningEffort?: string
  /** 会话 id 前缀（默认 `sb-`）。 */
  idPrefix?: string
}

export interface CreatedBridgeSession {
  settings: { agentPreset?: string; selection: { provider: string; model: string; reasoningEffort?: string }; teamwork?: boolean; connectors: { id: string; state: string }[]; firstPrompt: string }
  sessionId: string
  cwd: string
  workspaceId?: string
  /** Effective directory entered after creation (header stays the workspace root). */
  workingDirectory?: string
  workspaceTarget?: string
  writableRoot?: string
  workingDirectoryError?: string
  agent: LiveAgentLike
  /** 发送 prompt 之前的日志锚点；未发送 prompt 时为 undefined。 */
  baselineSeq?: number
}

/**
 * 创建一个真实的顶层 DSH 会话（agent + session + workspace 记账 + 桥侧登记），
 * 可选立即投递首条提示。返回的 agent 已是 live agent。
 */
export async function createBridgeSession(
  ctx: Context,
  registry: BridgeRegistry,
  options: CreateBridgeSessionOptions,
): Promise<CreatedBridgeSession> {
  // [session-bridge-sender-patch 2026-11-03 -08:00] Fixed model closure masked later UI choices; native ownership also preserves the inherited preset.
  const caller = options.caller
  const firstInput = options.prompt?.trim()
    ? agentMessageWithSender(ctx, { id: caller?.session.id, session: caller?.session }, options.prompt.trim())
    : undefined
  // An implicit successor can inherit the same group and effective directory.
  const inherited = caller && !options.workspaceId && !options.cwd ? await registry.get?.(caller.session.id) : undefined
  const workspacePlan = await planBridgeTarget(ctx, { workspaceId: options.workspaceId, cwd: options.cwd, caller: caller?.session, inherited })
  const targetCwd = workspacePlan?.headerCwd ?? await resolveTargetCwd(ctx, options.callerCwd ?? caller?.session.header.cwd, options)
  const sessionId = `${options.idPrefix ?? 'sb-'}${randomUUID()}`
  const handle = await createNativeBridgeAgent(ctx, { ...options, sessionId, cwd: targetCwd })
  const { provider, model } = handle.selection

  const agent = handle.agent
  // 镜像 session-controller.create 的记账：把新会话计入其 cwd 所属的
  // workspace，否则会话出现在 UI "未分组"（workspace sessionIds 只经
  // attach/bootstrap 两条路径记账）。
  const workspaceId = await attachSessionToWorkspace(ctx, sessionId as SessionId, targetCwd) ?? workspaceByPath(ctx, targetCwd)
  // Enter the requested directory before any prompt can start a turn.
  const entered = workspacePlan?.workingDirectory === undefined ? {} : await enterBridgeWorkingDirectory(ctx, agent, workspacePlan)
  registry.record({
    sessionId,
    ...(typeof options.title === 'string' && options.title.trim() !== '' ? { title: options.title.trim() } : {}),
    cwd: targetCwd,
    ...(entered.workingDirectory ? { initialDirectory: entered.workingDirectory } : {}),
    ...(entered.writableRoot ? { initialWritableRoot: entered.writableRoot } : {}),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(provider !== '' ? { provider } : {}),
    ...(model !== '' ? { model } : {}),
    source: 'create',
  })

  // 发送 prompt 之前的日志锚点：交还调用方，供之后精确 wait 取回首条回复。
  // 新建会话的 maxSeq 为 -1（尚无事件），所以"未发送"用 undefined 哨兵而不是数值比较。
  let baselineSeq: number | undefined
  const connectors = handle.checkConnectors();
let firstPrompt = !firstInput ? "not-requested" : entered.workingDirectoryError ? "withheld-directory" : "submitted";
if (firstInput && !entered.workingDirectoryError && connectors.length) {
  firstPrompt = "connector-owner-unavailable";
  try {
    const owner = ctx.get("teamConnectorReadback");
    if (typeof owner?.beginFirstTask === "function") {
      const before = maxSeq(sessionEvents(agent.session));
      const receipt = await owner.beginFirstTask(agent, { required: connectors.map(row => row.id), input: firstInput, selection: handle.selection, agentPreset: handle.agentPreset, teamwork: handle.teamwork, cwd: entered.workingDirectory ?? targetCwd });
      if (receipt?.sessionId !== sessionId || receipt?.messageId !== firstInput.id) throw Error("receipt identity mismatch");
      if (receipt.phase === "submitted") { firstPrompt = "submitted"; baselineSeq = before; registry.touch(sessionId); }
      else if (receipt.phase === "waiting") firstPrompt = "pending-connectors";
      else if (receipt.phase === "stopped") firstPrompt = "stopped-connectors";
      else firstPrompt = "connector-delivery-unknown";
    }
  } catch { firstPrompt = "connector-delivery-unknown"; }
}
if (firstInput !== undefined && firstPrompt === "submitted" && !connectors.length) {
    baselineSeq = maxSeq(sessionEvents(agent.session))
    agent.followup(firstInput as unknown as Parameters<LiveAgentLike['followup']>[0])
    registry.touch(sessionId)
  }

  return {
    sessionId,
    cwd: targetCwd,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    settings: { selection: handle.selection, ...(handle.teamwork === undefined ? {} : { teamwork: handle.teamwork }), ...(handle.agentPreset === undefined ? {} : { agentPreset: handle.agentPreset }), connectors, firstPrompt },
    agent,
    ...bridgeTargetFields(entered),
    ...(baselineSeq === undefined ? {} : { baselineSeq }),
  }
}
