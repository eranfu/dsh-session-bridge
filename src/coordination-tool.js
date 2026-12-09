import { z } from 'zod';
import { actions, createCoordination } from './coordination.js';
import { deliveryFeedbackLines } from './send-delivery.js';
import { strictSendFeedback } from './strict-send.js';

const small = max => z.string().min(1).max(max);
const seq = z.number().int().nonnegative();
const id = z.string().regex(/^[a-f0-9]{64}$/);
const parties = { id, from: small(256), workKey: small(200) };
const receipt = z.record(z.string(), z.json()).optional();
const delivery = { messageId: small(256), receipt };
const nativeSource = z.strictObject({ sessionId: small(256), seq, messageId: small(256), kind: z.enum(['user', 'relay']), senderSessionId: small(256).optional() });
const citation = z.strictObject({ kind: z.literal('citation'), sessionId: small(256).optional(), seq });
const work = { ...parties, to: small(256), nextAction: small(1600), open: z.strictObject(delivery),
  answer: z.strictObject({ ...delivery, outcome: z.enum(['granted', 'declined', 'answered']), evidence: small(1200) }).optional(),
  wait: z.strictObject({ cursor: seq, nextAction: small(1600) }).nullable().optional(),
  release: z.strictObject({ ...delivery, messageId: small(256).optional(), evidence: small(1200) }).optional(),
};

// [dsh-session-bridge 2026-12-08 -06:00] The fork's first build returned
// coordination_storage_unavailable: its v1 decoder refused historical handoffs
// without source or with a citation, both shapes emitted by handoffCitation.
// A single invalid record prevents the entire native domain from opening.
// Match the v1 writer instead of dropping records or inventing provenance:
// existing message IDs and receipts must still suppress duplicate dispatch.
// The temporary regression opens both shapes and tests new native-inbox dispatch
// and dedup; requests and continuations still require committed native provenance.
export const COORDINATION_DOMAIN = Object.freeze({ name: 'session_bridge_coordination', version: 1, layout: 'per-record', tables: {
  records: { valueSchema: z.union([
    z.strictObject({ ...parties, kind: z.literal('record'), evidence: small(1200) }),
    z.strictObject({ ...work, kind: z.enum(['request', 'continuation']), source: nativeSource }),
    z.strictObject({ ...work, kind: z.literal('handoff'), source: z.union([nativeSource, citation]).optional() }),
  ]) },
} });

const storageCodes = new Set(['already-open', 'backend-not-found', 'facet-unsupported', 'version-mismatch', 'malformed-medium', 'invalid-record', 'unknown-state', 'EACCES', 'EPERM', 'EROFS', 'ENOSPC']);
const unavailable = (storageCode) => ({ accepted: false, dispatched: false, reason: 'coordination_storage_unavailable', storageCode });

// [dsh-session-bridge 2026-12-09 -06:00] Symptom: an undelivered coordination answer
// sat in the durable record until the sender happened to call again, so the decision
// was effectively lost and nothing surfaced it. Evidence: this session's answer to
// coordination 3249c7c5… was refused at dispatch time and stayed unsent while every
// later read showed it as the recorded answer. Why: records are only written on an
// explicit call, so a refused send had no owner to retry it. Choice: a background
// sweep re-attempts undelivered answers while their author is live, using the same
// owner and messageId (native inbox dedup keeps it at-most-once). It never touches
// unknown outcomes. Verified by the unsent-answer retry regression.
export const COORDINATION_RETRY_MS = 60_000;

