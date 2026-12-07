export function requestedModeOf(mode?: 'queue' | 'steer'): 'queue' | 'steer';
export function deliveryTargetOf(
  events: readonly unknown[] | (() => readonly unknown[]),
  messageId: string,
  baselineSeq: number,
): 'next-step' | 'next-turn' | 'unknown';
export function deliveryFeedbackLines(value: {
  messageId?: unknown;
  requestedMode?: unknown;
  deliveryTarget?: unknown;
}): string[];
