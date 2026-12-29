// A game balance is about chips, not paid expenses or previously saved transfers.
// Amounts are integral minor units (kopecks/cents), computed without float drift.
const safe = Number.isSafeInteger;
const cmp = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const idOf = p => p?.player_id || p?.id;
const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);

// Live cash flow is rounded per player. Final settlement balances the whole table.
export function liveBalanceMinor({buy_in, cash_out}, chipRate) {
  if (![buy_in, cash_out, chipRate].every(safe) || buy_in < 0 || cash_out < 0 || chipRate <= 0) return null;
  const chips = cash_out - buy_in;
  const rate = BigInt(chipRate);
  const amount = (BigInt(Math.abs(chips)) * 100n + rate / 2n) / rate;
  return amount > maxSafe ? null : Math.sign(chips) * Number(amount);
}

export function gameSettlement({ session, players, queue, fresh = false }) {
  const empty = status => ({ status, balances: new Map(), transfers: [], rounded:false });
  if (!session) return empty('checking');
  if (session.status === 'active') return empty('active');
  if (session.status !== 'finished') return empty('checking');
  if (![session.chipRate,session.totalBuyIn,session.totalCashOut,session.totalChips].every(safe) ||
      session.chipRate <= 0 || session.totalBuyIn < 0 || session.totalCashOut < 0 ||
      session.totalChips !== 0 || session.totalBuyIn !== session.totalCashOut || !Array.isArray(players)) return empty('unbalanced');
  if (queue?.frozen || queue?.blockedCount > 0) return empty('checking');
  const divisor = BigInt(session.chipRate), ids = new Set(), rows = [];
  let input=0n, output=0n, floorSum=0n;
  for(const p of players) {
    const id=idOf(p);
    if (typeof id !== 'string' || !id || ids.has(id) || ![p.buy_in,p.cash_out,p.profit_chips].every(safe) ||
        p.buy_in < 0 || p.cash_out < 0 || p.profit_chips !== p.cash_out-p.buy_in) return empty('unbalanced');
    ids.add(id); input+=BigInt(p.buy_in); output+=BigInt(p.cash_out);
    const n=BigInt(p.profit_chips)*100n;
    let q=n/divisor,r=n%divisor;
    // Euclidean floor, including negative values. Allocate the remaining
    // cent(s) to largest remainders; player ID is the stable tie breaker.
    if(r<0n){q--;r+=divisor;}
    rows.push({id,q,r});floorSum+=q;
  }
  if(input!==BigInt(session.totalBuyIn)||output!==BigInt(session.totalCashOut)||floorSum>0n||-floorSum>BigInt(rows.length))return empty('unbalanced');
  rows.sort((a,b)=>cmp(b.r,a.r)||cmp(a.id,b.id));
  const rounded=rows.some(x=>x.r!==0n);
  for(let i=0;i<Number(-floorSum);i++)rows[i].q++;
  if(rows.some(x=>x.q>maxSafe||x.q < -maxSafe)||rows.reduce((n,x)=>n+x.q,0n)!==0n)return empty('unbalanced');
  const balances=new Map(rows.sort((a,b)=>cmp(a.id,b.id)).map(x=>[x.id,Number(x.q)]));
  const debtors=rows.filter(x=>x.q<0n).map(x=>({id:x.id,left:-x.q})).sort((a,b)=>cmp(b.left,a.left)||cmp(a.id,b.id));
  const creditors=rows.filter(x=>x.q>0n).map(x=>({id:x.id,left:x.q})).sort((a,b)=>cmp(b.left,a.left)||cmp(a.id,b.id));
  const transfers=[];
  let d=0,c=0;
  while(d<debtors.length&&c<creditors.length){const a=debtors[d],b=creditors[c],value=a.left<b.left?a.left:b.left;
    transfers.push({from:a.id,to:b.id,minorAmount:Number(value)});a.left-=value;b.left-=value;if(!a.left)d++;if(!b.left)c++;}
  if(d!==debtors.length||c!==creditors.length)return empty('unbalanced');
  // Advertise final amounts only for a coherent, fresh server snapshot and
  // known-empty queue of this exact table; another table must not block it.
  const final=fresh&&queue&&queue.pendingCount===0&&queue.blockedCount===0&&!session.localFinishPending&&!session.localStartPending;
  return {status:final?'final':'provisional',balances,transfers,rounded};
}

// Format an integral minor-unit integer exactly rather than dividing a large float.
export function formatMinorMoney(amount, currency, locale='ru-RU') {
  if(!safe(amount)) return '—';
  const n=BigInt(amount), abs=n<0n?-n:n;
  const whole=(abs/100n).toLocaleString(locale), frac=String(abs%100n).padStart(2,'0');
  const sep=new Intl.NumberFormat(locale).formatToParts(1.1).find(p=>p.type==='decimal')?.value || '.';
  return `${n<0n?'−':''}${whole}${frac==='00'?'':sep+frac} ${currency==='USD'?'$':'₽'}`;
}
