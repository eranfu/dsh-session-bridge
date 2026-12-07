import type { Context } from '@deepseek-ai/cordis';
import type { LiveAgentLike } from './src/core.ts';

export interface BridgeModelOverrides {
  provider?: string;
  model?: string;
  reasoningEffort?: string;
}
export interface BridgeNativeCreateOptions extends BridgeModelOverrides {
  sessionId: string;
  cwd: string;
  agentPreset?: string;
  teamwork?: boolean;
  requiredConnectors?: string[];
  caller?: { ctx: Context; session: unknown };
}
export interface BridgeNativeSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}
export type BridgeLiveSelectionChange =
  | { before: BridgeNativeSelection; after: BridgeNativeSelection }
  | { appliedDuringResume: true; before: BridgeNativeSelection; after: BridgeNativeSelection };
export function resumeLiveBridgeSession(ctx: Context, sessionId: string, options?: BridgeModelOverrides): Promise<{ agent: LiveAgentLike; selection?: BridgeLiveSelectionChange }>;
export function selectionChangeText(selection: unknown): string;
export function resumeNativeBridgeAgent(ctx: Context, sessionId: string, options?: BridgeModelOverrides): Promise<LiveAgentLike>;
export function createNativeBridgeAgent(ctx: Context, options: BridgeNativeCreateOptions): Promise<{ agent: LiveAgentLike; selection: BridgeNativeSelection; agentPreset?: string; teamwork?: boolean; checkConnectors(): { id: string; state: string }[] }>;
