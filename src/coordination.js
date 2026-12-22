/**
 * [session-bridge-sender-patch 2026-11-23 +08:00]
 * In sender.19 the Focused policy reached the model, but both send branches
 * still inserted any non-empty body into the target's waking inbox. On rc.5
 * even a turn with no reply can end and reach notification consumers. The
 * producer scoped coordination operations to exact participants. Decision replies
 * and release notifications spend an exact participant-owned outstanding need.
 * State-only changes use the Cordis storage domain, not an inbox or a turn.
 * Test with neutral callers, the prepared bridge and the real Host driver;
 * this does not validate external leases or classify prose as authorization.
 */
import { createHash } from 'node:crypto';
import { agentMessageWithSender } from './sender-attribution.js';
import { deliveryTargetOf, requestedModeOf } from './send-delivery.js';
import { strictSend, strictSendRequested } from './strict-send.js';

// [dsh-session-bridge 2026-12-15 -06:00] Symptom: calling session_bridge_send
// (action=handoff) with nextAction > 1600 UTF-16 code units returned
// dispatched:false / exact_recipient_work_and_action_required even after the
// caller inspected the full tool schema. Evidence: Turn 9 tool-call events
// 3073/3078 in an observed handoff turn — COORDINATION_DOMAIN v1 and execute()
// enforce nextAction<=1600, workKey<=200, sessionId/sourceSessionId/messageId<=256,
// evidence<=1200 and coordinationId<=64, while the tool schema omitted maxLength
// and collapsed over-length strings into missing-field refusal codes. Why:
// callers could neither size payloads upfront nor tell an over-length field
// apart from a missing required argument or self-send. Choice: export single
// authority COORDINATION_MAX_LENGTHS, preserve missing-field / self-send /
// idempotent no-replay boundaries first, and return structured <field>_too_long
// ({ field, maxLength, actualLength }) before any storage reservation or send.
// Verified by temporary impact-surface regressions (src + built lib/index.js),
// pnpm typecheck/build/smoke and strict check-dsh-compat on Windows x64 (pure JS).
export const COORDINATION_MAX_LENGTHS = Object.freeze({
  message: 1600,
  sessionId: 256,
  sourceSessionId: 256,
  workKey: 200,
  nextAction: 1600,
  coordinationId: 64,
  evidence: 1200,
  messageId: 256,
});
const FIELD_TOO_LONG_REASONS = Object.freeze({
  message: 'message_too_long',
  sessionId: 'session_id_too_long',
  sourceSessionId: 'source_session_id_too_long',
  workKey: 'work_key_too_long',
  nextAction: 'next_action_too_long',
  coordinationId: 'coordination_id_too_long',
  evidence: 'evidence_too_long',
  messageId: 'message_id_too_long',
});
const nonEmptyText = value => typeof value === 'string' && value.trim().length > 0;
const text = (value, max) => nonEmptyText(value) && value.length <= max;
const idFor = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const sendUsage = 'Plain: session_bridge_send({sessionId, message}). For tracked work use {action: "handoff", sessionId, workKey, nextAction} or replace "handoff" with "request". Do not mix them.';
const noSend = reason => ({ accepted: false, dispatched: false, reason,
  ...(['recipient_and_message_required', 'mixed_message_and_coordination', 'exact_recipient_work_and_action_required'].includes(reason) ? { usage: sendUsage } : {}) });
const fieldTooLong = (field, value) => ({
  ...noSend(FIELD_TOO_LONG_REASONS[field]),
  field,
  maxLength: COORDINATION_MAX_LENGTHS[field],
  actualLength: value.length,
});
function firstTooLong(args, fields) {
  for (const field of fields) {
    const value = args[field];
    if (typeof value === 'string' && value.length > COORDINATION_MAX_LENGTHS[field]) return fieldTooLong(field, value);
  }
  return null;
}
const visible = (record, id) => record && (record.from === id || record.to === id);
export const actions = ['request', 'handoff', 'answer', 'wait_release', 'unwait_release', 'release', 'record', 'read', 'continuation'];

