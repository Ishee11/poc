// A rejected command is NOT an acknowledgement. Unknown outcomes stay in the outbox.
import { snapshotFromServerResults } from './session-cache.js';
import { getLanguage } from './i18n.js';

const int = Number.isSafeInteger;
const id = value => typeof value === 'string' && value.trim() !== '';
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const fieldCopy = (from, keys) => Object.fromEntries(keys.filter(k => from && Object.hasOwn(from,k)).map(k => [k,from[k]]));

export function verifiedLedgerSnapshot(sessionId, res, previous, now = new Date().toISOString()) {
  const body = res?.body, s = body?.session;
  if (!res?.ok || res.status !== 200 || !id(sessionId) || s?.session_id !== sessionId || body.base ||
      !['active','finished'].includes(s.status) || !validTime(s.created_at) || !['RUB','USD'].includes(s.currency) ||
      typeof s.can_mutate !== 'boolean' || !int(s.chip_rate) || s.chip_rate <= 0 || !int(s.big_blind) || s.big_blind <= 0 ||
      ![s.total_buy_in,s.total_cash_out,s.total_chips].every(int) || s.total_buy_in < 0 || s.total_cash_out < 0 ||
      s.total_buy_in - s.total_cash_out !== s.total_chips || !Array.isArray(body.players) || !Array.isArray(body.operations) ||
      body.players.some(p => !id(p?.player_id) || !id(p.name) || ![p.buy_in,p.cash_out,p.profit_chips,p.profit_money].every(int) ||
         p.buy_in < 0 || p.cash_out < 0 || p.profit_chips !== p.cash_out - p.buy_in || p.profit_money !== Math.trunc(p.profit_chips/s.chip_rate)) ||
      body.players.reduce((n,p) => n + p.buy_in,0) !== s.total_buy_in ||
      body.players.reduce((n,p) => n + p.cash_out,0) !== s.total_cash_out ||
      body.operations.some(o => !id(o?.id) || !id(o.player_id) || !validTime(o.created_at) || !int(o.chips) ||
         !['buy_in','cash_out','reversal'].includes(o.type)) || body.operations.length > 50 ||
      new Set(body.players.map(p=>p.player_id)).size !== body.players.length ||
      new Set(body.operations.map(o=>o.id)).size !== body.operations.length) return null;
  const ok = value => ({ok:true,body:value});
  return snapshotFromServerResults({ sessionId, sessionResult:ok(s), playersResult:ok([...body.players].sort((a,b) => a.player_id < b.player_id ? -1 : a.player_id > b.player_id ? 1 : 0)), operationsResult:ok(body.operations),
    previousSnapshot:previous, cachedAt:now, localRevision:(previous?.local_revision || 0)+1 });
}

// Only the very first dispatch is eligible; an expired send lease or a retry can hide a previous unknown result.
// A later pending command might depend on a different intention: never remove or silently rebase it.
export function reviewableFinish({snapshot,commands}, server) {
  if (commands?.length !== 1 || snapshot?.session?.status !== 'finished' || snapshot.session.localFinishPending !== true ||
      snapshot.session.localStartPending || !int(snapshot.local_revision) || !server ||
      server.session.id !== snapshot.session_id || server.session.status !== 'active' || server.session.canMutate !== true) return null;
  const [cmd] = commands, e = cmd.last_error_details;
  if (cmd.kind !== 'finish_session' || cmd.status !== 'conflict' || cmd.session_id !== snapshot.session_id ||
      !id(cmd.request_id) || cmd.payload?.request_id !== cmd.request_id || cmd.payload.session_id !== cmd.session_id ||
      cmd.attempts !== 1 || cmd.dispatch_count !== 1 || !validTime(cmd.last_attempt_at) || cmd.last_error_kind !== 'domain' ||
      e?.status !== 409 || e.code !== 'session_not_balanced' || !int(e.details?.remaining_chips) || e.details.remaining_chips === 0) return null;
  return cmd;
}
const req = r => new Promise((resolve,reject) => {r.onsuccess=()=>resolve(r.result); r.onerror=()=>reject(r.error);});

