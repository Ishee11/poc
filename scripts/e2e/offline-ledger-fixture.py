"""Synthetic API fixture for offline-ledger.mjs. Only listens on loopback.

Mode lost-ack closes the connection after committing exactly one POST,
so a successful retry must reuse the durable request ID.
"""
import http.server, pathlib, json, time, urllib.parse, mimetypes, threading, sys
root = pathlib.Path(__file__).resolve().parents[2] / 'web'
capability = True
timestamp_capability = True
receipt_time = '2026-12-29T00:00:00Z'
mode = 'fast'
post_delay = 0.0
deny_next = None
deny_path = None
silent_stream = False
remote_count = 0
actor = 'fixture-account'
lock = threading.Lock()
players = {'fixture-player': dict(player_id='fixture-player', player_name='Fixture', name='Fixture')}
sessions = {'fixture-session': dict(session_id='fixture-session', status='active', chip_rate=1, big_blind=100, currency='RUB', total_buy_in=1000, total_cash_out=0, total_chips=1000, created_at='2026-12-29T00:00:00Z', can_mutate=True)}
ops = {'fixture-session': [dict(id='fixture-operation', type='buy_in', player_id='fixture-player', chips=1000, created_at='2026-12-29T00:00:00Z')]}
# A second independently changed table, initially balanced and eligible to finish.
conflict_sid = 'table-with-concurrent-buyin'
sessions[conflict_sid] = dict(sessions['fixture-session'], session_id=conflict_sid, total_cash_out=1000, total_chips=0)
ops[conflict_sid] = [
    dict(ops['fixture-session'][0], id='old-cashout', type='cash_out'),
    dict(ops['fixture-session'][0], id='old-buyin'),
]
seen = {}
requests = {}
attempts = []
gets = {}

def rows(sid):
    out = {}
    reversed_ids = {op['reference_id'] for op in ops.get(sid, []) if op['type'] == 'reversal'}
    for op in reversed(ops.get(sid, [])):
        if op['type'] == 'reversal' or op['id'] in reversed_ids:
            continue
        p = out.setdefault(op['player_id'], dict(**players[op['player_id']], buy_in=0, cash_out=0, in_game=False))
        if op['type'] == 'buy_in':
            p['buy_in'] += op['chips']
            p['in_game'] = True
        if op['type'] == 'cash_out':
            p['cash_out'] += op['chips']
            p['in_game'] = False
        p['profit_chips'] = p['cash_out'] - p['buy_in']
        p['profit_money'] = p['profit_chips']
    return list(out.values())

def omit_timestamps(payload):
    if timestamp_capability:
        return payload
    if isinstance(payload, dict):
        return {k:omit_timestamps(v) for k,v in payload.items() if k not in ('occurred_at', 'started_occurred_at', 'finished_occurred_at')}
    if isinstance(payload, list):
        return [omit_timestamps(v) for v in payload]
    return payload

