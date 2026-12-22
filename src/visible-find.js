// Ordinary, whole-profile branch only. Never list persisted or live sessions to discover candidates, and never enumerate the alias registry. Confirm the directory cut across asynchronous title/alias reads. Exact archive management remains on the original path.
export async function findVisible(env,args,ops,limit,signal,cut){
  const check=()=>{signal?.throwIfAborted();cut.confirm()};check();
  const lower=s=>typeof s==='string'?s.trim().toLowerCase():'';
  const q=lower(args.query),idFilter=lower(args.sessionId),cwdFilter=lower(args.cwd),titleFilter=lower(args.title);
  const items=[],projected=new Map();
  if(cut.rows.some(({header})=>!env.ctx.agents.get(header.id))){
    const result=await env.ctx.sessionController.list({},signal);check();
    for(const r of result.items){const v=r.projections?.values;const x=v?.title??v?.sessionTitle;const t=typeof x==='string'?x:x?.title;if(typeof t==='string' && t.trim())projected.set(r.sessionId,t.trim());}
  }
  let inspected=0;const start=Date.now();
  for(const {header:h} of cut.rows){
    check();const id=h.id;
    if(idFilter&&!lower(id).includes(idFilter)||cwdFilter&&!lower(h.cwd).includes(cwdFilter))continue;
    const alias=(await env.registry.get(id))?.title;check();const a=env.ctx.agents.get(id);
    let title=a?ops.title(ops.events(a.session)):undefined;
    if(!a)title=projected.get(id);
    title??=alias;
    if(!a&&title===undefined&&(q||titleFilter)&&inspected<30&&Date.now()-start<10000){inspected++;check();try{title=await ops.coldTitle(id)}catch(e){if(signal?.aborted)throw e}check();}
    if(titleFilter&&!lower([title,alias].join(' ')).includes(titleFilter)||q&&!lower([id,title,h.cwd,alias].join(' ')).includes(q))continue;
    const workspaceId=cut.groupFor(id,h.cwd,!!a);
    const row={sessionId:id,live:!!a,archived:false,createdAt:h.createdAt};
    for(const [key,value] of Object.entries({title,workspaceId,cwd:h.cwd,parentSession:h.parentSession,origin:h.origin,agentPreset:h.agentPreset,running:a?.status===undefined?undefined:a.status==='running'}))if(value!==undefined)row[key]=value;
    items.push(row);
  }
  check();items.sort((a,b)=>Number(b.live)-Number(a.live)||b.createdAt-a.createdAt||a.sessionId.localeCompare(b.sessionId));
  return {items:items.slice(0,limit),total:items.length,truncated:items.length>limit};
}
