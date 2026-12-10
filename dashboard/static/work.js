// Work page (dashboard/work.py, agent/work.py): projects and tasks across
// job, studies, business and software; Today, Board and Projects views; and
// handing a task to Apex, whose result comes back for your review; and the
// Always on agent (agent/work_agent.py), which can work on your Claude or
// ChatGPT plan instead of API credits. A software project can be linked to an
// Apex Code project (owner only): its +apex tasks are then coded overnight, and a
// task Apex coded opens its session in Apex Code instead of a folder.
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const token = () => { try { return localStorage.getItem('apex_token') || ''; } catch (_) { return ''; } };
  async function api(path, options = {}) {
    const r = await fetch(path, {...options, headers: {'Content-Type': 'application/json', ...(token() ? {Authorization: 'Bearer ' + token()} : {})}});
    if (r.status === 401) { $('login').showModal(); throw new Error('Enter your Apex token.'); }
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      const message = body.detail || 'Request failed (' + r.status + ')';
      const error = new Error(r.status === 409 ? message + ' Reopen the task and review the latest attempt before trying again.' : message);
      error.status = r.status;
      throw error;
    }
    return body;
  }
  const say = (text, kind = '') => { $('message').textContent = text; $('message').className = 'message ' + kind; };

  let data = {areas: [], projects: [], tasks: [], today: {}};
  let view = 'today', area = '', open = null;
  try { view = localStorage.getItem('apex.work.view') || 'today'; area = localStorage.getItem('apex.work.area') || ''; } catch (_) {}
  const projectOf = t => data.projects.find(p => p.id === t.project_id);
  const visible = list => (list || []).filter(t => !area || t.area === area);
  const COLUMNS = [['todo', 'To do'], ['doing', 'Doing'], ['waiting', 'Waiting'], ['review', 'Review'], ['done', 'Done']];
  const APEX_ACTIVE = ['queued', 'running', 'verifying', 'stopping'];

  function todayISO() { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); }
  function dueLabel(due) {
    if (!due) return null;
    const days = Math.round((new Date(due + 'T00:00') - new Date(todayISO() + 'T00:00')) / 86400000);
    if (days < 0) return {text: days === -1 ? 'yesterday' : `${-days} days late`, cls: 'late'};
    if (days === 0) return {text: 'today', cls: 'soon'};
    if (days === 1) return {text: 'tomorrow', cls: 'soon'};
    if (days < 7) return {text: new Date(due + 'T00:00').toLocaleDateString(undefined, {weekday: 'short'}), cls: ''};
    return {text: new Date(due + 'T00:00').toLocaleDateString(undefined, {day: 'numeric', month: 'short'}), cls: ''};
  }

  function taskRow(t) {
    const row = el('div', 'task' + (t.status === 'done' ? ' is-done' : ''));
    row.style.setProperty('--c', `var(--${t.area})`);
    row.draggable = true; row.dataset.id = t.id;
    row.addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', String(t.id)));
    const done = el('button', 'done'); done.title = t.status === 'done' ? 'Mark not done' : 'Mark done';
    done.setAttribute('aria-label', done.title);
    done.onclick = () => setStatus(t, t.status === 'done' ? 'todo' : 'done');
    const main = el('button', 't-main'); main.type = 'button'; main.onclick = () => openDetail(t);
    main.append(el('span', 't-title', t.title));
    const meta = el('span', 't-meta');
    const due = dueLabel(t.due); if (due && t.status !== 'done') meta.append(el('span', due.cls, due.text));
    const p = projectOf(t); if (p) meta.append(el('span', '', p.name));
    if (APEX_ACTIVE.includes(t.apex_state)) meta.append(el('span', 'apex', 'Apex is working…'));
    if (t.status === 'review') meta.append(el('span', 'rev', 'Ready for review'));
    if (t.status === 'waiting' && t.waiting_on) meta.append(el('span', '', 'waiting on ' + t.waiting_on));
    if (t.apex_ok && !t.apex_state && t.status !== 'done' && t.status !== 'review') meta.append(el('span', 'apex', '+apex'));
    main.append(meta);
    const prio = el('span', `prio p${t.priority}`); prio.title = ['', 'High', 'Normal', 'Low'][t.priority] + ' priority';
    row.append(done, prio, main);
    if (t.status !== 'done' && t.status !== 'review' && !APEX_ACTIVE.includes(t.apex_state)) {
      const give = el('button', 'give', '▶ Apex'); give.title = 'Give this task to Apex';
      give.onclick = () => openDetail(t, true);
      row.append(give);
    }
    return row;
  }

  function section(title, list, cls = '', emptyText = null) {
    const s = el('div', 'section ' + cls); const h = el('h2', '', title); h.append(el('em', '', String(list.length))); s.append(h);
    if (!list.length) { if (emptyText) s.append(el('p', 'empty', emptyText)); else return null; }
    for (const t of list) s.append(taskRow(t));
    return s;
  }

  function renderToday() {
    const v = data.today, root = $('view-today'); root.replaceChildren();
    const parts = [
      section('Overdue', visible(v.overdue), 'overdue'),
      section('Today', visible(v.today), '', 'Nothing due today.'),
      section('Your review', visible(v.review), 'review'),
      section('Apex is working', visible(v.apex_working), 'apex'),
      section('In progress', visible(v.doing)),
      section('Next 7 days', visible(v.week)),
      section('Waiting on others', visible(v.waiting)),
    ].filter(Boolean);
    const undated = visible(data.tasks.filter(t => !t.due && t.status === 'todo'));
    if (undated.length) parts.push(section('No date', undated));
    if (!data.tasks.length) parts.push(el('p', 'empty', 'No tasks yet. Add one above, or say "add a task" to Apex in chat or by voice.'));
    root.append(...parts);
  }

  function renderBoard() {
    const root = $('view-board'); root.replaceChildren();
    for (const [status, label] of COLUMNS) {
      const col = el('div', 'col'); col.dataset.status = status;
      const list = visible(data.tasks.filter(t => t.status === status));
      col.append(el('h3', '', `${label} · ${list.length}`));
      for (const t of list) col.append(taskRow(t));
      col.addEventListener('dragover', e => { e.preventDefault(); col.classList.add('over'); });
      col.addEventListener('dragleave', () => col.classList.remove('over'));
      col.addEventListener('drop', e => {
        e.preventDefault(); col.classList.remove('over');
        const t = data.tasks.find(x => x.id === Number(e.dataTransfer.getData('text/plain')));
        if (t && t.status !== status) setStatus(t, status);
      });
      root.append(col);
    }
  }

  function renderProjects() {
    const list = $('project-list'); list.replaceChildren();
    const projects = data.projects.filter(p => !area || p.area === area);
    if (!projects.length) list.append(el('p', 'empty', 'No projects yet. Projects group tasks; use @name in quick add to file a task under one.'));
    for (const p of projects) {
      const row = el('div', 'project'); row.style.setProperty('--c', `var(--${p.area})`);
      const open = data.tasks.filter(t => t.project_id === p.id && t.status !== 'done');
      const late = open.filter(t => t.due && t.due < todayISO()).length;
      row.append(el('b', '', p.name), el('span', 'muted', [p.client, `${open.length} open`, late ? `${late} late` : ''].filter(Boolean).join(' · ')));
      const go = el('button', '', 'Board'); go.onclick = () => { area = p.area; show('board'); };
      if (p.area === 'software' && codeProjects) row.append(codeSelect(p));
      const archive = el('button', '', 'Archive');
      archive.onclick = async () => { try { await api(`/api/work/projects/${p.id}`, {method: 'PATCH', body: JSON.stringify({status: 'archived'})}); load(); } catch (e) { say(e.message, 'error'); } };
      row.append(go, archive); list.append(row);
    }
  }

  // The Apex Code project a software project's code lives in (owner only: /api/code
  // answers the master token alone). Linked, its +apex tasks are coded overnight.
  let codeProjects = null, codeAsked = false;
  async function loadCodeProjects() {
    if (codeAsked) return;
    codeAsked = true;
    try { codeProjects = (await api('/api/code')).projects.map(p => ({id: p.id, name: p.name})); }
    catch (_) { codeProjects = null; return; }                // not the owner, or Apex Code isn't set up: no select
    if (view === 'projects') renderProjects();
  }
  function codeSelect(p) {
    const label = el('label', 'code-link'), sel = el('select');
    label.title = 'Its +apex tasks are coded overnight in this Apex Code project, and wait for you to Keep them.';
    sel.setAttribute('aria-label', `Apex Code project for ${p.name}`);
    sel.replaceChildren(...[['', 'No code project'], ...codeProjects.map(c => [c.id, c.name])].map(([v, t]) => { const o = el('option', '', t); o.value = v; return o; }));
    sel.value = p.code_project_id == null ? '' : String(p.code_project_id);
    sel.onchange = async () => {
      const code_project_id = sel.value ? Number(sel.value) : null;
      try {
        await api(`/api/work/projects/${p.id}`, {method: 'PATCH', body: JSON.stringify({code_project_id})});
        say(code_project_id ? `${p.name}'s +apex tasks will be coded overnight in Apex Code.` : `${p.name} is no longer linked to Apex Code.`, 'good'); await load();
      } catch (e) { say(e.message, 'error'); sel.value = p.code_project_id == null ? '' : String(p.code_project_id); }
    };
    label.append('Code project ', sel);
    return label;
  }

  function renderAreas() {
    const root = $('areas'); root.replaceChildren();
    const counts = data.today.counts || {};
    for (const a of [{id: '', name: 'All'}, ...data.areas]) {
      const b = el('button', 'chip', a.name); b.setAttribute('aria-pressed', String(area === a.id));
      if (a.id) { b.style.setProperty('--c', `var(--${a.id})`); if (counts[a.id]) b.append(el('i', '', String(counts[a.id]))); }
      b.onclick = () => { area = a.id; try { localStorage.setItem('apex.work.area', area); } catch (_) {} render(); };
      root.append(b);
    }
  }

  function renderHeader() {
    const v = data.today;
    $('date-line').textContent = new Date().toLocaleDateString(undefined, {weekday: 'long', day: 'numeric', month: 'long'}).toUpperCase();
    const late = visible(v.overdue).length, due = visible(v.today).length, review = visible(v.review).length;
    $('headline').textContent = late ? `${late} overdue, ${due} due today.` : due ? `${due} due today.` : 'Clear for today.';
    $('subline').textContent = review ? `${review} task${review > 1 ? 's' : ''} ready for your review.` : 'Add tasks in one line. Hand the ones Apex can do to Apex.';
    const stats = $('stats'); stats.replaceChildren();
    for (const [n, label, cls] of [[late, 'overdue', late ? 'bad' : ''], [due, 'due today', due ? 'warn' : ''],
      [visible(v.week).length, 'this week', ''], [visible(v.apex_working).length, 'Apex working', ''], [review, 'to review', review ? 'good' : '']]) {
      const s = el('div', 'stat ' + cls); s.append(el('b', '', String(n)), el('span', '', label)); stats.append(s);
    }
  }

  function render() {
    renderHeader(); renderAreas();
    for (const name of ['today', 'board', 'projects', 'agent']) {
      $('view-' + name).hidden = view !== name;
      document.querySelector(`[data-view=${name}]`).setAttribute('aria-selected', String(view === name));
    }
    $('areas').hidden = view === 'agent';
    if (view === 'today') renderToday(); else if (view === 'board') renderBoard(); else if (view === 'agent') loadAgent();
    else { renderProjects(); if (data.projects.some(p => p.area === 'software')) loadCodeProjects(); }
  }
  function show(name) { view = name; try { localStorage.setItem('apex.work.view', view); } catch (_) {} render(); }
  document.querySelectorAll('[data-view]').forEach(b => { b.onclick = () => show(b.dataset.view); });

  async function load() {
    try { data = await api('/api/work'); render(); }
    catch (e) { say(e.message, 'error'); }
  }
  async function setStatus(t, status) {
    const change = {status};
    if (status === 'done') change.expected_run_id = t.apex_run ?? null;
    try { await api(`/api/work/tasks/${t.id}`, {method: 'PATCH', body: JSON.stringify(change)}); await load(); }
    catch (e) { say(e.message, 'error'); if (e.status === 409) await load(); }
  }

  $('quick').onsubmit = async e => {
    e.preventDefault();
    const text = $('quick-text').value.trim(); if (!text) return;
    try {
      const body = {quick: text}; if (area && !/#\w/.test(text)) body.area = area;
      const t = await api('/api/work/tasks', {method: 'POST', body: JSON.stringify(body)});
      $('quick-text').value = ''; say(`Added "${t.title}"` + (t.due ? `, due ${dueLabel(t.due).text}` : '') + '.', 'good');
      await load();
    } catch (err) { say(err.message, 'error'); }
  };

  // Detail panel ------------------------------------------------------------
  function fillSelect(select, options, value) {
    select.replaceChildren(...options.map(([v, t]) => { const o = el('option', '', t); o.value = v; return o; }));
    select.value = value == null ? '' : String(value);
  }
  const CHECK_STATES = {passed: 'Passed', failed: 'Failed', pending: 'Pending', unknown: 'Unknown'};
  const VERIFICATION = {verified: 'Checks passed', failed: 'Checks failed', pending: 'Checks pending',
    unknown: 'Check results unknown', unverified: 'Unverified'};
  const WORKER = {done: 'Worker finished', queued: 'Worker queued', running: 'Worker running',
    verifying: 'Worker verifying', stopped: 'Worker stopped', failed: 'Worker failed', error: 'Worker error'};

  function verdictClass(status) {
    const tones = {passed: 'good', verified: 'good', failed: 'bad', pending: 'warn', unknown: 'warn'};
    return 'verdict-' + (tones[status] || 'muted');
  }

  function criterion(check) {
    const labels = {file_exists: 'File exists', command: 'Run command', manual: 'Manual confirmation', llm: 'Model judgment'};
    if (check.kind === 'contains') return check.spec + ' contains “' + check.detail + '”';
    return (labels[check.kind] || 'Check') + ' · ' + check.spec + (check.detail ? ' · ' + check.detail : '');
  }

  function renderAttempts(attempts) {
    const container = $('d-attempts');
    const expanded = new Map([...container.children].map(card => [card.dataset.run, card.open]));
    container.replaceChildren();
    $('d-history').hidden = !attempts.length;
    attempts.forEach((attempt, i) => {
      const card = el('details', 'attempt');
      card.dataset.run = String(attempt.run_id);
      card.open = expanded.get(card.dataset.run) ?? (i === 0);
      const worker = WORKER[attempt.status] || 'Worker ' + (attempt.status || 'status unknown');
      const summary = el('summary', '', 'Attempt ' + (attempts.length - i) + ' · ' + worker + ' · ');
      summary.append(el('span', verdictClass(attempt.verification_status), VERIFICATION[attempt.verification_status] || VERIFICATION.unknown));
      card.append(summary);
      const when = attempt.started ? new Date(attempt.started * 1000) : null;
      const context = [attempt.goal_title, 'Run ' + attempt.run_id];
      if (when && Number.isFinite(when.getTime())) context.push(when.toLocaleString());
      card.append(el('p', 'muted', context.filter(Boolean).join(' · ')));
      const explanation = attempt.reason || (attempt.verification_status === 'unverified' ? 'No goal checks were recorded for this attempt.'
        : attempt.verification_status === 'unknown' ? 'This attempt has no conclusive check result.' : '');
      if (explanation) card.append(el('p', '', explanation));
      const changes = attempt.changes || [];
      if (attempt.previous_run_id != null) {
        card.append(el('h5', '', 'Changes since the previous API attempt'));
        if (!changes.length) card.append(el('p', 'muted', 'No changes to checks or evidence.'));
        else {
          const list = el('ul');
          for (const c of changes) {
            const before = CHECK_STATES[c.before] || 'Unknown', after = CHECK_STATES[c.after] || 'Unknown';
            const change = c.before == null ? 'Added · ' + after : c.after == null ? 'Removed · was ' + before : before + ' → ' + after;
            const item = el('li', '', criterion(c) + ' · ');
            item.append(el('strong', verdictClass(c.after),
              c.before === c.after && c.evidence_changed ? before + ' · Evidence changed' : change));
            if (c.evidence_changed) {
              item.append(el('p', 'evidence', 'Previous evidence · ' + (c.before_evidence || 'None recorded')),
                el('p', 'evidence', 'Current evidence · ' + (c.after_evidence || 'None recorded')));
            }
            list.append(item);
          }
          card.append(list);
        }
      }
      const checks = attempt.checks || [];
      if (checks.length) {
        card.append(el('h5', '', 'Check evidence'));
        const list = el('ul');
        for (const c of checks) {
          const item = el('li');
          item.append(el('strong', verdictClass(c.status), CHECK_STATES[c.status] || 'Unknown'), ' · ' + criterion(c));
          if (c.evidence) item.append(el('p', 'evidence', c.evidence));
          list.append(item);
        }
        card.append(list);
      }
      container.append(card);
    });
  }

  const currentPanel = task => open === task && $('detail').open;

  function handoffOptions() {
    const useAPI = $('d-engine').value === 'api';
    const goals = open.goals;
    const selected = goals && goals.find(g => String(g.id) === $('d-goal').value);
    const unavailable = !!goals && !!$('d-goal').value && !selected;
    $('d-goal-field').hidden = !useAPI;
    $('d-budget-label').hidden = !useAPI;
    $('d-plan-note').hidden = useAPI || (open.goal_id == null && !selected);
    $('d-plan-note').textContent = open.goal_id == null ? 'Choose API credits to run the selected checks on this task.'
      : 'Running on a plan skips the linked goal checks. They stay selected for the next API attempt.';
    $('d-goal').disabled = !goals;
    $('d-reload-goals').hidden = !open.goalError;
    $('d-criteria').replaceChildren(...(selected?.checks || []).map(c => el('li', '', criterion(c))));
    $('d-goal-note').textContent = open.goalError || (!goals ? 'Loading goal checks…'
      : unavailable ? 'The saved goal is unavailable. Choose another goal or select No goal checks.'
      : !goals.length ? 'To add checks, ask Apex in chat to create a goal that checks release-notes.md exists and contains “Known issues”.'
      : selected && !selected.checks.length ? 'This goal has no checks.' : '');
    $('d-give').disabled = !open.can_review_checks || open.sending || APEX_ACTIVE.includes(open.apex_state) ||
      (useAPI && (!goals || unavailable));
  }

  async function loadGoals(task) {
    task.loadingGoals = true; task.goalError = '';
    handoffOptions();
    try {
      const {goals} = await api('/api/work/review-goals', {signal: task.requests.signal});
      if (!currentPanel(task)) return;
      task.goals = goals;
      const options = [['', 'No goal checks'], ...goals.map(g => [g.id, g.title])];
      if (task.goal_id != null && !goals.some(g => g.id === task.goal_id)) options.push([task.goal_id, 'Saved goal (unavailable)']);
      fillSelect($('d-goal'), options, task.goal_id);
    } catch (e) {
      if (!currentPanel(task)) return;
      task.goalError = 'Could not load goal checks. ' + e.message;
    }
    task.loadingGoals = false; handoffOptions();
  }

  function updateEngine() {
    handoffOptions();
    if ($('d-engine').value === 'api' && !open.goals && !open.loadingGoals && !open.goalError) loadGoals(open);
  }

  function renderWorker(task) {
    const working = APEX_ACTIVE.includes(task.apex_state);
    $('d-apex-state').textContent = working ? 'Apex is working. You can close this while it runs.'
      : task.apex_state === 'done' ? 'Apex finished' + (task.apex_cost ? ' · $' + Number(task.apex_cost).toFixed(2) : '') +
        (task.status === 'done' ? '. This task is marked Done.' : '. Review the deliverable, then set the task status to Done when you accept it.')
      : task.apex_state ? 'Apex stopped (' + task.apex_state + '). Review the result or try again.'
      : task.apex_summary ? 'That plan could not take the task. Try another plan or use Always on.'
      : 'Apex can research this and draft the deliverable for you.';
    $('d-apex-summary').hidden = !task.apex_summary;
    $('d-apex-summary').textContent = task.apex_summary || '';
    $('d-apex-files').replaceChildren();
    const code = /^code-(\d+)$/.exec(task.apex_run || '');
    if (code) {
      const li = el('li'), a = el('a', '', 'Open the session in Apex Code');
      a.href = '/code#s=' + code[1]; li.append(a); $('d-apex-files').append(li);
    } else if (task.apex_folder) {
      const folder = task.apex_folder;
      const slash = folder.startsWith('/') || !folder.includes('\\') ? '/' : '\\';
      const prefix = /[\\/]$/.test(folder) ? folder : folder + slash;
      for (const f of task.files || []) $('d-apex-files').append(el('li', '', prefix + f));
    }
    const latest = task.review_attempts?.[0];
    $('d-accept').hidden = !(task.can_review_checks && task.status === 'review' && task.apex_state === 'done' &&
      latest?.checks?.length && latest.run_id === task.apex_run);
    $('d-stop').hidden = !working;
    $('d-give').textContent = task.apex_state && !working ? 'Ask Apex again' : 'Give to Apex';
  }

  async function openDetail(t, focusApex = false) {
    open?.requests.abort();
    const task = open = {...t, goals: null, can_review_checks: false, sending: false, requests: new AbortController()};
    $('d-title').value = t.title; $('d-due').value = t.due || ''; $('d-priority').value = String(t.priority);
    $('d-status').value = t.status; $('d-notes').value = t.notes || ''; $('d-waiting').value = t.waiting_on || '';
    fillSelect($('d-area'), data.areas.map(a => [a.id, a.name]), t.area);
    fillSelect($('d-project'), [['', 'No project'], ...data.projects.map(p => [p.id, p.name])], t.project_id);
    $('d-apex-ok').checked = !!t.apex_ok;
    $('d-handoff').hidden = true;
    $('d-save').disabled = false; $('d-accept').disabled = false;
    $('d-error').hidden = true;
    $('d-goal').replaceChildren(); $('d-criteria').replaceChildren(); $('d-goal-note').textContent = '';
    renderAttempts([]); renderWorker(task);
    $('detail').showModal();
    try {
      const full = await api('/api/work/tasks/' + t.id, {signal: task.requests.signal});
      if (!currentPanel(task)) return;
      Object.assign(task, full);
      if ($('d-status').value === t.status) $('d-status').value = task.status;
      renderWorker(task);
      if (!task.can_review_checks) return;
      renderAttempts(task.review_attempts || []);
      $('d-engine').value = task.goal_id != null ? 'api' : (agent?.engines?.[0] || 'claude');
      $('d-handoff').hidden = false;
      updateEngine();
      if (focusApex) $('d-engine').focus();
    } catch (e) {
      if (!currentPanel(task)) return;
      $('d-error').textContent = 'Could not load task details. ' + e.message;
      $('d-error').hidden = false;
    }
  }
  $('detail').addEventListener('close', () => {
    if (!$('detail').open) open?.requests.abort();
  });

  async function refreshDetail(task) {
    if (task.refreshing || !task.can_review_checks || !APEX_ACTIVE.includes(task.apex_state)) return;
    task.refreshing = true;
    try {
      const full = await api('/api/work/tasks/' + task.id, {signal: task.requests.signal});
      if (!currentPanel(task)) return;
      const attempts = full.can_review_checks ? full.review_attempts || [] : [];
      const historyChanged = JSON.stringify(task.review_attempts) !== JSON.stringify(attempts);
      const workerChanged = ['apex_run', 'apex_folder', 'apex_summary', 'apex_cost', 'apex_state', 'status', 'can_review_checks']
        .some(key => task[key] !== full[key]) || JSON.stringify(task.files) !== JSON.stringify(full.files);
      if (historyChanged) renderAttempts(attempts);
      if ($('d-status').value === task.status) $('d-status').value = full.status;
      Object.assign(task, full, {review_attempts: attempts});
      if (workerChanged || historyChanged) { renderWorker(task); handoffOptions(); }
      $('d-handoff').hidden = !full.can_review_checks;
      if (!full.can_review_checks) {
        task.goals = null; $('d-goal').replaceChildren(); $('d-criteria').replaceChildren(); $('d-goal-note').textContent = '';
      }
      if (task.refreshError) { $('d-error').hidden = true; task.refreshError = false; }
    } catch (e) {
      if (!currentPanel(task)) return;
      task.refreshError = true;
      $('d-error').textContent = 'Could not refresh task details. ' + e.message;
      $('d-error').hidden = false;
    } finally {
      task.refreshing = false;
    }
  }
  $('d-reload-goals').onclick = () => loadGoals(open);
  $('d-engine').onchange = updateEngine;
  $('d-goal').onchange = handoffOptions;
  $('d-status').onchange = () => {
    open.acceptRun = $('d-status').value === 'done' ? (open.apex_run ?? null) : undefined;
  };
  async function saveDetail() {
    const task = open;
    if (!task || $('d-save').disabled) return;
    $('d-save').disabled = true; $('d-accept').disabled = true;
    const changes = {title: $('d-title').value, due: $('d-due').value || null, priority: Number($('d-priority').value),
      area: $('d-area').value, project_id: $('d-project').value ? Number($('d-project').value) : null,
      notes: $('d-notes').value, waiting_on: $('d-waiting').value, apex_ok: $('d-apex-ok').checked};
    if ($('d-status').value !== task.status) {
      changes.status = $('d-status').value;
      if (changes.status === 'done') changes.expected_run_id = task.acceptRun === undefined ? (task.apex_run ?? null) : task.acceptRun;
    }
    try {
      await api('/api/work/tasks/' + task.id, {method: 'PATCH', body: JSON.stringify(changes)});
      if (currentPanel(task)) $('detail').close();
      say('Saved.', 'good'); await load();
    } catch (e) {
      if (currentPanel(task)) {
        $('d-save').disabled = false; $('d-accept').disabled = false;
        $('d-error').textContent = e.message; $('d-error').hidden = false;
      }
    }
  }
  $('d-save').onclick = saveDetail;
  $('d-accept').onclick = () => {
    $('d-status').value = 'done'; open.acceptRun = open.apex_run;
    saveDetail();
  };
  $('d-delete').onclick = async () => {
    if (!open || !confirm(`Delete "${open.title}"?`)) return;
    try { await api(`/api/work/tasks/${open.id}`, {method: 'DELETE'}); $('detail').close(); await load(); }
    catch (e) { say(e.message, 'error'); }
  };
  $('d-give').onclick = async () => {
    const task = open;
    if (!task || $('d-give').disabled) return;
    task.sending = true;
    handoffOptions(); $('d-error').hidden = true;
    try {
      const engine = $('d-engine').value, name = $('d-engine').selectedOptions[0].textContent;
      const body = {budget_usd: Number($('d-budget').value), engine, expected_run_id: task.apex_run ?? null};
      if (engine === 'api') body.goal_id = $('d-goal').value ? Number($('d-goal').value) : null;
      await api('/api/work/tasks/' + task.id + '/apex', {method: 'POST', body: JSON.stringify(body)});
      if (currentPanel(task)) $('detail').close();
      say('Apex is on it, on your ' + name + '. The task comes back to you for review.', 'good'); await load();
    } catch (e) {
      if (!currentPanel(task)) return;
      task.sending = false; handoffOptions(); $('d-error').textContent = e.message; $('d-error').hidden = false;
    }
  };

  $('d-stop').onclick = async () => {
    if (!open) return;
    $('d-stop').disabled = true;
    try { await api(`/api/work/tasks/${open.id}/apex/stop`, {method: 'POST', body: '{}'}); $('detail').close(); say('Stopped. Anything Apex wrote so far is in its folder.', 'good'); await load(); }
    catch (e) { say(e.message, 'error'); }
    $('d-stop').disabled = false;
  };
  // Always on -----------------------------------------------------------------
  let agent = null, order = [];
  const PLAN_NAMES = {claude: 'Claude plan', chatgpt: 'ChatGPT plan', api: 'API credits'};
  function renderPlans() {
    const root = $('a-plans'); root.replaceChildren();
    const plans = Object.fromEntries((agent.plans || []).map(p => [p.id, p]));
    const all = [...order, ...Object.keys(PLAN_NAMES).filter(e => !order.includes(e))];
    all.forEach(e => {
      const on = order.includes(e), p = plans[e] || {};
      const li = el('li', on ? '' : 'off');
      const box = el('input'); box.type = 'checkbox'; box.checked = on; box.setAttribute('aria-label', 'Use ' + PLAN_NAMES[e]);
      box.onchange = () => { order = box.checked ? [...order, e] : order.filter(x => x !== e); renderPlans(); };
      li.append(box, el('span', 'name', (on ? `${order.indexOf(e) + 1}. ` : '') + PLAN_NAMES[e]));
      li.append(el('span', 'why' + (p.unavailable ? '' : ' ok'), p.unavailable || (e === 'api' ? 'uses credits, within the caps below' : 'ready')));
      if (on && order.indexOf(e) > 0) {
        const up = el('button', '', '↑'); up.setAttribute('aria-label', 'Move ' + PLAN_NAMES[e] + ' up');
        up.onclick = () => { const i = order.indexOf(e); order.splice(i, 1); order.splice(i - 1, 0, e); renderPlans(); };
        li.append(up);
      }
      if (p.unavailable && p.how) li.append(el('span', 'how', p.how));
      root.append(li);
    });
  }
  function renderAgent() {
    $('agent-dot').className = 'dot' + (agent.enabled ? ' on' : '');
    if (view !== 'agent' || $('agent-form').contains(document.activeElement)) return;
    $('a-enabled').checked = agent.enabled; $('a-auto').checked = agent.auto_work;
    $('a-runs').value = agent.plan_runs; $('a-rest').value = agent.rest_hours;
    $('a-brief').value = agent.brief_time; $('a-evening').value = agent.evening_time; $('a-night').value = agent.night_until || '';
    $('a-task').value = agent.task_budget; $('a-day').value = agent.daily_budget;
    order = [...agent.engines]; renderPlans();
    $('a-summary').textContent = !agent.enabled ? 'Off.' : `${agent.plan_runs_today} of ${agent.plan_runs} plan tasks today · ${agent.eligible} marked +apex` +
      (agent.engines.includes('api') ? ` · $${Number(agent.spent_today).toFixed(2)} of API credits today` : '');
    const ev = $('a-events'); ev.replaceChildren();
    if (!agent.events.length) ev.append(el('p', 'empty', 'Nothing yet. Turn on Always on, and Apex will note everything it does here.'));
    for (const e of agent.events) {
      const row = el('div', 'event');
      row.append(el('time', '', new Date(e.ts * 1000).toLocaleString(undefined, {weekday: 'short', hour: '2-digit', minute: '2-digit'})), el('span', '', e.text));
      ev.append(row);
    }
  }
  async function loadAgent() {
    try { agent = await api('/api/work/agent'); renderAgent(); } catch (e) { say(e.message, 'error'); }
  }
  async function saveAgent(extra = {}) {
    if (!order.length) { say('Choose at least one way for Apex to work.', 'error'); return; }
    try {
      agent = await api('/api/work/agent', {method: 'PUT', body: JSON.stringify({
        enabled: $('a-enabled').checked, auto_work: $('a-auto').checked, engines: order,
        plan_runs: Number($('a-runs').value), rest_hours: Number($('a-rest').value),
        brief_time: $('a-brief').value, evening_time: $('a-evening').value,
        task_budget: Number($('a-task').value), daily_budget: Number($('a-day').value),
        ...($('a-night').value ? {night_until: $('a-night').value} : {}), ...extra})});
      document.activeElement && document.activeElement.blur();
      renderAgent(); say(agent.enabled ? 'Saved. Apex is always on.' : 'Saved. Always on is off.', 'good');
    } catch (e) { say(e.message, 'error'); }
  }
  $('agent-form').onsubmit = e => { e.preventDefault(); saveAgent(); };
  $('a-clear').onclick = () => saveAgent({clear_limits: true});
  $('a-check').onclick = async () => {
    $('a-check').disabled = true; say('Asking Claude Code and Codex how they are signed in…');
    try {
      agent = await api('/api/work/agent/check', {method: 'POST', body: '{}'}); renderAgent();
      const bad = agent.plans.filter(p => p.id !== 'api' && agent.engines.includes(p.id) && p.unavailable);
      say(bad.length ? bad.map(p => `${p.name} ${p.unavailable}.`).join(' ') : 'Your plans are signed in and ready.', bad.length ? 'error' : 'good');
    } catch (e) { say(e.message, 'error'); }
    $('a-check').disabled = false;
  };

  // Projects -----------------------------------------------------------------
  $('new-project').onsubmit = async e => {
    e.preventDefault();
    try {
      await api('/api/work/projects', {method: 'POST', body: JSON.stringify({name: $('project-name').value, area: $('project-area').value, client: $('project-client').value})});
      $('new-project').reset(); await load();
    } catch (err) { say(err.message, 'error'); }
  };

  $('token-save').onclick = () => { try { localStorage.setItem('apex_token', $('token').value.trim()); } catch (_) {} load(); };
  (async () => {
    await load();
    loadAgent();
    fillSelect($('project-area'), data.areas.map(a => [a.id, a.name]), area || 'job');
  })();
  // Apex's progress shows up without reloading.
  setInterval(() => {
    if (document.hidden) return;
    if ($('detail').open && open) refreshDetail(open);
    else if (data.tasks.some(t => APEX_ACTIVE.includes(t.apex_state))) load();
  }, 5000);
  setInterval(() => { if (!document.hidden && view === 'agent') loadAgent(); }, 30000);
})();
