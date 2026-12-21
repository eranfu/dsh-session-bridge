import { z } from 'zod';
import { actions, COORDINATION_MAX_LENGTHS, createCoordination } from './coordination.js';
import { deliveryFeedbackLines } from './send-delivery.js';
import { strictSendFeedback } from './strict-send.js';

const small = max => z.string().min(1).max(max);
const seq = z.number().int().nonnegative();
const id = z.string().regex(/^[a-f0-9]{64}$/);
const parties = { id, from: small(COORDINATION_MAX_LENGTHS.sessionId), workKey: small(COORDINATION_MAX_LENGTHS.workKey) };
const receipt = z.record(z.string(), z.json()).optional();
const delivery = { messageId: small(COORDINATION_MAX_LENGTHS.messageId), receipt };
const nativeSource = z.strictObject({ sessionId: small(COORDINATION_MAX_LENGTHS.sessionId), seq, messageId: small(COORDINATION_MAX_LENGTHS.messageId), kind: z.enum(['user', 'relay']), senderSessionId: small(COORDINATION_MAX_LENGTHS.sessionId).optional() });
const citation = z.strictObject({ kind: z.literal('citation'), sessionId: small(COORDINATION_MAX_LENGTHS.sourceSessionId).optional(), seq });
const work = { ...parties, to: small(COORDINATION_MAX_LENGTHS.sessionId), nextAction: small(COORDINATION_MAX_LENGTHS.nextAction), open: z.strictObject(delivery),
  answer: z.strictObject({ ...delivery, outcome: z.enum(['granted', 'declined', 'answered']), evidence: small(COORDINATION_MAX_LENGTHS.evidence) }).optional(),
  wait: z.strictObject({ cursor: seq, nextAction: small(COORDINATION_MAX_LENGTHS.nextAction) }).nullable().optional(),
  release: z.strictObject({ ...delivery, messageId: small(COORDINATION_MAX_LENGTHS.messageId).optional(), evidence: small(COORDINATION_MAX_LENGTHS.evidence) }).optional(),
};

export const COORDINATION_DOMAIN = Object.freeze({ name: 'session_bridge_coordination', version: 1, layout: 'per-record', tables: {
  records: { valueSchema: z.union([
    z.strictObject({ ...parties, kind: z.literal('record'), evidence: small(COORDINATION_MAX_LENGTHS.evidence) }),
    z.strictObject({ ...work, kind: z.enum(['request', 'continuation']), source: nativeSource }),
    z.strictObject({ ...work, kind: z.literal('handoff'), source: z.union([nativeSource, citation]).optional() }),
  ]) },
} });

