/**
 * [session-bridge-sender-patch 2026-11-02 -08:00]
 * The 0.7.0 send handler passes only args.message to userMessage(); its inbox
 * entries therefore show no sender and look like direct human input. This was
 * confirmed against the distributed src/tools.ts and lib/index.js, including
 * both queue and steer. Prefixing the delivered text (not just tool output)
 * makes the same identity visible in queued UI, history and model context.
 * Identity comes only from exec.agent; sessionTitle.get() supplies an optional
 * send-time label. The current Host's native agent-message/relay source (as used
 * by dsh-subagent createAgentMessage) also prevents peer text being classified as
 * direct human input. No new event format or routing is introduced. Regression
 * tests cover both routes, missing title/context and hostile labels; this is
 * provenance for readability, not authentication of forwarded content.
 */
import { randomUUID } from 'node:crypto';

function inlineLabel(value, limit) {
  if (typeof value !== 'string') return '';
  return Array.from(value
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/`/g, 'ˋ')
    .trim()).slice(0, limit).join('');
}

/** Build a single native relay from the actual tool caller, never arguments. */
export function agentMessageWithSender(ctx, caller, text) {
  const id = caller?.id;
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('session_bridge_send requires an agent caller for sender attribution');
  }
  let title;
  try {
    const titles = typeof ctx?.get === 'function' ? ctx.get('sessionTitle') : undefined;
    title = titles?.get(caller.session)?.title;
  } catch {
    // A missing optional title service must not block an otherwise valid send.
  }
  const label = inlineLabel(title, 80) || '未命名会话';
  // [session-bridge-sender-patch 2026-11-12 -06:00] The fixed per-message
  // warning was reported as a reason to re-request already established authority.
  // Keep provenance neutral; native source still identifies the actual caller,
  // while the shared required policy owns reuse and non-escalation semantics.
  // Sender/artifact regressions verify unchanged identity and unmodified body.
  const heading = `来源会话：\`${label}\`（\`${inlineLabel(id, Infinity)}\`）（AI 转达）`;
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'agent-message', form: 'relay', senderSessionId: id },
    content: [{ type: 'text', text: `${heading}\n\n${text}` }],
  };
}
