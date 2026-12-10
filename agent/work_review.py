"""Work-to-Team links and the completion evidence captured for each API attempt."""
import json

from agent import longterm

ACTIVE = ('queued', 'running', 'verifying', 'stopping')


def init_db(db):
    db.execute('''CREATE TABLE IF NOT EXISTS work_api_attempts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, run_id TEXT NOT NULL UNIQUE,
        started REAL NOT NULL, goal_id INTEGER, goal_title TEXT NOT NULL DEFAULT '',
        contracts TEXT NOT NULL DEFAULT '[]', folder TEXT NOT NULL DEFAULT '', final TEXT)''')
    db.execute('CREATE INDEX IF NOT EXISTS work_attempt_task ON work_api_attempts(task_id, seq)')


def link(db, tid, rid, started, goal_id=None, title='', contracts=(), folder=''):
    db.execute('''INSERT INTO work_api_attempts (task_id,run_id,started,goal_id,goal_title,contracts,folder)
                  VALUES (?,?,?,?,?,?,?) ON CONFLICT(run_id) DO NOTHING''',
               (tid, rid, started, goal_id, title, json.dumps(contracts), str(folder)))


def legacy(task):
    """Only the task's saved pointer proves ownership of a pre-history Team run."""
    rid = task['apex_run']
    if not rid or not rid.startswith('work_'):
        return
    with longterm._conn() as db:
        if db.execute('SELECT 1 FROM work_api_attempts WHERE run_id=?', (rid,)).fetchone():
            return
    from agent import team
    run = team.get(rid) or {}
    with longterm._conn() as db:
        link(db, task['id'], rid, run.get('created') or task['updated'],
             run.get('goal_id'), run.get('goal_title') or '', run.get('contracts') or [], task['apex_folder'])


def _project(row, run):
    rid, started, goal_id, goal_title, contracts, folder, _ = row
    goal_title = run.get('goal_title', goal_title)
    contracts = run.get('contracts', json.loads(contracts))
    checks = []
    state = run.get('status') or 'unknown'
    verification = run.get('verification') or {}
    status = verification.get('status') or ('unverified' if goal_id is None else 'unknown')
    results = {r.get('contract_id'): r for r in verification.get('results', [])}
    for contract in contracts:
        result = results.get(contract['id'], {})
        outcome = result.get('status')
        if outcome not in ('passed', 'failed', 'pending', 'unknown'):
            if not result:
                outcome = 'pending' if state in ACTIVE and status != 'unknown' else 'unknown'
            elif contract['kind'] in ('manual', 'llm') and not result.get('passed'):
                outcome = 'pending'
            else:
                outcome = 'passed' if result.get('passed') else 'failed'
        checks.append({'contract_id': contract['id'], 'kind': contract['kind'], 'spec': contract['spec'],
                       'detail': contract.get('detail', ''), 'status': outcome, 'evidence': result.get('evidence', '')})
    return {'run_id': rid, 'started': started, 'engine': 'api', 'goal_id': goal_id, 'goal_title': goal_title, 'folder': folder,
            'status': state, 'verification_status': status, 'reason': verification.get('reason', ''), 'checks': checks}


def _changes(previous, current):
    def keyed(attempt):
        return {(attempt['goal_id'], c['contract_id'], c['kind'], c['spec'], c['detail']): c for c in attempt['checks']}
    old, new = keyed(previous), keyed(current)
    changes = []
    for key in dict.fromkeys([*old, *new]):
        before, after = old.get(key, {}).get('status'), new.get(key, {}).get('status')
        before_evidence = old.get(key, {}).get('evidence', '')
        after_evidence = new.get(key, {}).get('evidence', '')
        evidence_changed = key in old and key in new and before_evidence != after_evidence
        if before != after or evidence_changed:
            item = new.get(key) or old[key]
            changes.append({field: item[field] for field in ('contract_id', 'kind', 'spec', 'detail')}
                           | {'before': before, 'after': after, 'before_evidence': before_evidence,
                              'after_evidence': after_evidence, 'evidence_changed': evidence_changed})
    return changes


_COLUMNS = 'run_id,started,goal_id,goal_title,contracts,folder,final'


def snapshot(row, run):
    if row[-1] is not None:
        return json.loads(row[-1])
    item = _project(row, run)
    if item['status'] not in ACTIVE:
        with longterm._conn() as db:
            db.execute('UPDATE work_api_attempts SET final=? WHERE run_id=? AND final IS NULL',
                       (json.dumps(item), row[0]))
    return item


def finish(rid, run):
    """Freeze the evidence before another handoff or desktop restart."""
    with longterm._conn() as db:
        row = db.execute(f'SELECT {_COLUMNS} FROM work_api_attempts WHERE run_id=? AND final IS NULL', (rid,)).fetchone()
    if row:
        snapshot(row, run or {})


def previous_checked(tid):
    """Load just the last checked attempt; a renamed task keeps its history."""
    from agent import team
    with longterm._conn() as db:
        row = db.execute(f'SELECT {_COLUMNS} FROM work_api_attempts WHERE task_id=? AND goal_id IS NOT NULL '
                         'ORDER BY seq DESC LIMIT 1', (tid,)).fetchone()
    if row is None:
        return None
    return json.loads(row[-1]) if row[-1] is not None else snapshot(row, team.get(row[0]) or {})


def attempts(task):
    from agent import team
    legacy(task)
    with longterm._conn() as db:
        rows = db.execute(f'SELECT {_COLUMNS} FROM work_api_attempts WHERE task_id=? ORDER BY seq',
                          (task['id'],)).fetchall()
    history = []
    for row in rows:
        item = json.loads(row[-1]) if row[-1] is not None else snapshot(row, team.get(row[0]) or {})
        previous = history[-1] if history else None
        item['previous_run_id'] = previous['run_id'] if previous else None
        item['changes'] = _changes(previous, item) if previous else []
        history.append(item)
    return history[::-1]
