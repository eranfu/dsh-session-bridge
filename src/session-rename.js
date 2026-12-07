/**
 * [session-bridge-sender-patch 2026-11-18 +08:00]
 * Actual symptom: session_bridge_create({ title }) only wrote a bridge-side
 * alias into session-bridge-registry.json. The real UI title fell back to the
 * Host's auto title (first ~15 chars of the first user message), so every
 * classified session showed an opaque short name that nobody could read.
 * Evidence: the pinned upstream 0.7.0 src/tools.ts create description literally
 * says "titles are only a bridge-side label (the real session title is
 * generated automatically)" and its title parameter says "does not rename the
 * real session"; the DSH Host (dsh-api-session-controller/src/index.ts,
 * SessionController extends TypertRemoteService registered as
 * 'sessionController', @Remote('rename') invoke.kind=direct) exposes the
 * official service sessionController.rename({ sessionId, title }) ->
 * { title, seq }, which appends the last-wins authoritative session/title
 * event (src/commands.ts rename -> ctx.get('sessionTitle').rename(...)).
 * Why: a bridge registry alias cannot change the real title; only the Host
 * service appends the durable session/title event the UI reads. Calling the
 * service directly (the same ctx.get('sessionController') pattern already
 * used by session-lifecycle.js) needs no UI, no ASAR edit, no platform branch.
 * Approach: ONE shared helper, wired identically into src/tools.ts and the
 * shipped lib/index.js, is called by both the new session_bridge_rename tool
 * and session_bridge_create (only for a non-empty title). Failures are thrown
 * with a clear message and are NEVER swallowed into an alias-only write; a
 * result without a confirmed { title, seq } is rejected rather than assumed.
 * Verified: tests/rename.test.mjs drives the generated source and bundle
 * handlers with an in-memory sessionController stub. Pure JS logic applies to
 * Windows/macOS x64/arm64; untested Host/platform combinations stay candidates.
 */

/** Fail loudly when the official rename capability or its confirmation is absent. */
export async function renameBridgeSessionTitle(ctx, sessionId, title) {
  const trimmed = typeof title === 'string' ? title.trim() : '';
  if (!trimmed) throw new Error('session bridge rename requires a non-empty title');
  if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new Error('session bridge rename requires a sessionId');
  const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined;
  if (controller === undefined || controller === null || typeof controller.rename !== 'function') {
    throw new Error('session bridge rename requires the Host sessionController.rename service (inject "sessionController"); refusing to only record a bridge-side alias');
  }
  let result;
  try {
    result = await controller.rename({ sessionId, title: trimmed });
  } catch (error) {
    throw new Error('session bridge rename failed for ' + JSON.stringify(sessionId) + ': ' + (error instanceof Error ? error.message : String(error)));
  }
  if (result === null || typeof result !== 'object' || typeof result.title !== 'string' || typeof result.seq !== 'number') {
    throw new Error('session bridge rename for ' + JSON.stringify(sessionId) + ' returned no confirmed { title, seq }; the authoritative title was not verified, do not retry automatically');
  }
  return { sessionId, title: result.title, seq: result.seq };
}
