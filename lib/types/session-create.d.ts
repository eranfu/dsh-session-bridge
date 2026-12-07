import type { Context } from '@deepseek-ai/cordis';
import { type LiveAgentLike, type TargetCwdArgs } from './core.ts';
import type { BridgeRegistry } from './registry.ts';
/** 创建会话时的调用方：模型路由从原生会话选择继承（含待生效选择），预设从它的 ctx 组合。 */
export interface BridgeSessionCaller {
    ctx: Context;
    session: {
        readonly id: string;
        header: {
            cwd?: string;
        };
        requestHeader?: () => {
            config?: {
                provider?: string;
                model?: string;
                reasoningEffort?: string;
            };
        } | undefined;
    };
}
/** 创建参数：workspaceId/cwd 目标解析 + 可选标题/首条提示/模型覆盖。 */
export interface CreateBridgeSessionOptions extends TargetCwdArgs {
    /** 调用方（工具调用时的当前 agent）；缺省使用原生默认模型与预设。 */
    caller?: BridgeSessionCaller;
    /** 调用方 cwd（优先于 caller.session.header.cwd，供工具显式传入）。 */
    callerCwd?: string;
    title?: string;
    prompt?: string;
    agentPreset?: string;
    teamwork?: boolean;
    requiredConnectors?: string[];
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    /** 会话 id 前缀（默认 `sb-`）。 */
    idPrefix?: string;
}
export interface CreatedBridgeSession {
    settings: {
        agentPreset?: string;
        selection: {
            provider: string;
            model: string;
            reasoningEffort?: string;
        };
        teamwork?: boolean;
        connectors: {
            id: string;
            state: string;
        }[];
        firstPrompt: string;
    };
    sessionId: string;
    cwd: string;
    workspaceId?: string;
    /** Effective directory entered after creation (header stays the workspace root). */
    workingDirectory?: string;
    workspaceTarget?: string;
    writableRoot?: string;
    workingDirectoryError?: string;
    agent: LiveAgentLike;
    /** 发送 prompt 之前的日志锚点；未发送 prompt 时为 undefined。 */
    baselineSeq?: number;
}
/**
 * 创建一个真实的顶层 DSH 会话（agent + session + workspace 记账 + 桥侧登记），
 * 可选立即投递首条提示。返回的 agent 已是 live agent。
 */
export declare function createBridgeSession(ctx: Context, registry: BridgeRegistry, options: CreateBridgeSessionOptions): Promise<CreatedBridgeSession>;
