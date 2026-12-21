/**
 * [session-bridge-sender-patch 2026-11-24 -06:00]
 * Symptom: session_bridge_create with cwd = a task copy of a project (a git
 * linked worktree outside the project root) produced an ungrouped session,
 * while workspaceId alone forced the session to work in the project root.
 * Evidence (DSH 0.2.2-rc.5 dsh-workspace entity.ts/index.ts): membership is
 * derived from the immutable Session header cwd; attachSession rejects and the
 * sessionIds projection filters any session whose canonical header cwd differs
 * from the workspace path. There is no native API to group a session whose
 * header cwd lies elsewhere, and storages must not be hand-edited.
 * Native evidence for the chosen route: dsh-working-directory keeps the header
 * as the original project and records the effective directory as the durable
 * working-directory/change event; fs/shell/search tools read that effective
 * directory, and the native worktree feature itself enters checkouts this way.
 * So: create the session at the owning workspace root (native membership), then
 * enter the requested directory through the official service before the first
 * prompt. Ownership is explicit (workspaceId) or derived only from facts on
 * disk: a subdirectory of a registered workspace, or a git linked worktree whose
 * main checkout is a registered workspace. Anything else keeps the previous
 * ungrouped behaviour. The sandbox workspace-write root follows the immutable
 * header, so a directory outside the root is registered as a writable root for
 * the harness file tools (Windows process confinement ignores extra roots).
 * Verified by tests/workspace-target.test.mjs and the generated artifact test;
 * unobserved Host/platform combinations remain candidates.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';

function inside(parent, child) {
  const path = relative(parent, child);
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

function fullyQualified(path) {
  if (process.platform !== 'win32') return isAbsolute(path);
  const root = win32.parse(path).root;
  return win32.isAbsolute(path) && root !== '\\' && root !== '/';
}

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Canonical existing directory, with the same canon as the native workspace registry. */
async function existingDirectory(path) {
  if (!fullyQualified(path)) throw new Error('session_bridge_create: cwd must be a fully qualified directory path: ' + JSON.stringify(path));
  let canonical;
  try {
    canonical = await realpath(path);
  } catch (error) {
    throw new Error('session_bridge_create: cwd does not exist: ' + JSON.stringify(path) + ' (' + message(error) + ')');
  }
  if (!(await stat(canonical)).isDirectory()) throw new Error('session_bridge_create: cwd is not a directory: ' + JSON.stringify(path));
  return canonical;
}

function workingDirectoryService(ctx) {
  let service;
  try { service = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined; } catch { service = undefined; }
  return typeof service?.set === 'function' && typeof service?.get === 'function' ? service : undefined;
}