// With no cursor, a handoff message ID correlates readback; it is not a fence.
function strictCoordination(args) {
  if (args.action === 'handoff' && !Object.hasOwn(args, 'expectedSeq')) {
    if (Object.hasOwn(args, 'messageId') && (!text(args.messageId, COORDINATION_MAX_LENGTHS.messageId) || /[\s\p{Cc}\p{Cf}]/u.test(args.messageId))) throw new Error('invalid handoff messageId');
    return false;
  }
  return strictSendRequested(args);
}

export function workInput(session, seq) {
  if (!Number.isSafeInteger(seq) || seq < 0 || session?.isOwnSeq?.(seq) !== true) return null;
  const event = session.eventAt?.(seq), message = event?.data, source = message?.source;
  if (event?.type !== 'user/message' || event.surfaceOp !== 'append' || message.role !== 'user' || !text(message.id, COORDINATION_MAX_LENGTHS.messageId)) return null;
  if (source?.kind === 'user') return { sessionId: session.id, seq, messageId: message.id, kind: 'user' };
  if (source?.kind === 'agent-message' && source.form === 'relay' && text(source.senderSessionId, COORDINATION_MAX_LENGTHS.sessionId)) {
    return { sessionId: session.id, seq, messageId: message.id, kind: 'relay', senderSessionId: source.senderSessionId };
  }
  return null;
}

function lastBoundary(session) {
  const events = session.snapshotEvents();
  const i = events.findLastIndex(e => e.type === 'turn/end' || e.type === 'turn/start');
  return events[i]?.type === 'turn/end' && events[i].data?.reason?.kind === 'aborted';
}

function targetIdentity(ctx, targetId) {
  const agent = ctx.agents.get(targetId);
  if (!agent) return { reason: 'not_live' };
  if (ctx.sessions?.get?.(targetId) !== agent.session || agent.id !== targetId
    || agent.session?.id !== targetId || typeof agent.session.snapshotEvents !== 'function'
    || agent.lifetimeSignal?.aborted !== false) return { reason: 'unsupported_native_contract' };
  return { agent };
}

function canTakeTurn(agent) {
  const phase = agent.phase;
  return phase?.kind === 'idle' || phase?.kind === 'running';
}

// Requests, replies, release notifications and strict sends do not restore anything.
export function liveTarget(ctx, targetId) {
  const found = targetIdentity(ctx, targetId);
  if (!found.agent) return found;
  const { agent } = found;
  const archived = ctx.workspaceRegistry?.archivedSessionIds;
  if (!Array.isArray(archived)) return { reason: 'unsupported_native_contract' };
  if (archived.includes(targetId)) return { reason: 'archived' };
  if (!canTakeTurn(agent)) return { reason: 'target_not_available' };
  const phase = agent.phase;
  if (phase.kind === 'running' ? phase.abort?.signal.aborted !== false : lastBoundary(agent.session)) return { reason: 'target_cancelled' };
  // [dsh-session-bridge 2026-12-09 -06:00] Symptom: a coordination answer to a
  // recipient whose Goal was paused came back `target_paused`, dispatched:false,
  // and the open request stayed unanswered with nothing sent. Evidence: this
  // session's answer to coordination 3249c7c5… reported `target_paused` while the
  // recipient was a live, unarchived agent that could still take a turn. Why: a
  // paused/loosely-armed Goal pauses that session's own automatic continuation; it
  // does not make the agent refuse input, and the ordinary handoff path already
  // relies on the native owner (turn ordering, Goal resume) instead of fencing on
  // pause. Refusing here hid the answer behind a state the sender cannot change.
  // Choice: keep only refusals that mean "this agent cannot receive now"
  // (archived, cancelled, not available); leave pause to the native input owner.
  // Verified by the paused-recipient regression below; it does not claim the
  // paused session will act on the input before its owner resumes it.
  return { agent };
}

function observedWait(session, wait) {
  if (!wait || !session || session.seq < wait.cursor) return false;
  return !session.snapshotEvents(wait.cursor).some(e =>
    (e.type === 'user/message' && e.data?.source?.kind === 'user')
    || (e.type === 'agent/inbox/spliced' && e.data?.inserted?.some(m => m.source?.kind === 'user'))
    || (e.type === 'turn/end' && e.data?.reason?.kind === 'aborted')
    || (e.type === 'goal/change' && e.data?.goal?.phase === 'paused'));
}

