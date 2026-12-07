// [session-bridge-sender-patch 2026-12-03 -06:00] sender.27 scanned every stored
// header twice and opened hidden titles even for an exact workspace filter. Use its
// accounting and live cwd fallback for candidates, then verify ancestry before titles.
// A scoped query is not a complete profile census; no global fallback on failure.
export async function findWorkspace(env, args, ops, limit, signal) {
  const ctx = env.ctx, registry = ctx.workspaceRegistry, store = ctx.sessionPersistence;
  const id = args.workspaceId.trim(), fail = () => { throw Error('Workspace session visibility unavailable or changed'); };
  const archive = registry.archivedSessionIds;
  if (!Array.isArray(archive) || archive.some(k => typeof k !== 'string' || !k)) fail();
  const hidden = new Set(archive), ws = registry.get(id);
  if (!ws) return {items: [], total: 0, truncated: false};
  const path = ws.path, members = [...ws.sessionIds], memberSet = new Set(members);
  const liveList = () => ops.live().filter(a => memberSet.has(a.id) || a.session.header.cwd === path);
  const live = liveList(), agents = new Map(live.map(a => [a.id, a]));
  const same = (a,b) => a.length === b.length && a.every((x,i) => x === b[i]);
  function guard() {
    signal?.throwIfAborted();
    if (ctx.sessionPersistence.identity !== store.identity || registry.archivedSessionIds !== archive) fail();
  }
  function membership() {
    guard(); const current = registry.get(id);
    if (!current || current.path !== path || !same(members,current.sessionIds) || !same(live,liveList())) fail();
  }
  const headers = new Map(), proofs = new Map(), snaps = new Map();
  const sameHead = (h,k) => h && k && h.id===k.id && h.cwd===k.cwd && h.createdAt===k.createdAt && h.parentSession===k.parentSession;
  async function checkRevision(k) {
    guard(); const s = snaps.get(k), next = await store.stat(k, {signal}); guard();
    if (!s || ctx.sessions.get(k)!==s.session || s.disk?.revision!==next?.revision || (s.disk && !sameHead(s.disk.header,next?.header))) fail();
  }
  async function allowed(key) {
    const chain = new Set(); let k = key, ok;
    while (k !== undefined) {
      guard(); if (typeof k!=='string' || !k || chain.has(k)) fail();
      if (hidden.has(k)) { ok=false; break; }
      if (proofs.has(k)) { ok=proofs.get(k); break; }
      chain.add(k); const session = ctx.sessions.get(k), disk = await store.stat(k,{signal}); guard();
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
    else {const val=ctx.get('sessionProjectionCache')?.cachedSnapshot(h,['title'])?.values?.title; title=typeof val==='string'?val:val?.title;}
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
    const row={sessionId:k,workspaceId:id,live:!!a,archived:false,createdAt:h.createdAt};
    for(const [name,value] of Object.entries({title,cwd:h.cwd,parentSession:h.parentSession,origin:h.origin,agentPreset:h.agentPreset,running:a?a.status==='running':undefined})) if(value!==undefined) row[name]=value;
    rows.push(row);
  }
  for(const k of snaps.keys()) await checkRevision(k); membership();
  rows.sort((a,b)=>Number(b.live)-Number(a.live)||b.createdAt-a.createdAt||(a.live?0:a.sessionId<b.sessionId?-1:a.sessionId>b.sessionId?1:0));
  return {items:rows.slice(0,limit),total:rows.length,truncated:rows.length>limit};
}
