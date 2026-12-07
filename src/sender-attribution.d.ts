export function agentMessageWithSender(
  ctx: unknown,
  caller: unknown,
  text: string,
): {
  id: string;
  role: 'user';
  source: { kind: 'agent-message'; form: 'relay'; senderSessionId: string };
  content: { type: 'text'; text: string }[];
};