// Re-read the same ledger on user confirmation and the queue inside a single scoped IndexedDB transaction.
// No session mutation is ever sent to the server by this function.
export async function resolveRejectedFinish({sessionId,client,review,server,loadLedger,isCurrent,confirmedRequestId}) {
  const cmd = reviewableFinish(review,server);
  if (!isCurrent() || !cmd || !id(confirmedRequestId) || cmd.request_id !== confirmedRequestId || !client.resolveReviewedConflict) return null;
  const fresh = verifiedLedgerSnapshot(sessionId, await loadLedger(), review.snapshot);
  // Refuse to apply even a legitimate change the user hasn't seen yet.
  if (!isCurrent() || !fresh || !same([server.session,server.players,server.operations],[fresh.session,fresh.players,fresh.operations])) return null;
  const auditKey = 'rejected_finish:' + cmd.request_id;
  const result = await client.resolveReviewedConflict(async tx => {
    const queue = tx.objectStore('outbox'), snapshots = tx.objectStore('session_snapshots'), audit = tx.objectStore('sync_state');
    const [current,all,priorAudit] = await Promise.all([req(snapshots.get(sessionId)),req(queue.getAll()),req(audit.get(auditKey))]);
    const commands = all.filter(x => x.session_id === sessionId);
    if (!isCurrent() || priorAudit || current?.local_revision !== review.snapshot.local_revision ||
        !same(commands,[cmd]) || !reviewableFinish({snapshot:current,commands},fresh)) return false;
    await Promise.all([req(audit.put({key:auditKey,decision:'user_archived_rejected_finish',session_id:sessionId,
      request_id:cmd.request_id,command:cmd,previous_snapshot:current,server_snapshot:fresh,reviewed_at:new Date().toISOString()})),
      req(queue.delete(cmd.request_id)),req(snapshots.put(fresh))]);
    return true;
  },sessionId);
  return result ? {sessionId,snapshot:fresh,requestId:cmd.request_id} : null;
}

// Don't export cookies, headers, raw HTTP text, other sessions, or account-level diagnostics.
export function conflictJournal(sessionId, review, server) {
  const fields = ['sequence','kind','status','request_id','created_at','attempts','dispatch_count','last_attempt_at','last_error_kind'];
  return {version:1,session_id:sessionId,exported_at:new Date().toISOString(),local_projection:review.snapshot?.session_id===sessionId ?
    fieldCopy(review.snapshot.session,['status','localFinishPending','totalBuyIn','totalCashOut','totalChips']) : null,
    server_at_read:server?.session_id === sessionId ? fieldCopy(server.session,['status','totalBuyIn','totalCashOut','totalChips']) : null,
    commands:review.commands.filter(c=>c.session_id===sessionId).map(c=>({...fieldCopy(c,fields),
      payload:fieldCopy(c.payload,['request_id','session_id','client_id','player_id','chips','target_operation_id','chip_rate','big_blind','currency','name']),
      error:{...fieldCopy(c.last_error_details,['status','code']),...fieldCopy(c.last_error_details?.details,['remaining_chips'])}}))};
}