class Handler(http.server.BaseHTTPRequestHandler):

    def log_message(self, *a):
        pass

    def respond(self, status, payload, ctype='application/json'):
        if isinstance(payload, (dict, list)):
            payload = json.dumps(payload).encode()
        try:
            self.send_response(status)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        global mode, actor, capability, timestamp_capability, post_delay, deny_next, deny_path, silent_stream, remote_count
        u = urllib.parse.urlsplit(self.path)
        p = u.path
        q = urllib.parse.parse_qs(u.query)
        if p == '/__other-client-buyin':
            with lock:
                table = sessions[conflict_sid]
                table['total_buy_in'] += 100
                table['total_chips'] += 100
                ops[conflict_sid].insert(0, dict(ops['fixture-session'][-1], id='second-client-buyin', chips=100))
            self.respond(200, {'chips': 100})
            return
        if p == '/__ctl':
            if 'post_delay' in q:
                post_delay=float(q['post_delay'][0])
            if 'deny_next' in q:
                deny_next=int(q['deny_next'][0])
            if 'deny_path' in q:
                deny_path=q['deny_path'][0]
            if 'silent_stream' in q:
                silent_stream=q['silent_stream'][0]=='yes'
            self.respond(200, {'post_delay':post_delay, 'deny_next':deny_next, 'silent_stream':silent_stream})
            return
        if p == '/__remote-buyin':
            with lock:
                sid=q.get('session_id',['fixture-session'])[0]
                chips=int(q.get('chips',[100])[0])
                table=sessions[sid]
                table['total_buy_in']+=chips
                table['total_chips']+=chips
                remote_count+=1
                ops[sid].insert(0,dict(ops['fixture-session'][-1],id='other-client-'+str(remote_count),chips=chips))
            self.respond(200,{'chips':chips})
            return
        if p == '/__capability':
            capability = q['on'][0] == '1'
            self.respond(200, {'capability': capability})
            return
        if p == '/__timestamp':
            timestamp_capability = q['on'][0] == '1'
            self.respond(200, {'timestamp_capability': timestamp_capability})
            return
        if p == '/__mode':
            mode = q['m'][0]
            self.respond(200, {'mode': mode})
            return
        if p == '/__actor':
            actor = q['id'][0]
            self.respond(200, {'actor': actor})
            return
        if p == '/__stats':
            self.respond(200, {'seen': len(seen), 'requests': requests, 'attempts': attempts, 'gets': gets, 'sessions': sessions, 'players': players, 'ops': ops})
            return
        if p == '/sw.js' or p == '/manifest.webmanifest':
            f = root / p[1:]
        elif p.startswith('/static/'):
            f = root / p[len('/static/'):]
        elif p == '/' or p.startswith('/session/') or p in ('/profile', '/blinds', '/players/stats'):
            f = root / 'index.html'
        else:
            f = None
        if f is not None:
            if f.resolve().is_relative_to(root.resolve()) and f.is_file():
                self.respond(200, f.read_bytes(), mimetypes.guess_type(f)[0] or 'application/octet-stream')
            else:
                self.respond(404, b'')
            return
        gets[p] = gets.get(p, 0) + 1
        m = mode
        if actor in ('fixture-B', 'guest') and p.startswith('/sessions'):
            if p == '/sessions' and 'session_id' not in q:
                self.respond(200, [])
                return
            if p != '/sessions/events':
                self.respond(403 if actor == 'fixture-B' else 401, {'error': 'viewer cannot access the fixture table'})
                return
        if (
            (m == 'slow-session' and p in ('/sessions', '/sessions/ledger'))
            or (m == 'slow-players' and p in ('/sessions/players', '/sessions/ledger'))
            or (m == 'all-slow' and p != '/sessions/events')
        ):
            time.sleep(12)
        if m == 'offline':
            self.respond(503, {'error': 'fixture offline'})
            return
        if self.headers.get('X-Poker-Account') not in (None, actor) and (not p.startswith('/auth/')):
            self.respond(401, {'error': 'account mismatch'})
            return
        sid = q.get('session_id', [''])[0]
        if p == '/auth/config':
            value = dict(enabled=True, telegram_enabled=False)
            if capability:
                value['offline_first_version'] = 1
                if timestamp_capability:
                    value['offline_timestamp_version'] = 1
        elif p == '/auth/me':
            if actor == 'guest':
                self.respond(401, {'error': 'guest is not signed in'})
                return
            value = {'user': {'id': actor, 'role': 'admin', 'email': 'fixture@example.test'}}
        elif p == '/account':
            value = {'player': players['fixture-player'], 'onboarding_required':False}
        elif p == '/players/unlinked':
            value = {'players': list(players.values())}
        elif p == '/account/players/available':
            value = {'players':list(players.values())}
        elif p == '/admin/accounts':
            value = {'accounts':[], 'total':0}
        elif p in ('/stats/players', '/players/stats'):
            value = [dict(player, sessions_count=9, profit_money=1234) for player in players.values()]
        elif p == '/players':
            value = list(players.values())
        elif p == '/stats/sessions':
            value = list(sessions.values()) if actor=='fixture-account' else []
        elif p == '/sessions':
            if sid and sid not in sessions:
                self.respond(404, {'error': 'not found'})
                return
            value = sessions[sid] if sid else list(sessions.values())
        elif p == '/sessions/ledger':
            if sid not in sessions:
                self.respond(404, {'error':'session not found'})
                return
            with lock:
                self.respond(200, omit_timestamps(dict(session=sessions[sid], players=rows(sid), operations=ops[sid][:50])))
            return
        elif p == '/sessions/players':
            value = rows(sid)
        elif p == '/sessions/operations':
            value = ops.get(sid, [])[:50]
        elif p == '/sessions/history':
            import hashlib
            if sid not in sessions:
                self.respond(404,{'error':'session_not_found'})
                return
            with lock:
                operations=ops[sid]
                offset=int(q.get('offset',['0'])[0])
                limit=int(q.get('limit',['50'])[0])
                revision=hashlib.sha256(json.dumps(operations).encode()).hexdigest()
                if offset and q.get('revision',[''])[0] != revision:
                    self.respond(409,{'error':'history_changed'})
                    return
                page=operations[offset:offset+limit]
                value=dict(operations=page,total=len(operations),has_more=offset+len(page)<len(operations),revision=revision)
        elif p in ('/expenses', '/sessions/settlement-transfers', '/settlement-transfers'):
            value = []
        elif p == '/sessions/events':
            if silent_stream:
                # A physically open TCP connection with all subsequent SSE
                # messages blackholed. It must not be trusted as fresh forever.
                try:
                    self.send_response(200)
                    self.send_header('Content-Type','text/event-stream')
                    self.send_header('Cache-Control','no-store')
                    self.end_headers()
                    self.wfile.write(b'retry: 3000\nevent: table\ndata: {"kind":"ready"}\n\n')
                    self.wfile.flush()
                    time.sleep(120)
                except (BrokenPipeError,ConnectionResetError):
                    pass
                return
            self.respond(200, b': fixture\n\n', 'text/event-stream')
            return
        else:
            value = []
        if m in ('partial-body','malformed-json','invalid-shape','stall-body') and p in ('/stats/sessions','/stats/players'):
            if m=='partial-body' or m=='stall-body':
                try:
                    self.send_response(200)
                    self.send_header('Content-Type','application/json')
                    self.send_header('Content-Length','500')
                    self.end_headers()
                    self.wfile.write(b'[')
                    self.wfile.flush()
                    if m=='stall-body':
                        time.sleep(10) # client GET deadline is 5s after request, not after headers
                    self.close_connection=True
                except (BrokenPipeError,ConnectionResetError):
                    pass
                return
            if m=='invalid-shape':
                self.respond(200,{'bad':'a success status with the wrong schema'})
            else:
                self.respond(200,b'{"incomplete":')
            return
        self.respond(200, omit_timestamps(value))

    def do_POST(self):
        global deny_next
        p = urllib.parse.urlsplit(self.path).path
        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        rid = data.get('request_id')
        attempts.append(dict(t=round(time.monotonic() * 1000), path=p, actor=actor, expected=self.headers.get('X-Poker-Account'), rid=rid, mode=mode, occurred_at=data.get('occurred_at')))
        if deny_next and (deny_path is None or deny_path==p):
            with lock:
                status=deny_next
                deny_next=None
            if status:
                self.respond(status, {'error':'temporary_auth_denial' if status==401 else 'permission_denied'})
                return
        if post_delay:
            time.sleep(post_delay)
        if not capability or not p.startswith('/offline/v1/'):
            self.respond(404, {'error': 'no such versioned write endpoint'})
            return
        p = p.removeprefix('/offline/v1')
        if mode == 'legacy-buyin' and p == '/sessions/start-with-buy-in':
            self.respond(404, {'error':'no such versioned write endpoint'})
            return
        if self.headers.get('X-Poker-Account') != actor:
            self.respond(401, {'error': 'account mismatch'})
            return
        if mode in ('offline', 'all-slow', 'writes-fail'):
            self.respond(503, {'error': 'fixture offline'})
            return
        occurred_at = data.get('occurred_at') if timestamp_capability else None
        with lock:
            requests[rid] = requests.get(rid, 0) + 1
            if rid in seen:
                status, value = seen[rid]
            else:
                status = 200
                sid = data.get('session_id')
                if p in ('/sessions/start', '/sessions/start-with-buy-in'):
                    sid = data['client_id']
                    sessions[sid] = dict(session_id=sid, status='active', chip_rate=data['chip_rate'], big_blind=data['big_blind'], currency=data['currency'], total_buy_in=0, total_cash_out=0, total_chips=0, created_at='2026-12-29T00:00:00Z', can_mutate=True)
                    if p == '/sessions/start-with-buy-in':
                        sessions[sid]['default_buy_in_chips'] = data['default_buy_in_chips']
                    ops[sid] = []
                    value = {'session_id': sid}
                    if p == '/sessions/start-with-buy-in':
                        value['default_buy_in_chips'] = data['default_buy_in_chips']
                    if occurred_at:
                        sessions[sid]['started_occurred_at'] = occurred_at
                elif p == '/players':
                    pid = data['client_id']
                    players[pid] = dict(player_id=pid, player_name=data['name'], name=data['name'])
                    value = {'player_id': pid}
                elif p in ('/operations/buy-in', '/operations/cash-out'):
                    kind = p.split('/')[-1].replace('-', '_')
                    pid = data['player_id']
                    ch = data['chips']
                    value = dict(operation_id='op-' + rid, request_id=rid, session_id=sid, player_id=pid, type=kind, chips=ch, created_at='2026-12-29T00:00:00Z')
                    ops[sid].insert(0, dict(id=value['operation_id'], type=kind, player_id=pid, chips=ch, created_at=value['created_at']))
                    if occurred_at:
                        value['occurred_at'] = occurred_at
                        ops[sid][0]['occurred_at'] = occurred_at
                    sessions[sid]['total_buy_in' if kind == 'buy_in' else 'total_cash_out'] += ch
                    sessions[sid]['total_chips'] = sessions[sid]['total_buy_in'] - sessions[sid]['total_cash_out']
                elif p == '/operations/reverse':
                    query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                    sid = query['session_id'][0]
                    target = next(o for o in ops[sid] if o['id'] == data['target_operation_id'])
                    pid, chips = target['player_id'], target['chips']
                    reversal_id = 'op-' + rid
                    created = '2026-12-29T00:00:00Z'
                    value = dict(
                        operation_id=reversal_id, session_id=sid, request_id=rid, player_id=pid,
                        chips=chips, type='reversal', target_operation_id=target['id'], created_at=created,
                        reversed_operation=dict(operation_id=target['id'], session_id=sid, player_id=pid,
                                                type=target['type'], chips=chips),
                    )
                    ops[sid].insert(0, dict(id=reversal_id, type='reversal', player_id=pid, chips=chips,
                                            reference_id=target['id'], created_at=created))
                    if occurred_at:
                        value['occurred_at'] = occurred_at
                        ops[sid][0]['occurred_at'] = occurred_at
                    balance = sessions[sid]
                    field = 'total_buy_in' if target['type'] == 'buy_in' else 'total_cash_out'
                    balance[field] -= chips
                    balance['total_chips'] = balance['total_buy_in'] - balance['total_cash_out']
                elif p == '/sessions/finish':
                    if sessions[sid]['total_chips']:
                        self.respond(409, {'error': 'session_not_balanced', 'details': {'remaining_chips': sessions[sid]['total_chips']}})
                        return
                    sessions[sid]['status'] = 'finished'
                    sessions[sid]['finished_at'] = receipt_time
                    value = b''
                    if occurred_at:
                        sessions[sid]['finished_occurred_at'] = occurred_at
                else:
                    status = 405
                    value = {'error': 'unsupported'}
                seen[rid] = (status, value)
        if mode == 'lost-ack' and p.startswith('/operations/') and (requests[rid] == 1):
            self.close_connection = True
            return
        self.respond(status, omit_timestamps(value))
s = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
(pathlib.Path(sys.argv[1]) / 'mock-port').write_text(str(s.server_address[1]))
s.serve_forever()
