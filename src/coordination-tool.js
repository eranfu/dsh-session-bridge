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
export const COORDINATION_DOMAIN = Object.freeze({ name: 'session_bridge_coordination', version: 1, layout: 'per-record', tables: {
  records: { valueSchema: z.union([
    z.strictObject({ ...parties, kind: z.literal('record'), evidence: small(1200) }),
    z.strictObject({ ...parties, kind: z.enum(['request', 'handoff', 'continuation']), to: small(256),
      source: z.strictObject({ sessionId: small(256), seq, messageId: small(256), kind: z.enum(['user', 'relay']), senderSessionId: small(256).optional() }),
      nextAction: small(1600), open: z.strictObject(delivery),
      answer: z.strictObject({ ...delivery, outcome: z.enum(['granted', 'declined', 'answered']), evidence: small(1200) }).optional(),
      wait: z.strictObject({ cursor: seq, nextAction: small(1600) }).nullable().optional(),
      release: z.strictObject({ ...delivery, messageId: small(256).optional(), evidence: small(1200) }).optional(),
    }),
  ]) },
} });

export function registerCoordinationTool(ctx, defineTool, focusedDescription) {
  let owner;
  ctx.inject(['storageDomain'], scoped => {
    scoped.effect(async () => {
      const domain = await scoped.storageDomain.open(COORDINATION_DOMAIN);
      const current = createCoordination(ctx, domain.table('records'));
      owner = current;
      return async () => {
        if (owner === current) owner = undefined;
        await current.close();
        await domain.close();
      };
    }, 'session-bridge: coordination record owner');
  });

  ctx.tools.register(defineTool({
    name: 'session_bridge_send',
    description: focusedDescription('Coordinate one existing responsibility. Free text alone does not send, change an inbox, or wake anyone. Request a decision or hand off a concrete next action to its exact live owner; cite the native input and use a stable workKey for this occurrence. Use answer only for the open request; never acknowledge receipt. For release, record the fact once. It notifies the other participant only if they recorded a still-current blocked next action for this exact coordination. For status that must be kept locally, use record; otherwise do nothing. Use read with the exact coordinationId to inspect state or reconcile an uncertain send. Do not resume/unarchive or switch routes to recover a refused or uncertain send. Native user sends are separate.'),
    parameters: {
      action: { type: 'string', enum: actions, description: 'request / handoff opens work; answer settles an open request; wait_release / unwait_release changes only your own release wait; release or record saves facts; read is passive. continuation is for a guarded existing-assignment consumer.' },
      sessionId: { type: 'string', description: 'Exact live owner for request/handoff/continuation. For an existing record the other participant is derived, not supplied.' },
      message: { type: 'string', description: 'Legacy argument; does not cause a send. Use the coordination operation or native human input instead.' },
      sourceSeq: { type: 'integer', description: 'Exact committed local human or AI-relay input supporting this request/handoff; a guarded continuation cites the receiving assignment instead. A citation does not grant authority.' },
      workKey: { type: 'string', description: 'Same stable reference for the same real work/resource occurrence; do not mint another to repeat a send. Required to open work or keep a record.' },
      nextAction: { type: 'string', description: 'Only the concrete action the recipient needs now. For wait_release, YOUR blocked next action once the exact resource is available.' },
      coordinationId: { type: 'string', description: 'Exact ID of the previously recorded request or handoff. For answer, wait_release, unwait_release, release and read only.' },
      outcome: { type: 'string', enum: ['granted', 'declined', 'answered'], description: 'Material decision for an open request, not a receipt.' },
      evidence: { type: 'string', description: 'Minimal decision, release observation or local fact and its checkable reference. For answer, release or record.' },
      mode: { type: 'string', enum: ['steer', 'queue'], description: 'steer (default) delivers at the next step boundary without stopping work; queue deliberately schedules a later turn. For opening work only.' },
      expectedSeq: { type: 'integer', description: 'Strict send: exact last committed target event, with messageId. Live idle, unchanged and unarchived only, with no pending input/open turn.' },
      messageId: { type: 'string', description: 'Strict send: stable paired ID for exact reconciliation. Never change it in order to resend.' },
      waitForReply: { type: 'boolean', description: 'Only false or omitted. Open a request for an actual decision; do not wait for a courtesy reply.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const delivered = value.dispatched === true && value.accepted === true && !value.duplicate;
        const lines = value.record ? [JSON.stringify(value.record)]
          : delivered ? [`sent to ${value.sessionId}`, ...deliveryFeedbackLines(value)]
            : ['Coordination state (no new confirmed dispatch).', `dispatched: ${value.dispatched}`,
              ...(value.reason ? [value.reason] : []), ...(value.strict ? strictSendFeedback(value) : [])];
        if (value.coordinationId) lines.push(`coordinationId: ${value.coordinationId} (read state; do not resend an unknown outcome)`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      if (!args.action) return { accepted: false, dispatched: false, reason: 'no_coordination_operation' };
      if (!owner) return { accepted: false, dispatched: false, reason: 'coordination_storage_unavailable' };
      if (args.waitForReply === true) return { accepted: false, dispatched: false, reason: 'use_request_for_material_answer' };
      return owner.execute(args, exec);
    },
  }));
}
