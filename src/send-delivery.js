/**
 * [session-bridge-sender-patch 2026-11-03 -08:00]
 * Bridge 0.7.0 defaults to queue and reports only accepted. In the installed
 * DSH 0.2.1-rc.5 agent-loop bundle, send() routes waking input to next-turn
 * during aborted-turn convergence, even when steer() was called. Prefer steer
 * before dispatch, then report the first durable insertion for this message ID
 * after the existing baseline; pending arrays alone miss immediately claimed
 * idle deliveries. This observes admission, not model consumption or success.
 * Unknown evidence must never trigger another send or turn acceptance into an
 * error. Unit and prepared-artifact tests cover downgrade, immediate claim,
 * interleaving and unavailable evidence; this does not change Host scheduling.
 */
export function requestedModeOf(mode) {
  if (mode === undefined || mode === 'steer') return 'steer';
  if (mode === 'queue') return 'queue';
  throw new Error('invalid mode: expected steer or queue');
}

export function deliveryTargetOf(events, messageId, baselineSeq) {
  try {
    const evidence = typeof events === 'function' ? events() : events;
    for (const event of evidence) {
      if (event?.type !== 'agent/inbox/spliced' || !(event.seq > baselineSeq)) continue;
      const splice = event.data;
      if (splice?.target !== 'next-step' && splice?.target !== 'next-turn') continue;
      if (Array.isArray(splice.inserted) && splice.inserted.some(message => message?.id === messageId)) {
        return splice.target;
      }
    }
  } catch {
    // Delivery already happened; unavailable readback is not permission to retry.
  }
  return 'unknown';
}

export function deliveryFeedbackLines(value) {
  const lines = [
    'messageId: ' + String(value.messageId),
    'requestedMode: ' + String(value.requestedMode) + '; deliveryTarget: ' + String(value.deliveryTarget),
    'deliveryTarget records initial inbox placement, not whether the recipient has read or acted on it.',
  ];
  if (value.requestedMode === 'steer' && value.deliveryTarget === 'next-turn') {
    lines.push('[steer downgraded] Host queued this message for a later turn instead of next-step steering. Do not resend automatically.');
  } else if (value.deliveryTarget === 'unknown') {
    lines.push('[delivery target unknown] Send returned, but inbox placement could not be confirmed. Reconcile by messageId; do not resend automatically.');
  }
  return lines;
}