/** Main checkout of the git linked worktree containing dir, or undefined. Reads only .git/commondir files. */
async function gitMainCheckout(dir) {
  let current = dir;
  for (let depth = 0; depth < 64; depth += 1) {
    const marker = join(current, '.git');
    let info;
    try { info = await stat(marker); } catch { info = undefined; }
    if (info?.isDirectory()) return undefined;
    if (info?.isFile()) {
      const match = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(await readFile(marker, 'utf8'));
      if (match === null) return undefined;
      const gitdir = resolve(current, match[1]);
      let common;
      // A linked worktree has commondir; a submodule gitdir does not.
      try { common = resolve(gitdir, (await readFile(join(gitdir, 'commondir'), 'utf8')).trim()); } catch { return undefined; }
      if (basename(common).toLowerCase() !== '.git') return undefined;
      try { return await realpath(dirname(common)); } catch { return undefined; }
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

// [dsh-session-bridge 2026-12-21 -06:00] The installed team.9 tool refused
// group A with a working directory registered under B. Grouping is a choice,
// not a path constraint: infer only when there is no selected group. Keep the
// native header for membership and set the directory before submission. Tested
// with the Windows host and isolated sessions; remote hosts not exercised.
async function workspaceOwner(ctx, dir) {
  const rows = ctx.workspaceRegistry.list();
  const exact = rows.find(row => row.path === dir);
  if (exact !== undefined) return { owner: exact, via: 'workspace-root' };
  let owner;
  for (const row of rows) {
    if (typeof row?.path === 'string' && inside(row.path, dir) && (owner === undefined || row.path.length > owner.path.length)) owner = row;
  }
  if (owner !== undefined) return { owner, via: 'subdirectory' };
  const main = await gitMainCheckout(dir);
  owner = main === undefined ? undefined : rows.find(row => row.path === main);
  return owner === undefined ? undefined : { owner, via: 'git-worktree' };
}

/**
 * Decide where a new bridge session lives. Returns undefined to keep the
 * previous resolution unchanged; otherwise { headerCwd, workspaceId?,
 * workingDirectory?, via? } where headerCwd is the workspace root to create in.
 */
export async function planBridgeTarget(ctx, { workspaceId, cwd, caller, inherited } = {}) {
  const id = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  const requested = typeof cwd === 'string' ? cwd.trim() : '';
  const service = workingDirectoryService(ctx);
  if (id !== '') {
    if (requested === '') return undefined;
    const workspace = ctx.workspaceRegistry.get(id);
    if (workspace === undefined) throw new Error('workspace not found: ' + id);
    const dir = await existingDirectory(requested);
    if (dir === workspace.path) return { headerCwd: workspace.path };
    if (service === undefined) {
      throw new Error('session_bridge_create: this DSH has no working-directory service, so a session cannot be grouped in workspace '
        + id + ' while working in ' + JSON.stringify(dir) + '; pass workspaceId alone (workspace root) or cwd alone (ungrouped). No session was created.');
    }
    return { headerCwd: workspace.path, workspaceId: String(workspace.id), workingDirectory: dir, via: 'workspace-id' };
  }
  if (service === undefined) return undefined;
  let source = requested;
  if (source === '' && caller !== undefined) {
    // caller is the calling Session: inherit its effective directory, not only its header.
    try { source = service.get(caller) ?? ''; } catch { source = ''; }
  }
  if (typeof source !== 'string' || source === '' || !fullyQualified(source)) return undefined;
  let dir;
  try { dir = await existingDirectory(source); } catch (error) {
    if (requested !== '') throw error;
    return undefined;
  }
  // Preserve the original group on transfer or implicit creation, not on cwd-only calls.
  if (!requested && inherited?.workspaceId && inherited.initialDirectory === dir) {
    const group = ctx.workspaceRegistry.get(inherited.workspaceId);
    if (group && group.path === caller?.header?.cwd) {
      return { headerCwd: group.path, workspaceId: String(group.id), workingDirectory: dir, via: 'workspace-id' };
    }
  }
  const matched = await workspaceOwner(ctx, dir);
  if (matched === undefined) return undefined;
  const { owner, via } = matched;
  if (via === 'workspace-root') return { headerCwd: owner.path };
  return { headerCwd: owner.path, workspaceId: String(owner.id), workingDirectory: dir, via };
}

function grantWritableRoot(ctx, session, dir) {
  let policy;
  try { policy = ctx.get('sandboxPolicy'); } catch { policy = undefined; }
  if (typeof policy?.registerWritableRoot !== 'function') return undefined;
  try {
    policy.registerWritableRoot(session, dir);
    return dir;
  } catch (error) {
    console.warn('[dsh-session-bridge] could not register writable root ' + JSON.stringify(dir) + ': ' + message(error));
    return undefined;
  }
}

/**
 * Enter the planned directory through the native working-directory owner and
 * read it back. Called after workspace accounting and BEFORE the first prompt.
 * A failure is reported, never retried: the session already exists.
 */
export async function enterBridgeWorkingDirectory(ctx, agent, plan) {
  const result = { workspaceTarget: plan.via };
  const service = workingDirectoryService(ctx);
  try {
    if (service === undefined) throw new Error('working-directory service unavailable');
    const entered = await service.set(agent, plan.workingDirectory);
    const readback = service.get(agent.session);
    if (readback !== entered) throw new Error('readback ' + JSON.stringify(readback) + ' differs from ' + JSON.stringify(entered));
    result.workingDirectory = entered;
  } catch (error) {
    result.workingDirectoryError = 'session was created in workspace root ' + JSON.stringify(plan.headerCwd) + ' but entering '
      + JSON.stringify(plan.workingDirectory) + ' failed: ' + message(error) + '. Do not create another session; inside it call working_directory with cd.';
    return result;
  }
  if (!inside(plan.headerCwd, result.workingDirectory)) {
    const root = grantWritableRoot(ctx, agent.session, result.workingDirectory);
    if (root !== undefined) result.writableRoot = root;
  }
  return result;
}

/**
 * Writable-root grants are runtime-only (native contract), so restore them when
 * resuming the exact original grant, or an inferred worktree of the same
 * workspace. Never infer an external grant from an unrelated later cd.
 */
export function installBridgeWorkspaceGrants(ctx, registry) {
  if (typeof ctx?.on !== 'function') return;
  ctx.on('agent/created', async ({ agent }) => {
    try {
      const service = workingDirectoryService(ctx);
      const session = agent?.session;
      const header = session?.header?.cwd;
      if (service === undefined || typeof header !== 'string') return;
      const record = await registry.get(agent.id);
      if (!record) return;
      const current = service.get(session);
      if (typeof current !== 'string' || inside(header, current)) return;
      if (record.initialDirectory === current && record.initialWritableRoot === current
          && record.cwd === header && record.workspaceId && ctx.workspaceRegistry.get(record.workspaceId)?.path === header
          && await existingDirectory(current) === current && service.get(session) === current) {
        grantWritableRoot(ctx, session, current);
        return;
      }
      const plan = await planBridgeTarget(ctx, { cwd: current });
      if (plan?.workingDirectory === undefined || plan.headerCwd !== await realpath(header)) return;
      grantWritableRoot(ctx, session, current);
    } catch (error) {
      console.warn('[dsh-session-bridge] writable-root restore skipped: ' + message(error));
    }
  });
}

/** Lossless JSON fields for the create result. */
export function bridgeTargetFields(created) {
  return {
    ...(typeof created.workingDirectory === 'string' ? { workingDirectory: created.workingDirectory } : {}),
    ...(typeof created.workspaceTarget === 'string' ? { workspaceTarget: created.workspaceTarget } : {}),
    ...(typeof created.writableRoot === 'string' ? { writableRoot: created.writableRoot } : {}),
    ...(typeof created.workingDirectoryError === 'string' ? { workingDirectoryError: created.workingDirectoryError } : {}),
  };
}

/** Human-readable create result lines. */
export function bridgeTargetLines(value) {
  const lines = [];
  if (typeof value.workspaceId === 'string') lines.push('workspace: ' + value.workspaceId);
  if (typeof value.workingDirectory === 'string') lines.push('working directory: ' + value.workingDirectory + (typeof value.workspaceTarget === 'string' ? ' (' + value.workspaceTarget + ')' : ''));
  if (typeof value.writableRoot === 'string') lines.push('writable root granted: ' + value.writableRoot);
  if (typeof value.workingDirectoryError === 'string') lines.push('WARNING: ' + value.workingDirectoryError);
  return lines;
}
