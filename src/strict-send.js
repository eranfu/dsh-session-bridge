/**
 * [session-bridge-sender-patch 2026-11-13 -06:00]
 * sender.12 awaits unarchiveBeforeSend before steer; Native rc.2 send can then
 * downgrade a cancelled turn to next-turn. Background callers need a compare
 * fence, not resume/unarchive or a second queue. Native AgentLoop phase (status
 * alone also says idle during maintenance), inbox.hasPending, lifetimeSignal,
 * turnBoundaryOf, Session.seq and workspace archivedSessionIds supply that fence.
 * There is deliberately no await between the final checks and steer. Only the
 * native sessions.flush checkpoint may confirm durability, never admission alone.
 * Unit, extracted Native-loop and generated source/bundle fixtures cover this
 * contract; they are not live adoption proof or a provider execution guarantee.
 * Unknown Native shapes fail closed. An idle keepInbox cancellation has no native
 * event/generation: this API cannot detect that otherwise invisible prior intent.
 */
import { agentMessageWithSender } from './sender-attribution.js';
import { deliveryTargetOf } from './send-delivery.js';

/** Validate the opt-in pair before any target lookup or mutation. */
export function strictSendRequested(args) {
  const seq = Object.hasOwn(args, 'expectedSeq');
  const id = Object.hasOwn(args, 'messageId');
  if (!seq && !id) return false;
  if (!seq || !id) throw new Error('strict send requires expectedSeq and messageId together');
  if (!Number.isSafeInteger(args.expectedSeq) || args.expectedSeq < -1) throw new Error('expectedSeq must be a safe integer >= -1');
  if (typeof args.messageId !== 'string' || !args.messageId.trim() || args.messageId !== args.messageId.trim() || args.messageId.length > 256 || /[\s\p{Cc}\p{Cf}]/u.test(args.messageId)) throw new Error('messageId must be a nonempty stable id without whitespace/control characters (max 256)');
  if (args.mode !== undefined && args.mode !== 'steer') throw new Error('strict send only permits mode=steer');
  if (args.waitForReply !== undefined && args.waitForReply !== false) throw new Error('strict send does not permit waitForReply=true');
  return true;
}

function refusal(args, reason) {
  return { strict: true, sessionId: args.sessionId, messageId: args.messageId,
    expectedSeq: args.expectedSeq, requestedMode: 'steer', accepted: false,
    dispatched: false, durable: false, reason };
}

/** No persistence fallback, target creation, native settings changes or retries. */
export async function strictSend(ctx, caller, args, signal) {
  if (!strictSendRequested(args)) throw new Error('strict send requires its opt-in fields');
  if (typeof args.sessionId !== 'string' || !args.sessionId.trim() || typeof args.message !== 'string' || !args.message.trim()) throw new Error('strict send requires sessionId and message');
  let agent, session, message, flush;
  try {
    if (signal?.aborted) return refusal(args, 'caller_cancelled');
    if (typeof ctx.agents?.get !== 'function' || typeof ctx.agents?.turnBoundaryOf !== 'function'
        || typeof ctx.sessions?.get !== 'function' || typeof ctx.sessions?.flush !== 'function') return refusal(args, 'unsupported_native_contract');
    agent = ctx.agents.get(args.sessionId);
    if (!agent) return refusal(args, 'not_live');
    session = agent.session;
    if (agent.id !== args.sessionId || session?.id !== args.sessionId || ctx.sessions.get(args.sessionId) !== session
        || typeof session.snapshotEvents !== 'function' || typeof agent.steer !== 'function') return refusal(args, 'unsupported_native_contract');
    flush = ctx.sessions.flush.bind(ctx.sessions);
    // Attribution can consult an optional title service; finish it BEFORE the fence.
    message = { ...agentMessageWithSender(ctx, caller, args.message.trim()), id: args.messageId };
    const events = session.snapshotEvents();
    if (!Array.isArray(events)) return refusal(args, 'unsupported_native_contract');
    let lastEnd;
    for (const event of events) {
      if (event.type === 'turn/end') lastEnd = event;
      if (event.type === 'user/message' && event.data?.id === args.messageId
          || event.type === 'agent/inbox/spliced' && event.data?.inserted?.some(m => m.id === args.messageId)) return refusal(args, 'message_id_already_recorded');
    }
    if (lastEnd?.data?.reason?.kind === 'aborted') return refusal(args, 'target_cancelled');
    const archived = ctx.workspaceRegistry?.archivedSessionIds;
    if (!Array.isArray(archived)) return refusal(args, 'unsupported_native_contract');
    if (archived.some(id => id === args.sessionId)) return refusal(args, 'archived');
    if (agent.phase?.kind !== 'idle' || agent.status !== 'idle') return refusal(args, 'not_idle');
    if (agent.lifetimeSignal?.aborted !== false) return refusal(args, 'lifetime_unavailable_or_disposed');
    if (agent.inbox?.hasPending !== false) return refusal(args, 'pending_or_unknown_inbox');
    if (ctx.agents.turnBoundaryOf(session)?.openTurnStartSeq !== null) return refusal(args, 'open_or_unknown_turn');
    if (signal?.aborted) return refusal(args, 'caller_cancelled');
    if (ctx.agents.get(args.sessionId) !== agent || ctx.sessions.get(args.sessionId) !== session) return refusal(args, 'identity_changed');
    if (!Number.isSafeInteger(session.seq) || session.seq - 1 !== args.expectedSeq) return refusal(args, 'sequence_changed');
  } catch {
    return refusal(args, 'native_guard_unavailable');
  }
  // No await or external bookkeeping between the synchronous fence and dispatch.
  let accepted = true;
  let dispatchError = false;
  try { agent.steer(message); } catch { accepted = 'unknown'; dispatchError = true; }
  const deliveryTarget = deliveryTargetOf(() => session.snapshotEvents(), message.id, args.expectedSeq);
  let durable = 'unknown';
  try {
    // A successful checkpoint without matching insertion evidence is insufficient.
    if (await flush(session) === true && deliveryTarget !== 'unknown') durable = true;
  } catch { /* Already dispatched/unknown: never turn this into a retryable error. */ }
  return { strict: true, sessionId: args.sessionId, messageId: message.id,
    expectedSeq: args.expectedSeq, sinceSeq: args.expectedSeq, requestedMode: 'steer',
    accepted, dispatched: dispatchError ? 'unknown' : true, deliveryTarget, durable,
    ...(dispatchError ? { reason: 'dispatch_outcome_unknown' } : {}),
    reconciliation: 'Reconcile this exact messageId in native committed/durable evidence; do not resend, change the cursor, or fall back. Admission is not recipient execution.' };
}

export function strictSendFeedback(value) {
  return [
    'strict send: ' + (value.dispatched === false ? 'refused before dispatch' : 'dispatched or possibly dispatched; do not replay'),
    'sessionId: ' + String(value.sessionId) + '; messageId: ' + String(value.messageId),
    'accepted: ' + String(value.accepted) + '; dispatched: ' + String(value.dispatched) + '; durable: ' + String(value.durable),
    ...(value.reason ? ['reason: ' + String(value.reason)] : []),
    ...(value.reconciliation ? [String(value.reconciliation)] : []),
  ];
}
