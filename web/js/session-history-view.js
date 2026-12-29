// Historical reads are never merged into the durable/projection window. Paginated
// data must share a server revision and a contiguous offset. On mismatch, restart.
export function acceptHistoryPage(previous, body, {offset=0, recent=[]}={}) {
  if (!body || !Array.isArray(body.operations) || !Number.isSafeInteger(body.total) || body.total<0 ||
      typeof body.revision!=='string'||!body.revision || typeof body.has_more!=='boolean'||
      !Number.isSafeInteger(offset)||offset<0||body.operations.some(op=>typeof op?.id!=='string'||!op.id)||
      offset+body.operations.length>body.total||body.has_more!==(offset+body.operations.length<body.total)||
      (body.has_more&&!body.operations.length))return null;
  if(offset===0) {
    // The authoritative ledger and first history page must agree. Never mix
    // two ledgers, even if an operation was inserted/reversed before paging.
    if(recent.length>body.operations.length||recent.some((op,i)=>op.id!==body.operations[i].id))return null;
  } else if(!previous||previous.revision!==body.revision||previous.total!==body.total||previous.operations.length!==offset)return null;
  const operations=offset?[...previous.operations,...body.operations]:[...body.operations];
  if(new Set(operations.map(o=>o.id)).size!==operations.length)return null;
  return {operations,total:body.total,revision:body.revision,hasMore:body.has_more};
}