// [dsh-session-bridge 2026-12-21 -06:00] The mounted team.9 handler refused
// authorized decisions, strict handoffs and continuations without history.
// Traceability is independent of authorization and the target cursor. Keep
// native attribution only for matching inputs, otherwise store a citation,
// never a manufactured user event. The v1 schema also accepts absent sources.
// Exercised with isolated Windows tools; remote hosts remain unverified.
function workReference(args, session) {
  if (!Number.isSafeInteger(args.sourceSeq) || args.sourceSeq < 0) return null;
  const id = args.sourceSessionId;
  if (id !== undefined && (!text(id, COORDINATION_MAX_LENGTHS.sourceSessionId) || /[\s\p{Cc}\p{Cf}]/u.test(id))) return null;
  if (session && (id === undefined || id === session.id)) {
    const input = workInput(session, args.sourceSeq);
    if (input) return input;
  }
  return { kind: 'citation', seq: args.sourceSeq, ...(id ? { sessionId: id } : {}) };
}

function openingText(row) {
  const source = row.source;
  const reference = source?.sessionId ? `${source.sessionId} #${source.seq}` : source ? `#${source.seq} (source session not supplied)` : null;
  const body = `${row.kind === 'request' ? 'Coordination request' : 'Work handoff'} ${row.id}\nWork: ${row.workKey}\nAction for this recipient: ${row.nextAction}`
    + (reference ? `\nExisting work reference (not new authorization): ${reference}` : '');
  // [dsh-session-bridge 2026-12-08 -06:00] A delivered handoff with the old no-receipt
  // footer was followed by an empty normal stop in the session log. The log cannot
  // establish model intent; scope the restriction to peer receipts and say explicitly
  // what to do in this turn. The offline relay fixture checks the delivered text.
  if (row.kind === 'handoff') return body
    + '\nTake the next authorized action now. Use tools when needed; if you cannot proceed or no action is needed, say why in this conversation. Report the actual result or blocker here; do not end with an empty reply.'
    + '\nSkip the courtesy receipt to the sending session and do not repeat the handoff to the user. Use action=release only to record a resource state; only a waiting participant is notified.';
  return body + (row.kind === 'request' ? '\nUse session_bridge_send action=answer once with this coordinationId when there is a decision; do not acknowledge receipt.'
    : '\nContinue the existing assignment; no receipt reply.')
    + '\nDo the needed work without repeating this coordination to the user.';
}

function sameSource(a, b) {
  return a?.kind === b?.kind && a?.sessionId === b?.sessionId && a?.seq === b?.seq
    && a?.messageId === b?.messageId && a?.senderSessionId === b?.senderSessionId;
}

// [dsh-session-bridge 2026-12-22 -06:00] A two-field send on team.10
// returned no_coordination_operation in the native registry. Plain relays
// need the same durable reservation, not handoff instructions or restoration.
// Keep the v1 storage envelope readable by older builds; a disjoint key space
// separates messages from every user-supplied workKey. Read and follow-up
// operations see the public kind, not an actionable handoff. Windows registry
// and duplicate tests passed; other host platforms remain unobserved.
const messageRecordId = (from, to, key) => idFor(['message', from, to, key]);
function publicRecord(row) {
  if (row?.kind !== 'handoff' || row.id !== messageRecordId(row.from, row.to, row.workKey)) return row;
  const { id, from, to, nextAction: message, open } = row;
  return { id, kind: 'message', from, to, message, open };
}

function priorResult(row, entry) {
  return { ...(entry.receipt ?? { accepted: 'unknown', dispatched: 'unknown', messageId: entry.messageId }),
    coordinationId: row.id, duplicate: true, reason: 'already_recorded_do_not_send_again' };
}