export function registerCoordinationTool(ctx, defineTool, focusedDescription) {
  let opening;
  ctx.inject(['storageDomain'], scoped => {
    scoped.effect(() => {
      // [dsh-session-bridge 2026-12-08 -06:00] The mounted tool previously
      // conflated a pending native open, a closed scope and an invalid record.
      // Share the one native open, not a retry or a second ledger. Bind calls
      // to this owner generation so a closing scope cannot admit a late send.
      // The startup/dispose fixture exercises that barrier and its error codes.
      const start = {};
      opening = start;
      start.ready = (async () => {
        let domain;
        try {
          domain = await scoped.storageDomain.open(COORDINATION_DOMAIN);
          const owner = createCoordination(ctx, domain.table('records'));
          start.owner = owner;
          return { domain, owner };
        } catch (error) {
          if (domain) await domain.close().catch(() => {});
          return { error: storageCodes.has(error?.code) ? error.code : 'open-failed' };
        }
      })();
      // Same owner generation as the tool: a closing scope must not schedule another
      // sweep, and the interval is cleared with this effect. Cordis scoped contexts
      // expose the fork-scoped timer; fall back to the plugin context if not.
      const timers = typeof scoped.setInterval === 'function' ? scoped : ctx;
      let timer;
      if (typeof timers.setInterval === 'function') {
        timer = timers.setInterval(() => {
          if (opening !== start) return;
          void start.ready.then(async result => {
            if (opening !== start || !result.owner) return;
            try { await result.owner.sweepAnswers(); } catch { /* a failed sweep must not crash the host */ }
          }).catch(() => {});
        }, COORDINATION_RETRY_MS);
      }
      return async () => {
        if (opening === start) opening = undefined;
        if (timer !== undefined) { try { timers.clearInterval?.(timer); } catch { /* noop */ } }
        // Close synchronously before a just-committed reservation can resume transport.
        const draining = start.owner?.close();
        const result = await start.ready;
        if (!result.owner) return;
        try { await (draining ?? result.owner.close()); } finally { await result.domain.close(); }
      };
    }, 'session-bridge: coordination record owner');
  });

  // [dsh-session-bridge 2026-12-09 -06:00] Symptom: the model-visible contract
  // contradicted the code. The description said "exact live owner" and "Do not
  // resume/unarchive", but an ordinary handoff (transport() in coordination.js)
  // restores an existing offline recipient through sessionController.resolveAgent
  // and unarchives an archived one before dispatch. The render also dropped the
  // "Do not resend" line for targetPreparation/recordResult unknown_do_not_resend.
  // Evidence: the parent-repo patch dsh/session-bridge-sender-patch/coordination-tool.js
  // (last at 914bd92e^) carried this wording and render lines; they were lost when
  // the fork replaced the patch (734167d/ccbdd21 rewrote the text). Why: a model
  // told "live only, never unarchive" will not hand off to a cold/archived owner,
  // and one not told "Do not resend" on an unknown preparation may resend.
  // Choice: restore the old patch wording, corrected to what the code does now
  // (offline restore, live+unarchived rule for request/answer/release/strict/
  // continuation); text only, no behaviour change. Verified by a temporary check
  // that fails on e7c3d99 and passes here (description, params, render lines).
  ctx.tools.register(defineTool({
    name: 'session_bridge_send',
    description: focusedDescription('Coordinate one existing responsibility. Free text alone does not send, change an inbox, or wake anyone. Request a decision or hand off a concrete next action to its exact owner; use a stable workKey for this occurrence. Hand off only work already authorized. A request (citing your committed native input), answer, release notification, continuation or strict send (expectedSeq) reaches only a live, unarchived owner and is otherwise refused. An ordinary handoff may cite the original source; it restores its existing offline recipient and unarchives it if needed (it never creates a session), and wakes normal work without rearming any Goal. Use answer only for the open request; never acknowledge receipt. For release, record the fact once. It notifies the other participant only if they recorded a still-current blocked next action for this exact coordination. For status that must be kept locally, use record; otherwise do nothing. Use read with the exact coordinationId to inspect state or reconcile an uncertain send. Do not retry an uncertain send or switch routes to recover one. Native user sends are separate.'),
    parameters: {
      action: { type: 'string', enum: actions, description: 'request / handoff opens work; answer settles an open request; wait_release / unwait_release changes only your own release wait; release or record saves facts; read is passive. continuation is for a guarded existing-assignment consumer.' },
      sessionId: { type: 'string', description: 'Exact owner for request/handoff/continuation. Requests, continuations and strict sends need it live and unarchived; only an ordinary handoff restores an existing offline recipient or unarchives an archived one. For an existing record the other participant is derived, not supplied.' },
      message: { type: 'string', description: 'Legacy argument; does not cause a send. Use the coordination operation or native human input instead.' },
      sourceSeq: { type: 'integer', description: 'Ordinary handoff: optional event number in the original work session, for citation only. Request or strict handoff: exact committed sender-local input. Continuation: exact committed input in the receiving session.' },
      sourceSessionId: { type: 'string', description: 'Optional original work session for an ordinary handoff citation, paired with sourceSeq. A citation does not grant authority.' },
      workKey: { type: 'string', description: 'Same stable reference for the same real work/resource occurrence; do not mint another to repeat a send. Required to open work or keep a record.' },
      nextAction: { type: 'string', description: 'Only the concrete action the recipient needs now. For wait_release, YOUR blocked next action once the exact resource is available.' },
      coordinationId: { type: 'string', description: 'Exact ID of the previously recorded request or handoff. For answer, wait_release, unwait_release, release and read only.' },
      outcome: { type: 'string', enum: ['granted', 'declined', 'answered'], description: 'Material decision for an open request, not a receipt.' },
      evidence: { type: 'string', description: 'Minimal decision, release observation or local fact and its checkable reference. For answer, release or record.' },
      mode: { type: 'string', enum: ['steer', 'queue'], description: 'steer (default) delivers at the next step boundary without stopping work; queue deliberately schedules a later turn. For opening work only.' },
      expectedSeq: { type: 'integer', description: 'Strict send: exact last committed target event, with messageId. Live idle, unchanged and unarchived only, with no pending input/open turn.' },
      messageId: { type: 'string', description: 'Strict send: stable paired ID for exact reconciliation. On an ordinary handoff, an optional stable ID for exact readback without a cursor (not a fence). Never change it in order to resend.' },
      waitForReply: { type: 'boolean', description: 'Only false or omitted. Open a request for an actual decision; do not wait for a courtesy reply.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const delivered = value.dispatched === true && value.accepted === true && !value.duplicate;
        const lines = value.record ? [JSON.stringify(value.record)]
          : delivered ? [`sent to ${value.sessionId}`, ...deliveryFeedbackLines(value)]
            : ['Coordination state (no new confirmed dispatch).', `dispatched: ${value.dispatched}`,
              ...(value.reason ? [value.reason] : []), ...(value.storageCode ? [`storage: ${value.storageCode}`] : []),
              ...(value.strict ? strictSendFeedback(value) : [])];
        if (delivered && value.unarchived) lines.push('The recipient was unarchived before dispatch.');
        if (value.targetPreparation === 'unknown_do_not_resend') lines.push('Recipient preparation outcome is unknown; reconcile before acting. Do not resend.');
        if (value.recordResult === 'unknown_do_not_resend') lines.push('The delivery receipt could not be recorded; the outcome above stands. Do not resend.');
        if (value.coordinationId) lines.push(`coordinationId: ${value.coordinationId} (read state; do not resend an unknown outcome)`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      if (!args.action) return { accepted: false, dispatched: false, reason: 'no_coordination_operation' };
      if (args.waitForReply === true) return { accepted: false, dispatched: false, reason: 'use_request_for_material_answer' };
      const start = opening;
      if (!start) return unavailable('not-mounted');
      const result = await start.ready;
      if (opening !== start) return unavailable('closed');
      if (!result.owner) return unavailable(result.error);
      return result.owner.execute(args, exec);
    },
  }));
}
