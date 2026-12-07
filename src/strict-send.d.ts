import type { Context } from '@deepseek-ai/cordis';
export interface StrictSendArgs {
  sessionId: string;
  message: string;
  expectedSeq?: number;
  messageId?: string;
  mode?: 'steer' | 'queue';
  waitForReply?: boolean;
}
export function strictSendRequested(args: StrictSendArgs): boolean;
export function strictSend(ctx: Context, caller: unknown, args: StrictSendArgs, signal?: AbortSignal): Promise<Record<string, string | number | boolean>>;
export function strictSendFeedback(value: Record<string, unknown>): string[];