// [dsh-session-bridge 2026-12-09 -06:00] Symptom: a decision that never left was
// reported as `dispatched:false` once and then frozen — a second identical answer
// call returned `already_recorded_do_not_send_again` from the stored receipt, so
// the requester could never receive it and nothing surfaced the gap. Evidence: this
// session's answer to coordination 3249c7c5… returned target_paused, and the follow-
// up read still showed the same unsent receipt as the recorded answer. Why: the
// answer branch treated any stored `answer` as a settled decision regardless of
// whether it was ever delivered. Choice: a receipt that proves nothing was sent
// (dispatched === false) is retryable, not final; keep it durable, re-check it on a
// later call and from the background sweep, and only permanent refusals stay
// settled. Unknown outcomes are never retried here — those keep their do-not-resend
// receipt. Verified by the unsent-answer retry regression; it does not claim the
// recipient acts on the input before its own owner resumes it.
// `target_paused` is included so records already stored by the old pause fence are
// healed rather than staying permanently lost.
const RETRYABLE_ANSWER_REASONS = new Set(['target_paused', 'target_not_available', 'target_cancelled', 'archived']);
const answerSettled = entry => entry?.receipt?.dispatched !== false;
const answerRetryable = entry => entry?.receipt?.dispatched === false && RETRYABLE_ANSWER_REASONS.has(entry.receipt.reason);