export async function openConflictReview({sessionId,client,loadLedger,isCurrent,onResolved=()=>{}}) {
  if (!isCurrent()) return;
  const old = document.getElementById('poker-conflict-review'); if (old?.open) return;
  const say = (ru,en) => getLanguage()==='en' ? en : ru;
  const el = (tag,text,parent) => {const e=document.createElement(tag); if (text!==null) e.textContent=text; parent?.append(e); return e;};
  const dialog=el('dialog',null,document.body); dialog.id='poker-conflict-review'; dialog.className='modal';
  const title=el('h3',say('Разбор конфликта','Review conflict'),dialog); title.id='conflict-heading'; dialog.setAttribute('aria-labelledby',title.id);
  const close=el('button',say('Закрыть','Close'),dialog); close.type='button'; close.onclick=()=>dialog.close();
  const content=el('div',null,dialog), actions=el('div',null,dialog); actions.className='modal-actions';
  const alive=()=>dialog.open && dialog.isConnected && isCurrent();
  const guard = setInterval(()=>{if(!isCurrent() && dialog.open) dialog.close();},250);
  dialog.addEventListener('close',()=>{clearInterval(guard); dialog.remove();},{once:true});
  dialog.showModal(); close.focus();
  const note = (a,b) => el('p',say(a,b),content);
  const button = (label,fn) => {const b=el('button',label,actions); b.type='button'; b.onclick=fn; return b;};
  let review,server;
  const hint = note('Читаю очередь на этом устройстве…','Reading this device’s queue…');
  try { review=await client.readReverseTargetContext(sessionId); } catch { if(alive()) hint.textContent=say('Очередь недоступна. Ничего не изменено.','Could not read the queue. Nothing was changed.'); return; }
  if (!alive()) return;
  if (!review.commands.some(c=>c.status==='conflict')) {
    hint.textContent=say('В очереди этой игры сейчас нет отклонённых действий.','No rejected commands in this table’s queue.'); return;
  }
  const describe = s => `${s.status==='active'?say('идёт','active'):s.status==='finished'?say('завершена','finished'):'?'} · ${say('внесено','buy-in')}: ${s.totalBuyIn??'?'} · ${say('выведено','cash-out')}: ${s.totalCashOut??'?'} · ${say('на столе','on table')}: ${s.totalChips??'?'} ${say('фишек','chips')}`;
  hint.textContent=say('На устройстве (не подтверждено сервером): ','On this device (not confirmed by server): ')+(review.snapshot ? describe(review.snapshot.session):'—');
  for(const c of review.commands) {
    const kind = ({finish_session:say('Завершить игру','Finish table'),buy_in:say('Закуп','Buy-in'),cash_out:say('Вывод','Cash-out'),reverse_operation:say('Отмена операции','Reverse operation'),create_player:say('Новый игрок','New player'), start_session:say('Начать игру','Start table')})[c.kind] || c.kind;
    const status = c.status==='conflict'?say('отклонено / требует разбора','rejected / needs review'):c.status==='pending'?say('в очереди','queued'):c.status;
    const chips=c.last_error_details?.details?.remaining_chips;
    el('p',`#${c.sequence} ${kind}: ${status}${c.last_error_details?.code?' ('+c.last_error_details.code+')':''}${int(chips)?' · '+say('остаток при отказе: ','remaining at rejection: ')+chips:''}`,content);
  }
  const remote=note('Проверяю состояние на сервере…','Checking the server’s state…'); remote.setAttribute('role','status');
  button(say('Скачать журнал JSON','Download journal JSON'),()=>{
    if (!alive()) return;
    const blob=new Blob([JSON.stringify(conflictJournal(sessionId,review,server),null,2)],{type:'application/json'});
    const url=URL.createObjectURL(blob), a=el('a',null,dialog); a.download='poker-conflict-'+sessionId+'.json'; a.href=url; a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),30_000);
  });
  try {server=verifiedLedgerSnapshot(sessionId,await loadLedger(),review.snapshot);} catch {server=null;}
  if (!alive()) return;
  if (!server) {
    remote.textContent=say('Подтверждённое состояние сервера недоступно. Очередь сохранена. Открой разбор снова при устойчивой сети.','No verified server data. Your queue is intact. Reopen this review when connected.'); return;
  }
  remote.textContent=say('На сервере на момент проверки: ','On the server at the time of this check: ')+describe(server.session);
  if (server.players.length) {
    const details=el('details',null,content); el('summary',say('Игроки на сервере','Players on server'),details);
    for (const p of server.players) el('p',`${p.name}: ${say('закуп','buy-in')} ${p.buy_in}, ${say('вывод','cash-out')} ${p.cash_out}`,details);
  }
  const cmd=reviewableFinish(review,server);
  if (!client.resolveReviewedConflict || !cmd) {
    note('Автоматически решать этот конфликт нельзя. Сохрани журнал для сверки. Все действия остаются в очереди; повторно заводить их не нужно.','This conflict needs manual review. Save the journal for reconciliation. All commands remain queued; do not enter them again.'); return;
  }
  note('Сервер отклонил завершение, сама игра продолжается. Можно убрать только эту попытку с устройства. Закупы и выводы на сервере не изменятся.','The server rejected the finish and the table remains active. You may discard just this local finish attempt. Server buy-ins and cash-outs are unchanged.');
  let busy=false;
  const apply=button(say('Отменить мою попытку завершения','Discard my finish attempt'),async()=>{
    if (busy || !alive()) return;
    busy=true; apply.disabled=true;
    try {
      const result=await resolveRejectedFinish({sessionId,client,review,server,loadLedger,isCurrent:alive,confirmedRequestId:cmd.request_id});
      if (!alive()) return;
      if (!result) {note('Данные изменились или сервер недоступен. Команда не удалена. Закрой и открой разбор заново.','Data has changed or the server is unavailable. The command was not removed. Close and reopen the review.');return;}
      el('p',say('Попытка завершения перенесена в журнал. Игра открыта.','Finish attempt archived. Table is active.'),content);
      try {await onResolved(result);} catch {note('Локальные данные уже обновлены. Закрой и открой игру снова.','Local data is updated. Close and reopen the table.'); return;}
      if (dialog.open) dialog.close();
    } catch {if(alive()) note('Не удалось сохранить решение. Очередь оставлена без изменений.','Could not save your decision. The queue is unchanged.');}
  });
}