function renderPtcSendEntry(parameters) {
  const members = [];
  for (const [key, prop] of Object.entries(parameters.properties ?? {})) {
    if (typeof prop.description === 'string' && prop.description.length > 0) {
      const collapsed = prop.description.replace(/\s+/g, ' ').trim().replaceAll('*/', '*\\/');
      members.push(`    /** ${collapsed} */`);
    }
    const typeText = Array.isArray(prop.enum)
      ? prop.enum.map(v => JSON.stringify(v)).join(' | ')
      : (prop.type === 'integer' ? 'number' : prop.type);
    members.push(`    ${key}?: ${typeText};`);
  }
  return `  session_bridge_send: {\n${members.join('\n')}\n  } & Record<string, JsonValue>;`;
}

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
  // [dsh-session-bridge 2026-12-15 -06:00] Symptom: inspecting session_bridge_send
  // exposed no maxLength bounds, so callers sent >1600-char nextAction payloads on
  // their first handoff and received generic exact_recipient_work_and_action_required
  // (observed on Turn 9 events 3073/3078). Why: @deepseek-ai/dsh-tools defineTool()
  // rejects maxLength in its author-DSL compiler, and PtcExecutor's tools:sdk
  // renderer degrades raw schemas containing maxLength to `unknown`. Choice: compile
  // base type/enum validation through defineTool() first (so over-length inputs reach
  // coordination.js and return structured <field>_too_long with dispatched:false
  // instead of throwing ToolArgsError), project COORDINATION_MAX_LENGTHS onto the
  // registered JSON Schema properties and descriptions, and restore the full typed
  // TypeScript entry in system-prompt/assemble when PTC renders `unknown`.
  // [dsh-session-bridge 2026-12-21 -06:00] The mounted tool accepted missing
  // sourceSeq as input, then returned a generic refusal. The rc.5 defineTool
  // parameter DSL compiles a flat object and lacks action-dependent required
  // fields. Retain the typed PTC object and enforce the condition at the owner
  // before any writes; project the same rule here so callers see it in advance.
  const base = defineTool({
    name: 'session_bridge_send',
    description: focusedDescription('Coordinate one existing responsibility. Free text alone does not send, change an inbox, or wake anyone. Request a decision or hand off a concrete next action to its exact owner; use a stable workKey for this occurrence. Hand off only work already authorized. Before calling: sourceSeq is required for request and strict handoff (handoff with expectedSeq and messageId); use the exact committed native input in the sender session. A continuation requires sourceSeq from the receiving session plus expectedSeq and messageId. Event numbers are session-local; do not guess them. A request, answer, release notification, continuation or strict send reaches only a live, unarchived owner and is otherwise refused. An ordinary handoff may cite the original source; it restores its existing offline recipient and unarchives it if needed (it never creates a session), and wakes normal work without rearming any Goal. Use answer only for the open request; never acknowledge receipt. For release, record the fact once. It notifies the other participant only if they recorded a still-current blocked next action for this exact coordination. For status that must be kept locally, use record; otherwise do nothing. Use read with the exact coordinationId to inspect state or reconcile an uncertain send. dispatched:false is not a successful send. Never retry an uncertain send or switch routes to recover one. Native user sends are separate. Enforced maxLength limits (UTF-16 code units): nextAction <= 1600, evidence <= 1200, sessionId / sourceSessionId / messageId <= 256, workKey <= 200, coordinationId <= 64.'),
    parameters: {
      action: { type: 'string', enum: actions, description: 'request and strict handoff require sourceSeq from the sender; continuation requires sourceSeq from the receiver and the strict fence. Ordinary handoff permits an optional citation. answer settles an open request; wait_release / unwait_release changes only your own wait; release or record saves facts; read is passive.' },
      sessionId: { type: 'string', description: 'Exact owner for request/handoff/continuation (max 256 chars). Requests, continuations and strict sends need it live and unarchived; only an ordinary handoff restores an existing offline recipient or unarchives an archived one. For an existing record the other participant is derived, not supplied.' },
      message: { type: 'string', description: 'Legacy argument; does not cause a send. Use the coordination operation or native human input instead.' },
      sourceSeq: { type: 'integer', description: 'Required for request or strict handoff: exact committed native user input or relay in the sender session. Required for continuation: exact committed native user input or relay in the receiving session. Ordinary handoff: optional original-session citation only. Never substitute the target cursor.' },
      sourceSessionId: { type: 'string', description: 'Optional original work session for an ordinary handoff citation (max 256 chars); a citation does not grant authority. Omit for request, strict handoff or continuation; if passed there it must match the required source session.' },
      workKey: { type: 'string', description: 'Same stable reference for the same real work/resource occurrence; do not mint another to repeat a send. Required to open work or keep a record (max 200 chars).' },
      nextAction: { type: 'string', description: 'Only the concrete action the recipient needs now (max 1600 chars). For wait_release, YOUR blocked next action once the exact resource is available (max 1600 chars).' },
      coordinationId: { type: 'string', description: 'Exact ID of the previously recorded request or handoff (max 64 chars). For answer, wait_release, unwait_release, release and read only.' },
      outcome: { type: 'string', enum: ['granted', 'declined', 'answered'], description: 'Material decision for an open request, not a receipt.' },
      evidence: { type: 'string', description: 'Minimal decision, release observation or local fact and its checkable reference (max 1200 chars). For answer, release or record.' },
      mode: { type: 'string', enum: ['steer', 'queue'], description: 'steer (default) delivers at the next step boundary without stopping work; queue deliberately schedules a later turn. For opening work only.' },
      expectedSeq: { type: 'integer', description: 'Strict send: exact last committed target event, with messageId. Live idle, unchanged and unarchived only, with no pending input/open turn.' },
      messageId: { type: 'string', description: 'Strict send: stable paired ID for exact reconciliation (max 256 chars). On an ordinary handoff, an optional stable ID for exact readback without a cursor (not a fence, max 256 chars). Never change it in order to resend.' },
      waitForReply: { type: 'boolean', description: 'Only false or omitted. Open a request for an actual decision; do not wait for a courtesy reply.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const delivered = value.dispatched === true && value.accepted === true && !value.duplicate;
        const lengthDetail = typeof value.field === 'string' && Number.isInteger(value.maxLength) && Number.isInteger(value.actualLength)
          ? [`${value.field} length ${value.actualLength} exceeds maxLength ${value.maxLength}`]
          : [];
        const lines = value.record ? [JSON.stringify(value.record)]
          : delivered ? [`sent to ${value.sessionId}`, ...deliveryFeedbackLines(value)]
            : ['Coordination state (no new confirmed dispatch).', `dispatched: ${value.dispatched}`,
              ...(value.reason ? [value.reason] : []), ...lengthDetail,
               ...(typeof value.guidance === 'string' ? [value.guidance] : []),
              ...(value.storageCode ? [`storage: ${value.storageCode}`] : []),
              ...(value.strict ? strictSendFeedback(value) : [])];
        if (delivered && value.unarchived) lines.push('The recipient was unarchived before dispatch.');
        if (value.dispatched === 'unknown' && !value.strict) lines.push('Dispatch outcome is unknown; reconcile the exact record. Do not resend.');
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
  });
  const parameters = {
    ...base.parameters,
    properties: Object.fromEntries(Object.entries(base.parameters.properties).map(([key, prop]) => [
      key,
      Object.hasOwn(COORDINATION_MAX_LENGTHS, key) ? { ...prop, maxLength: COORDINATION_MAX_LENGTHS[key] } : prop,
    ])),
  };
  ctx.tools.register({ ...base, parameters });
  if (typeof ctx.on === 'function') {
    const ptcEntry = renderPtcSendEntry(base.parameters);
    ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const result = await next();
      if (!Array.isArray(result?.sections) || !result.sections.some(s => s?.name === 'tools:sdk' && typeof s.text === 'string' && s.text.includes('  session_bridge_send: unknown;'))) {
        return result;
      }
      return {
        ...result,
        sections: result.sections.map(section => section?.name === 'tools:sdk' && typeof section.text === 'string'
          ? { ...section, text: section.text.replace('  session_bridge_send: unknown;', () => ptcEntry) }
          : section),
      };
    });
  }
}