export function createCoordination(ctx, table) {
  let tail = Promise.resolve(), closing = false;
  const serial = fn => {
    const running = tail.then(fn);
    tail = running.then(() => {}, () => {});
    return running;
  };

  const callerStopped = (caller, signal) => signal?.aborted || closing || ctx.agents.get(caller.id) !== caller;

  // [dsh-session-bridge 2026-12-08 -06:00] Review and the temporary native
  // domain fixture reproduced a second inbox splice after claim when a caller
  // kept messageId but changed workKey; the native inbox dedups pending only.
  // Project ownership from the existing durable rows once per domain owner.
  // This covers historical/unknown reservations and all callers without a
  // second durable write, a per-send history scan, or disclosing another row.
  let deliveryOwners;
  const deliveryKey = (to, messageId) => JSON.stringify([to, messageId]);
  const deliveryOwner = (id, field) => `${id}:${field}`;
  function owners() {
    if (deliveryOwners) return deliveryOwners;
    const index = new Map();
    const add = (row, field, to) => {
      const messageId = row[field]?.messageId;
      if (!messageId) return;
      const key = deliveryKey(to, messageId);
      // Do not choose a winner from conflicting historical rows.
      index.set(key, index.has(key) ? null : deliveryOwner(row.id, field));
    };
    for (const [, row] of table.entries()) {
      add(row, 'open', row.to);
      add(row, 'answer', row.from);
      add(row, 'release', row.kind === 'request' ? row.to : row.from);
    }
    return deliveryOwners = index;
  }

  async function transport(caller, to, body, messageId, args, signal, need) {
    if (callerStopped(caller, signal)) return noSend('caller_stopped');
    const strict = strictCoordination(args);
    const ordinaryHandoff = args.action === 'handoff' && !strict;
    const requestedMode = requestedModeOf(args.mode);
    let found = ordinaryHandoff ? targetIdentity(ctx, to) : liveTarget(ctx, to);
    let unarchived = false;
    if (ordinaryHandoff) {
      // [session-bridge-sender-patch 2026-11-26 -06:00] The shared continuation
      // fence rejected new handoffs for paused Goals, cancelled turns and archives.
      // Installed AgentLoop.send already places waking input after an aborted
      // turn and the workspace gate requires unarchive before model execution.
      // Use those native owners, not Goal resume or a retry. Tests cover ordering,
      // native insertion, Goal isolation and strict refusals; not live adoption.
      // [session-bridge-sender-patch 2026-11-27 -06:00] sender.24 refused
      // live, unarchived targets with archive_registry_changed even without an
      // await: Cordis service lookups can return distinct facades. The rc.5
      // WorkspaceRegistry contract exposes native archive membership and durable
      // unarchive, not a stable facade identity. Sample only this recipient's
      // membership at each boundary. The dynamic-facade regression fails on
      // sender.24 and covers cold restore, re-archive, cancellation and unknown.
      let registry = ctx.workspaceRegistry;
      let archived = registry?.archivedSessionIds;
      if (!Array.isArray(archived)) return noSend('unsupported_native_contract');
      if (archived.includes(to) && typeof registry.unarchiveSession !== 'function') return noSend('unarchive_unavailable');
      if (found.reason === 'not_live') {
        // [dsh-session-bridge 2026-12-08 -06:00] A cold, unarchived recipient also
        // returned not_live in the isolated dispatch fixture: resolving was
        // accidentally nested under archive handling. Resolve just this identity
        // with the native controller; never create it or fall back on refusal.
        const controller = ctx.get?.('sessionController');
        if (typeof controller?.resolveAgent !== 'function') return noSend('session_resolution_unavailable');
        let resolved;
        try { resolved = await controller.resolveAgent(to); }
        catch { return { ...noSend('session_resolution_outcome_unknown'), targetPreparation: 'unknown_do_not_resend' }; }
        if (!resolved?.agent) return noSend(archived.includes(to) ? 'archived_session_not_resolved' : 'session_not_resolved');
        found = targetIdentity(ctx, to);
        if (found.agent !== resolved.agent) return noSend('target_identity_changed');
        registry = ctx.workspaceRegistry;
        archived = registry?.archivedSessionIds;
        if (!Array.isArray(archived)) return noSend('unsupported_native_contract');
      }
      if (callerStopped(caller, signal)) return noSend('caller_stopped');
      if (!found.agent) return noSend(found.reason);
      if (!canTakeTurn(found.agent)) return noSend('target_not_available');
      if (archived.includes(to)) {
        if (typeof registry.unarchiveSession !== 'function') return noSend('unarchive_unavailable');
        try { await registry.unarchiveSession(to); }
        catch { return { ...noSend('unarchive_outcome_unknown'), targetPreparation: 'unknown_do_not_resend' }; }
        unarchived = true;
      }
      // Recheck the exact native owner after awaiting. Never deliver to a
      // replacement agent or reissue unarchive if the target was re-archived.
      if (callerStopped(caller, signal)) return noSend('caller_stopped');
      if (!found.agent) return noSend(found.reason);
      const current = targetIdentity(ctx, to);
      if (current.agent !== found.agent) return noSend(current.reason ?? 'target_identity_changed');
      if (!canTakeTurn(current.agent)) return noSend('target_not_available');
      const currentArchived = ctx.workspaceRegistry?.archivedSessionIds;
      if (!Array.isArray(currentArchived)) return noSend('unsupported_native_contract');
      if (currentArchived.includes(to)) return noSend('archived');
    }
    if (!found.agent) return noSend(found.reason);
    const { agent } = found;
    if (need && !need(agent)) return noSend('recipient_no_longer_waiting');
    if (strict) return strictSend(ctx, caller, { ...args, sessionId: to, message: body }, signal);
    const message = { ...agentMessageWithSender(ctx, caller, body), id: messageId };
    const baseline = agent.session.seq - 1;
    if (!Number.isSafeInteger(baseline) || baseline < -1) return noSend('unsupported_native_contract');
    let dispatched = true;
    try { if (requestedMode === 'steer') agent.steer(message); else agent.followup(message); }
    catch { dispatched = 'unknown'; }
    const deliveryTarget = deliveryTargetOf(() => agent.session.snapshotEvents(), message.id, baseline);
    let durable = 'unknown';
    try { if (deliveryTarget !== 'unknown' && await ctx.sessions.flush(agent.session) === true) durable = true; } catch { /* retain exact uncertain admission */ }
    return { accepted: dispatched === true && deliveryTarget !== 'unknown' ? true : 'unknown', dispatched,
      sessionId: to, messageId: message.id, requestedMode, sinceSeq: baseline, deliveryTarget, durable,
      ...(unarchived ? { unarchived: true } : {}) };
  }

  async function persistDelivery(row, field, caller, args, body, to, messageId, signal, need) {
    const index = owners();
    const key = deliveryKey(to, messageId), owner = deliveryOwner(row.id, field);
    if (index.has(key) && index.get(key) !== owner) {
      const conflict = noSend('coordination_identity_conflict');
      if (field !== 'release') return conflict;
      // Releasing the resource is a local fact even when its one wake conflicts.
      await table.put(row.id, { ...row, release: { evidence: row.release.evidence, receipt: conflict } });
      return { ...conflict, recorded: true, coordinationId: row.id };
    }
    // Reserve before touching the inbox. The native table commits before
    // resolving put and quarantines ambiguous backend writes. The instance's
    // serial execution is the only writer; index only committed reservations.
    await table.put(row.id, row);
    index.set(key, owner);
    let receipt;
    try { receipt = await transport(caller, to, body, messageId, args, signal, need); }
    catch { receipt = { accepted: 'unknown', dispatched: 'unknown', reason: 'dispatch_outcome_unknown' }; }
    const result = { ...receipt, coordinationId: row.id, messageId,
      ...(field === 'open' && receipt.dispatched === false ? {
        requestedMode: args.mode ?? 'steer', strict: Object.hasOwn(args, 'expectedSeq'),
      } : {}),
      ...(field === 'release' ? { recorded: true } : {}) };
    try { await table.put(row.id, { ...row, [field]: { ...row[field], receipt: result } }); }
    catch { return { ...result, recordResult: 'unknown_do_not_resend' }; }
    return result;
  }

  async function execute(args, exec) {
    const caller = exec.agent, signal = exec.signal;
    if (closing || signal?.aborted || !caller || !text(caller.id, COORDINATION_MAX_LENGTHS.sessionId) || ctx.agents.get(caller.id) !== caller) return noSend('caller_stopped');
    const action = args.action;
    if (action === undefined) {
      if (Object.keys(args).some(k => !['sessionId', 'message', 'mode', 'messageId', 'expectedSeq', 'waitForReply'].includes(k))) return noSend('mixed_message_and_coordination');
      if (!nonEmptyText(args.sessionId) || caller.id === args.sessionId || !nonEmptyText(args.message)) return noSend('recipient_and_message_required');
      const over = firstTooLong(args, ['sessionId', 'message', 'messageId']);
      if (over) return over;
      let strict;
      try { strict = strictSendRequested(args); } catch (error) { return { ...noSend('invalid_strict_send'), message: error.message }; }
      if (!strict && !nonEmptyText(exec.callId)) return noSend('missing_native_call_id');
      const workKey = idFor(strict ? ['strict', args.messageId] : ['call', exec.callId]);
      const id = messageRecordId(caller.id, args.sessionId, workKey);
      const old = table.get(id);
      if (old) return old.nextAction === args.message ? priorResult(old, old.open) : noSend('coordination_identity_conflict');
      const target = liveTarget(ctx, args.sessionId);
      if (!target.agent) return noSend(target.reason);
      const messageId = args.messageId ?? `msg-${id}`;
      const row = { id, kind: 'handoff', from: caller.id, to: args.sessionId, workKey, nextAction: args.message, open: { messageId } };
      return persistDelivery(row, 'open', caller, args, args.message, row.to, messageId, signal);
    }
    if (Object.hasOwn(args, 'message')) return noSend('mixed_message_and_coordination');
    if (!actions.includes(action)) return noSend('no_coordination_operation');
    if (action === 'read') {
      if (!nonEmptyText(args.coordinationId)) return noSend('exact_coordination_id_required');
      if (args.coordinationId.length > COORDINATION_MAX_LENGTHS.coordinationId) return fieldTooLong('coordinationId', args.coordinationId);
      const row = publicRecord(table.get(args.coordinationId));
      return visible(row, caller.id) ? { dispatched: false, record: row } : noSend('no_participant_record');
    }
    if (action === 'record') {
      if (!nonEmptyText(args.workKey) || !nonEmptyText(args.evidence)) return noSend('work_ref_and_fact_required');
      const over = firstTooLong(args, ['workKey', 'evidence']);
      if (over) return over;
      const id = idFor(['record', caller.id, args.workKey.trim()]);
      const old = table.get(id);
      if (old) return { ...noSend('already_recorded'), recorded: true, coordinationId: id };
      await table.put(id, { id, kind: 'record', from: caller.id, workKey: args.workKey.trim(), evidence: args.evidence.trim() });
      return { dispatched: false, recorded: true, coordinationId: id };
    }
    if (action === 'request' || action === 'handoff' || action === 'continuation') {
      if (!nonEmptyText(args.sessionId) || caller.id === args.sessionId || !nonEmptyText(args.nextAction) || !nonEmptyText(args.workKey)) return noSend('exact_recipient_work_and_action_required');
      const over = firstTooLong(args, ['sessionId', 'workKey', 'nextAction', 'sourceSessionId',
        ...(action === 'handoff' || Object.hasOwn(args, 'expectedSeq') ? ['messageId'] : [])]);
      if (over) return over;
      const strict = strictCoordination(args);
      if (action === 'continuation' && !strict) return noSend('exact_continuation_fence_required');
      const ordinaryHandoff = action === 'handoff' && !strict;
      const lookup = ordinaryHandoff ? null : liveTarget(ctx, args.sessionId);
      if (lookup && !lookup.agent) return noSend(lookup.reason);
      const owner = action === 'continuation' ? lookup.agent : caller;
      const source = workReference(args, ordinaryHandoff ? undefined : owner.session);
      const workKey = args.workKey.trim();
      const id = idFor([action, caller.id, args.sessionId, workKey]);
      // Preserve readback for an already-recorded handoff/continuation pair.
      const otherAction = ordinaryHandoff ? 'continuation' : action === 'continuation' ? 'handoff' : null;
      const alternate = otherAction && args.messageId === workKey
        ? table.get(idFor([otherAction, caller.id, args.sessionId, workKey])) : undefined;
      const old = table.get(id) ?? (alternate?.open.messageId === args.messageId ? alternate : undefined);
      const receipt = old?.open.receipt;
      if (old && (receipt?.dispatched !== false || receipt.targetPreparation === 'unknown_do_not_resend')) return priorResult(old, old.open);
      if (old && (old.id !== id || old.nextAction !== args.nextAction.trim() || (source && !sameSource(old.source, source))
        || (args.messageId && old.open.messageId !== args.messageId)
        || (receipt.requestedMode !== undefined && receipt.requestedMode !== (args.mode ?? 'steer'))
        || (receipt.strict !== undefined && receipt.strict !== strict))) return noSend('coordination_identity_conflict');
      const messageId = old?.open.messageId ?? args.messageId ?? `coord-${id}`;
      const row = old ? { ...old, open: { messageId } }
        : { id, kind: action, from: caller.id, to: args.sessionId, ...(source ? { source } : {}), workKey, nextAction: args.nextAction.trim(), open: { messageId } };
      return persistDelivery(row, 'open', caller, args, openingText(row), row.to, messageId, signal);
    }
    if (!nonEmptyText(args.coordinationId)) return noSend('exact_coordination_id_required');
    if (args.coordinationId.length > COORDINATION_MAX_LENGTHS.coordinationId) return fieldTooLong('coordinationId', args.coordinationId);
    const row = publicRecord(table.get(args.coordinationId));
    if (!visible(row, caller.id) || !['request', 'handoff'].includes(row.kind)) return noSend('no_participant_record');
    if (row.open.receipt?.accepted !== true) return noSend('opening_delivery_unconfirmed');
    if (action === 'answer') {
      if (row.kind !== 'request' || caller.id !== row.to) return noSend('no_open_request_to_answer');
      // A recorded answer stands only if it was actually delivered. An undelivered
      // one is re-attempted on the next call (same messageId, so the native inbox
      // still dedups) instead of being reported as an already-sent decision.
      if (row.answer && answerSettled(row.answer)) return priorResult(row, row.answer);
      if (!row.answer || !answerRetryable(row.answer)) {
        if (!['granted', 'declined', 'answered'].includes(args.outcome) || !nonEmptyText(args.evidence)) return noSend('decision_and_fact_required');
        if (args.evidence.length > COORDINATION_MAX_LENGTHS.evidence) return fieldTooLong('evidence', args.evidence);
      }
      const messageId = `answer-${row.id}`;
      // [dsh-session-bridge 2026-12-22 -06:00] A synthetic archived refusal
      // followed by a lost retry receipt left the old refusal eligible for a
      // second sweep. Reserve only the original decision and identity: a
      // missing receipt now means unknown, including after owner recreation.
      const answer = row.answer && answerRetryable(row.answer)
        ? { outcome: row.answer.outcome, evidence: row.answer.evidence, messageId }
        : { outcome: args.outcome, evidence: args.evidence.trim(), messageId };
      return persistDelivery({ ...row, answer }, 'answer', caller, {},
        `Decision on coordination ${row.id} (${row.workKey}): ${answer.outcome}\n${answer.evidence}\nNo receipt reply needed.`, row.from, messageId, signal);
    }
    // The holder alone records release. The other participant alone can arm a
    // real blocked next action; neither can request a wake on the other's behalf.
    const holder = row.kind === 'request' ? row.from : row.to;
    const waiter = row.kind === 'request' ? row.to : row.from;
    if (action === 'wait_release' || action === 'unwait_release') {
      if (caller.id !== waiter || row.release) return noSend('not_waiter_or_already_released');
      if (action === 'wait_release') {
        if (!nonEmptyText(args.nextAction)) return noSend('blocked_next_action_required');
        if (args.nextAction.length > COORDINATION_MAX_LENGTHS.nextAction) return fieldTooLong('nextAction', args.nextAction);
      }
      if (action === 'wait_release' && row.wait) return { dispatched: false, recorded: true, coordinationId: row.id };
      await table.put(row.id, { ...row, wait: action === 'wait_release' ? { cursor: caller.session.seq, nextAction: args.nextAction.trim() } : null });
      return { dispatched: false, recorded: true, coordinationId: row.id };
    }
    if (caller.id !== holder || !nonEmptyText(args.evidence) || (row.kind === 'request' && row.answer?.outcome !== 'granted')) return noSend('release_requires_exact_holder_and_fact');
    if (args.evidence.length > COORDINATION_MAX_LENGTHS.evidence) return fieldTooLong('evidence', args.evidence);
    if (row.release) return { ...priorResult(row, row.release), recorded: true };
    const release = { evidence: args.evidence.trim() };
    const target = ctx.agents.get(waiter);
    if (!observedWait(target?.session, row.wait)) {
      await table.put(row.id, { ...row, wait: null, release: { ...release, receipt: noSend('record_only') } });
      return { dispatched: false, recorded: true, coordinationId: row.id };
    }
    const messageId = `release-${row.id}`;
    return persistDelivery({ ...row, wait: null, release: { ...release, messageId } }, 'release', caller, {},
      `Resource release recorded for coordination ${row.id} (${row.workKey}): ${release.evidence}\nResume the previously waiting action after checking actual availability: ${row.wait.nextAction}\nNo receipt reply needed.`,
      waiter, messageId, signal, agent => agent === target && observedWait(agent.session, row.wait));
  }
  // [dsh-session-bridge 2026-12-09 -06:00] An answer that never left stays durable
  // and undelivered; nothing else would ever pick it up unless the sender happened
  // to call again, which hid the gap. Sweep the stored rows and re-attempt every
  // undelivered decision whose author session is still live, so the requester
  // eventually receives it without anyone remembering to retry. Uses the same
  // serial owner and the same messageId, so a retry can never double-deliver;
  // unknown outcomes are excluded by answerRetryable and are never replayed.
  async function sweepAnswers() {
    if (closing) return { retried: 0 };
    let retried = 0;
    for (const [, row] of table.entries()) {
      if (closing) break;
      if (row.kind !== 'request' || !answerRetryable(row.answer)) continue;
      const author = ctx.agents.get(row.to);
      if (!author || ctx.agents.get(author.id) !== author) continue;
      const args = { action: 'answer', coordinationId: row.id };
      const result = await serial(() => execute(args, { agent: author }));
      if (result?.dispatched === true) retried += 1;
    }
    return { retried };
  }
  return {
    execute: (args, exec) => serial(() => execute(args, exec)),
    sweepAnswers,
    close() { closing = true; return tail; },
  };
}
