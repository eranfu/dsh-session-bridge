// [session-bridge-sender-patch 2026-12-03 -06:00] In rc.5, liveOnly still
// called controller.list for offline titles and read a hidden live child's events.
// The live registry supplies the complete candidate set. Validate only its ancestor
// chains and apply the visibility decision before reading titles. No restore/fallback.
export async function findLive(env,args,ops,limit,signal){
  const ctx=env.ctx,w=ctx.workspaceRegistry,p=ctx.sessionPersistence,archive=w.archivedSessionIds;
  const unavailable=()=>{throw Error('Live session directory unavailable or changed')};
  if(!Array.isArray(archive)||archive.some(k=>typeof k!=='string'||!k)||typeof p.identity!=='symbol')unavailable();
  const hidden=new Set(archive),initial=ctx.agents.list(),proof=new Map(),attached=new Map(),disk=new Map();
  const guard=()=>{signal?.throwIfAborted();if(ctx.sessionPersistence.identity!==p.identity||w.archivedSessionIds!==archive)unavailable()};
  const lower=v=>typeof v==='string'?v.trim().toLowerCase():'';
  const idFilter=lower(args.sessionId),titleFilter=lower(args.title),cwdFilter=lower(args.cwd),query=lower(args.query);
  async function visible(k){const chain=new Set();let ok=true;while(k!==undefined){guard();if(typeof k!=='string'||!k||chain.has(k))unavailable();if(hidden.has(k)){ok=false;break}if(proof.has(k)){ok=proof.get(k);break}chain.add(k);
    const session=ctx.sessions.get(k);let h;if(session){h=session.header;attached.set(k,session)}else{const snap=await p.stat(k,{signal});guard();if(!snap||ctx.sessions.get(k))unavailable();h=snap.header;disk.set(k,{revision:snap.revision,parent:h.parentSession})}if(h.id!==k)unavailable();k=h.parentSession;
  }for(const id of chain)proof.set(id,ok);return ok}
  async function confirm(){for(const [k,snap] of disk){const next=await p.stat(k,{signal});guard();if(ctx.sessions.get(k)||!next||next.revision!==snap.revision||next.header.id!==k||next.header.parentSession!==snap.parent)unavailable()}guard();const live=ctx.agents.list();if(live.length!==initial.length||initial.some((a,i)=>live[i]!==a))unavailable();for(const [k,s] of attached)if(ctx.sessions.get(k)!==s)unavailable()}
  const eligible=[];for(const agent of initial){if(idFilter&&!agent.id.toLowerCase().includes(idFilter))continue;if(cwdFilter&&!lower(agent.session.header.cwd).includes(cwdFilter))continue;if(await visible(agent.id))eligible.push(agent)}
  // Resolve aliases before the last asynchronous boundary. Title reads and output
  // projection then run synchronously on the confirmed live identities.
  const aliases=new Map();for(const a of eligible){const alias=(await env.registry.get(a.id))?.title;if(alias!==undefined)aliases.set(a.id,alias)}await confirm();guard();
  const byId=ops.groups(), rows=[];for(const a of eligible){const h=a.session.header,alias=aliases.get(a.id),title=ops.title(ops.events(a.session))??alias,ws=byId.get(a.id)??ops.groupPath(h.cwd);
    if(titleFilter&&!lower((title??'')+' '+(alias??'')).includes(titleFilter))continue;if(query&&!lower([a.id,title,h.cwd,alias].map(v=>v??'').join(' ')).includes(query))continue;
    const row={sessionId:a.id,live:true,archived:false,running:a.status==='running',createdAt:h.createdAt};for(const [k,v] of Object.entries({title,workspaceId:ws,cwd:h.cwd,parentSession:h.parentSession,origin:h.origin,agentPreset:h.agentPreset}))if(v!==undefined)row[k]=v;rows.push(row);
  }rows.sort((a,b)=>b.createdAt-a.createdAt);return {items:rows.slice(0,limit),total:rows.length,truncated:rows.length>limit};
}
