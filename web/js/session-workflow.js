// Display-only, account/table-scoped preferences and exact local action
// pointers. Never infer a buy-in amount or an undo identity from totals.
const inMemory = new Map(), volatileKeys=new Set();
const keyFor = (scope, sessionId, kind) => scope && sessionId
  ? "poker-workflow-v1:" + JSON.stringify([scope,sessionId,kind]) : "";
const validAmount = value => Number.isSafeInteger(value) && value > 0;
function read(key) {
  if (!key) return null;
  if(volatileKeys.has(key)) return inMemory.get(key)??null;
  try {
    const raw=globalThis.localStorage.getItem(key);
    if(raw!==null) return JSON.parse(raw);
  } catch { /* preference may be memory-only */ }
  return inMemory.get(key) ?? null;
}
function write(key,value) {
  if (!key) return false;
  inMemory.set(key,value);
  try { globalThis.localStorage.setItem(key,JSON.stringify(value));volatileKeys.delete(key); } catch {volatileKeys.add(key);}
  return true;
}
export function readBuyInNominal(scope,sessionId) {
  const value=read(keyFor(scope,sessionId,"nominal"));
  return validAmount(value)?value:null;
}
export function saveBuyInNominal(scope,sessionId,amount) {
  return validAmount(amount) && write(keyFor(scope,sessionId,"nominal"),amount);
}
function validIntent(intent) {
  return intent && ["buy_in","cash_out"].includes(intent.kind) && typeof intent.playerId==="string" &&
    validAmount(intent.amount) && Array.isArray(intent.entries) && intent.entries.length>=1 &&
    intent.entries.length<=2 && intent.entries.every(e=>typeof e.requestId==="string"&&e.requestId&&
      (e.operationId===null||typeof e.operationId==="string"));
}
export function readLastSessionIntent(scope,sessionId) {
  const value=read(keyFor(scope,sessionId,"last"));
  return validIntent(value)?value:null;
}
export function saveLastSessionIntent(scope,sessionId,{kind,playerId,amount,requestIds,operationIds=[]}) {
  const entries=requestIds.map((requestId,i)=>({requestId,operationId:operationIds[i]||null}));
  const intent={kind,playerId,amount,entries,undone:false,recordedAt:Date.now()};
  return validIntent(intent) && new Set(requestIds).size===requestIds.length &&
    write(keyFor(scope,sessionId,"last"),intent);
}
// A receipt is only temporary feedback. Old workflows without a timestamp
// have no receipt window; their operations remain available in the journal.
export const LAST_INTENT_RECEIPT_MS = 12000;
export function lastIntentReceiptRemaining(intent,now=Date.now()) {
  if(!validIntent(intent)||intent.undone||!Number.isFinite(intent.recordedAt)||
    !Number.isFinite(now)||intent.recordedAt>now)return 0;
  return Math.max(0,intent.recordedAt+LAST_INTENT_RECEIPT_MS-now);
}
export function noteSessionIntentAck(scope,sessionId,requestId,operationId) {
  const intent=readLastSessionIntent(scope,sessionId);
  if(!intent||!operationId||!intent.entries.some(e=>e.requestId===requestId))return false;
  return write(keyFor(scope,sessionId,"last"),{
    ...intent,entries:intent.entries.map(e=>e.requestId===requestId?{...e,operationId}:e),
  });
}
export function resolveSessionIntentOperation(intent,operations) {
  if(!intent||intent.undone||intent.entries.length!==1)return null;
  const entry=intent.entries[0];
  const op=operations.find(o=>(o.request_id===entry.requestId || (entry.operationId&&o.id===entry.operationId))&&
    o.player_id===intent.playerId&&o.type===intent.kind&&Number(o.chips)===intent.amount);
  if(!op||operations.some(o=>o.type==="reversal"&&o.reference_id===op.id))return null;
  return op;
}
export function noteSessionIntentUndone(scope,sessionId,operation) {
  const intent=readLastSessionIntent(scope,sessionId);
  if(!intent||intent.entries.length!==1||!operation)return false;
  const entry=intent.entries[0];
  if(operation.request_id!==entry.requestId&&operation.id!==entry.operationId)return false;
  return write(keyFor(scope,sessionId,"last"),{...intent,undone:true});
}

// Fast repeated taps on the same player/amount after an accepted write are
// suppressed briefly, regardless of DOM rerenders. Explicit subsequent taps
// after visible feedback remain distinct intents. Never lock another player.
export const QUICK_BUY_FEEDBACK_MS = 400;
export const quickBuyKey = (scope,sessionId,playerId,amount) => JSON.stringify([scope,sessionId,playerId,amount]);
export function makeQuickIntentGuard({ now=()=>Date.now(), quietMs=QUICK_BUY_FEEDBACK_MS }={}) {
  const rows=new Map();
  return {
    status(key) {
      const current=rows.get(key);
      if(!current)return null;
      if(current.inFlight)return "saving";
      if(now()<current.until)return "saved";
      rows.delete(key);return null;
    },
    acquire(key) {
      const current=rows.get(key);
      if(current&&(current.inFlight||now()<current.until))return null;
      const token={inFlight:true,until:0};
      rows.set(key,token);
      return accepted=>{
        if(rows.get(key)!==token)return;
        if(!accepted){rows.delete(key);return;}
        token.inFlight=false;token.until=now()+quietMs;
      };
    },
  };
}

export const quickBuyGuard=makeQuickIntentGuard();

// A trusted pointer gesture is bound to the semantic control at pointerdown,
// not the element at the same coordinate after a viewport/sync layout shift.
// Multiple fingers or a cancelled gesture cannot authorize a game action.
export function makePointerIntentGate({now=()=>Date.now(),maxClickLagMs=1200}={}) {
  const active=new Map();let completed=null;
  return {
    down(id,identity){
      const token={id,identity,cancelled:active.size>0};
      if(active.size)for(const other of active.values())other.cancelled=true;
      active.set(id,token);completed=null;return token;
    },
    up(id,cancelled=false){
      const token=active.get(id);
      active.delete(id);
      if(token)completed={...token,cancelled:token.cancelled||cancelled,at:now()};
    },
    click(identity){
      const token=completed;completed=null;
      const relevant=identity!==null||token?.identity!=null;
      if(!relevant)return true;
      return Boolean(token&&!token.cancelled&&now()-token.at<=maxClickLagMs&&token.identity===identity&&identity!==null);
    },
    hasActive(){return active.size>0;},
    reset(){active.clear();completed=null;},
  };
}

// A fast second physical tap at the same spot is usually the first tap's
// repetition, even if a sync/last-record strip has moved another player into
// that spot. Do not infer this from player identity: distinct positions and
// keyboard actions remain independent. Store only accepted gesture starts.
export function makeSpatialQuickIntentGuard({now=()=>Date.now(),quietMs=QUICK_BUY_FEEDBACK_MS,radiusPx=8}={}) {
  let recent=[];
  const valid=gesture=>gesture?.scope&&gesture.sessionId&&gesture.pointerType&&
    Number.isFinite(gesture.x)&&Number.isFinite(gesture.y);
  function prune() { recent=recent.filter(entry=>now()-entry.at<quietMs); }
  return {
    note(gesture){
      if(!valid(gesture))return;
      prune();recent.push({...gesture,at:now()});
    },
    isRepeat(gesture){
      if(!valid(gesture))return false;
      prune();return recent.some(entry=>entry.scope===gesture.scope&&entry.sessionId===gesture.sessionId&&
        entry.pointerType===gesture.pointerType&&Math.hypot(entry.x-gesture.x,entry.y-gesture.y)<=radiusPx);
    },
  };
}
