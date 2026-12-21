export interface BridgeTargetPlan {
  headerCwd: string
  workspaceId?: string
  workingDirectory?: string
  via?: 'workspace-id' | 'subdirectory' | 'git-worktree'
}
export interface BridgeTargetResult {
  workingDirectory?: string
  workspaceTarget?: string
  writableRoot?: string
  workingDirectoryError?: string
}
export function planBridgeTarget(ctx: unknown, options?: { workspaceId?: string; cwd?: string; caller?: unknown; inherited?: { workspaceId?: string; initialDirectory?: string } | undefined }): Promise<BridgeTargetPlan | undefined>;
export function enterBridgeWorkingDirectory(ctx: unknown, agent: unknown, plan: BridgeTargetPlan): Promise<BridgeTargetResult>;
export function installBridgeWorkspaceGrants(ctx: unknown, registry: { get(sessionId: string): Promise<unknown> }): void;
export function bridgeTargetFields(created: BridgeTargetResult): BridgeTargetResult;
export function bridgeTargetLines(value: Record<string, unknown>): string[];
