// [session-bridge-sender-patch 2026-12-03 -06:00] sender.27 scanned every stored
// header twice and opened hidden titles even for an exact workspace filter. Use its
// accounting and live cwd fallback for candidates, then verify ancestry before titles.
// A scoped query is not a complete profile census; no global fallback on failure.
export async function findWorkspace(env, args, ops, limit, signal) {
  const ctx = env.ctx, registry = ctx.workspaceRegistry, store = ctx.sessionPersistence;
  const id = args.workspaceId?.trim(), fail = () => { throw Error('Workspace session visibility unavailable or changed'); };
  const archive = registry.archivedSessionIds;
  if (!Array.isArray(archive) || archive.some(k => typeof k !== 'string' || !k)) fail();
  // [dsh-session-bridge 2026-12-22 -06:00] Stock rc.5 lacks the optional
  // directory provider. With any archive, team.1 refused even a live ID.
  // Use native workspace membership and attached agents as bounded sources,
  // not persistence.list(). Unregistered cold ids require an exact lookup;
  // the mixed live/cold and archive-race fixtures verify this partial view.
  const hidden = new Set(archive);
  const groups = () => id ? [registry.get(id)].filter(Boolean) : registry.list();
  const snapshot = groups().map(w => ({ id: w.id, path: w.path, members: [...w.sessionIds] }));
  if (id && !snapshot.length) return {items: [], total: 0, truncated: false};
  const membershipById = new Map();
  for (const group of snapshot) for (const key of group.members) {
    if (!hidden.has(key)) membershipById.set(key, group.id);
  }
  const members = new Set(membershipById.keys());
  const exact = !id && typeof args.sessionId === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(args.sessionId) ? args.sessionId : undefined;
  if (exact && !hidden.has(exact)) members.add(exact);
  const liveList = () => ops.live().filter(a => !id || members.has(a.id) || a.session.header.cwd === snapshot[0].path);
  const live = liveList(), agents = new Map(live.map(a => [a.id, a]));
  const same = (a,b) => a.length === b.length && a.every((x,i) => x === b[i]);
  function guard() {
    signal?.throwIfAborted();
    if (ctx.sessionPersistence.identity !== store.identity || registry.archivedSessionIds !== archive
        || (!id && store.captureOrdinaryDirectory !== undefined)) fail();
  }
  function membership() {
    guard(); const current = groups();
    if (current.length !== snapshot.length || !same(live,liveList()) || snapshot.some((g,i) =>
      current[i].id !== g.id || current[i].path !== g.path || !same(g.members,current[i].sessionIds))) fail();
  }
  const headers = new Map(), proofs = new Map(), snaps = new Map();
  const sameHead = (h,k) => h && k && h.id===k.id && h.cwd===k.cwd && h.createdAt===k.createdAt && h.parentSession===k.parentSession;
  async function checkRevision(k) {
    guard(); const s = snaps.get(k);
    if (!id && s?.session) { if (ctx.sessions.get(k) !== s.session) fail(); return; }
    const next = await store.stat(k, {signal}); guard();
    if (!s || ctx.sessions.get(k)!==s.session || s.disk?.revision!==next?.revision || (s.disk && !sameHead(s.disk.header,next?.header))) fail();
  }
  async function allowed(key) {
    const chain = new Set(); let k = key, ok;
    while (k !== undefined) {
      guard(); if (typeof k!=='string' || !k || chain.has(k)) fail();
      if (hidden.has(k)) { ok=false; break; }
      if (proofs.has(k)) { ok=proofs.get(k); break; }
      chain.add(k); const session = ctx.sessions.get(k), disk = !id && session ? undefined : await store.stat(k,{signal}); guard();
      if (!session && !disk && k === exact && k === key && !membershipById.has(k) && !agents.has(k)) return false;
      if (ctx.sessions.get(k)!==session || (disk && session && !sameHead(disk.header,session.header))) fail();
      const h = session?.header ?? disk?.header; if (!h || h.id!==k) fail();
      snaps.set(k,{session,disk}); headers.set(k,h); k=h.parentSession;
    }
    for (const entry of chain) proofs.set(entry,ok??true); return ok??true;
  }
  const lower = v => typeof v==='string' ? v.trim().toLowerCase() : '';
  const [query,idFilter,cwdFilter,titleFilter]=[args.query,args.sessionId,args.cwd,args.title].map(lower);
  const rows=[]; let reads=0, started;
  for(const k of new Set([...agents.keys(),...(args.liveOnly===true?[]:members)])) {
    if (idFilter && !k.toLowerCase().includes(idFilter)) continue;
    if (!await allowed(k)) continue;
    const h=headers.get(k), a=agents.get(k); if(cwdFilter && !lower(h.cwd).includes(cwdFilter)) continue;
    guard(); const alias=(await env.registry.get(k))?.title; guard();
    let title;
    if(a) title=ops.title(ops.events(a.session));
    else {
      // [dsh-session-bridge 2026-12-23 +08:00] Phenomenon: on DSH 0.3.0-rc.4,
      // calling session_bridge_find with any cold unarchived session threw
      // "ctx.get(...)?.cachedSnapshot is not a function" in findWorkspace.
      // Evidence: rc.4 mounts sessionProjectionCache without cachedSnapshot
      // (checkpointRowsForHeader only) and serves zero-I/O identity-checked
      // snapshots via sessionProjections.getProjectionsFromCache, whereas rc.5
      // exposes sessionProjectionCache.cachedSnapshot. Choice: prefer
      // cache.cachedSnapshot when callable (rc.5), else fall back to
      // sessionProjections.getProjectionsFromCache (rc.4) with the same header
      // and ['title'] selection, preserving bounded disk reads, header/revision
      // checks, archive isolation, and fail-closed errors without full-profile
      // scans or starting cold sessions. Pure cross-platform JS (macOS/Windows
      // x64/arm64); verified on macOS arm64 rc.4 and synthetic rc.4/rc.5/missing-
      // service fixtures (Windows runtime not directly executed here).
      const cache = ctx.get('sessionProjectionCache'), projections = ctx.get('sessionProjections');
      const snap = typeof cache?.cachedSnapshot === 'function'
        ? cache.cachedSnapshot(h, ['title'])
        : typeof projections?.getProjectionsFromCache === 'function'
          ? projections.getProjectionsFromCache(h, ['title'])
          : undefined;
      const val = snap?.values?.title;
      title = typeof val === 'string' ? val : val?.title;
    }
    title??=alias;
    if((query||titleFilter)&&!a&&title===undefined&&reads<30&&Date.now()-(started??=Date.now())<10000){
      const lineage=[]; for(let j=k;j!==undefined;j=headers.get(j).parentSession) lineage.push(j);
      const handle=await store.open(k,'read'); try {
        guard(); if(!sameHead(h,handle.header)) fail(); for(const j of lineage) await checkRevision(j);
        guard(); const data=await handle.read(); guard(); title=ops.title(data.events); reads++;
      } finally {await handle.close();}
    }
    const titles=lower((title??'')+' '+(alias??'')); if(titleFilter&&!titles.includes(titleFilter)) continue;
    if(query&&!lower([k,title,h.cwd,alias].map(v=>v??'').join(' ')).includes(query)) continue;
    const workspaceId = id || membershipById.get(k) || snapshot.find(g => g.path === h.cwd)?.id;
    const row={sessionId:k,...(workspaceId ? {workspaceId} : {}),live:!!a,archived:false,createdAt:h.createdAt};
    for(const [name,value] of Object.entries({title,cwd:h.cwd,parentSession:h.parentSession,origin:h.origin,agentPreset:h.agentPreset,running:a?a.status==='running':undefined})) if(value!==undefined) row[name]=value;
    rows.push(row);
  }
  for(const k of snaps.keys()) await checkRevision(k); membership();
  rows.sort((a,b)=>Number(b.live)-Number(a.live)||b.createdAt-a.createdAt||(a.live?0:a.sessionId<b.sessionId?-1:a.sessionId>b.sessionId?1:0));
  return {items:rows.slice(0,limit),total:rows.length,truncated:rows.length>limit,...(!id && {partial:true})};
}
