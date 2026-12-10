// The Work page (dashboard/static/work.js) against a stubbed API: views switch,
// quick add files under the chosen area, the board moves a dropped card, the
// detail panel saves and hands a task to Apex on the chosen plan, and the
// Always on panel orders the plans, shows which are resting, and saves (with the
// night shift's end); a software project links to an Apex Code project, and a task
// the night shift coded opens its session in Apex Code instead of a folder.
const {JSDOM}=require('jsdom'),fs=require('fs'),path=require('path'),assert=require('node:assert/strict');
const base=path.join(__dirname,'..','dashboard','static');
const dom=new JSDOM(fs.readFileSync(path.join(base,'work.html'),'utf8'),{url:'http://localhost:7860/work',runScripts:'outside-only',pretendToBeVisual:true});
const w=dom.window,d=w.document,$=id=>d.getElementById(id);
w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};w.HTMLDialogElement.prototype.close=function(){this.open=false;};
w.confirm=()=>true;
const today=new Date(),iso=n=>{const x=new Date(today);x.setDate(x.getDate()+n);return new Date(x-x.getTimezoneOffset()*60000).toISOString().slice(0,10);};
let tasks=[{id:1,title:'late report',area:'studies',due:iso(-2),priority:1,status:'todo',project_id:null,notes:'',waiting_on:'',apex_state:null},
  {id:2,title:'invoice Karim',area:'job',due:iso(0),priority:2,status:'todo',project_id:7,notes:'',waiting_on:'',apex_state:null},
  {id:4,title:'draft proposal',area:'job',due:null,priority:2,status:'doing',project_id:null,notes:'',waiting_on:'',apex_state:'running',apex_run:'cli-claude-4-1',apex_folder:'C:\\ApexWork\\4'},
  {id:3,title:'laptop research',area:'business',due:null,priority:2,status:'review',project_id:null,notes:'',waiting_on:'',apex_state:'done',apex_summary:'Wrote result.md',apex_cost:0.04,apex_folder:'C:\\ApexWork\\3'},
  {id:5,title:'fix login',area:'software',due:null,priority:2,status:'doing',project_id:8,notes:'',waiting_on:'',apex_state:'running',apex_run:'code-41',apex_summary:'',apex_folder:''}];
const criteria = [
  {id: 11, kind: 'file_exists', spec: 'release-notes.md', detail: ''},
  {id: 12, kind: 'contains', spec: 'release-notes.md', detail: 'Known issues'},
];
const goal = {id: 101, title: 'Release notes', checks: criteria};
const histories = new Map();
let catalog = [goal], catalogFails = false, owner = true, waitForDetail = null, conflict = null;

function recordHandoff(task, body) {
  if (body.engine !== 'api') return;
  task.goal_id = body.goal_id;
  const previous = histories.get(task.id) || [];
  const fixed = previous.length > 0;
  const checks = body.goal_id ? criteria.map((c, i) => ({
    contract_id: c.id, kind: c.kind, spec: c.spec, detail: c.detail,
    status: i === 0 || fixed ? 'passed' : 'failed',
    evidence: i === 0 ? 'File exists (81 bytes)' : fixed ? 'Found “Known issues”' : 'Missing “Known issues” <img src=x>',
  })) : [];
  const attempt = {run_id: 'work_' + (previous.length + 1), started: 1795113000, status: 'done', engine: 'api',
    goal_title: body.goal_id ? goal.title : '', verification_status: !checks.length ? 'unverified' : fixed ? 'verified' : 'failed',
    checks, previous_run_id: previous[0]?.run_id || null,
    changes: fixed && checks.length ? [{...checks[1], before: 'failed', after: 'passed'}] : []};
  histories.set(task.id, [attempt, ...previous]);
  Object.assign(task, {apex_state: 'done', apex_run: attempt.run_id, status: 'review'});
}
const calls=[];
let agent={enabled:false,auto_work:false,engines:['claude','chatgpt'],plan_runs:8,rest_hours:5,daily_budget:2,task_budget:0.5,brief_time:'08:30',evening_time:'18:00',night_until:'06:30',
  spent_today:0,plan_runs_today:2,eligible:1,running:true,events:[{ts:Date.now()/1000,kind:'plan',task_id:null,text:'Your Claude plan reached its usage limit.'}],
  plans:[{id:'claude',name:'Claude plan',installed:true,unavailable:'reached its usage limit, resting until 15:00',how:''},{id:'chatgpt',name:'ChatGPT plan',installed:true,unavailable:null,how:''},{id:'api',name:'API credits',installed:true,unavailable:null}]};
const overview=()=>({areas:['job','studies','business','software','other'].map(id=>({id,name:id})),projects:[{id:7,name:'Website',area:'job',client:'Karim'},{id:8,name:'NI',area:'software',client:'',code_project_id:null}],tasks,
  today:{overdue:tasks.filter(t=>t.id===1&&t.status!=='done'),today:tasks.filter(t=>t.id===2&&t.status!=='done'),week:[],review:tasks.filter(t=>t.status==='review'),apex_working:[],waiting:[],doing:[],counts:{job:1,studies:1,business:1}}});
w.fetch=async(url,opts={})=>{
  calls.push({url,method:opts.method||'GET',body:opts.body?JSON.parse(opts.body):null});
  if (conflict === url) {
    conflict = null;
    return Response.json({detail: 'The attempt has changed.'}, {status: 409});
  }
  if(url==='/api/work')return Response.json(overview());
  if (url === '/api/work/review-goals') {
    assert.equal(owner, true, 'paired devices never request the goal catalog');
    return catalogFails ? Response.json({detail: 'Offline'}, {status: 503}) : Response.json({goals: catalog});
  }
  if(url==='/api/code')return Response.json({projects:[{id:1,name:'Apex'},{id:2,name:'NI code'}]});
  if(url==='/api/work/projects/8'&&opts.method==='PATCH')return Response.json({id:8,...JSON.parse(opts.body)});
  if(url==='/api/work/agent'&&opts.method==='PUT'){const b=JSON.parse(opts.body);delete b.clear_limits;Object.assign(agent,b);return Response.json(agent);}
  if(url==='/api/work/agent/check'){agent.plans[1].unavailable='is signed in with an API key, which is not your ChatGPT plan';agent.plans[1].how='Run `codex logout`, then `codex login`.';return Response.json(agent);}
  if(url==='/api/work/agent')return Response.json(agent);
  if(/\/apex\/stop$/.test(url)){const t=tasks.find(x=>x.id===4);t.apex_state='stopped';t.status='todo';return Response.json(t);}
  if(url==='/api/work/tasks'&&opts.method==='POST'){const b=JSON.parse(opts.body);const t={id:9,title:b.quick,area:b.area||'other',due:null,priority:2,status:'todo',project_id:null};tasks.push(t);return Response.json(t);}
  let m=url.match(/^\/api\/work\/tasks\/(\d+)$/);
  if(m&&opts.method==='PATCH'){const t=tasks.find(x=>x.id===+m[1]);Object.assign(t,JSON.parse(opts.body));return Response.json(t);}
  if (m) {
    const id = Number(m[1]);
    if (waitForDetail?.id === id) await waitForDetail.promise;
    return Response.json({...tasks.find(t => t.id === id), files: ['result.md'], can_review_checks: owner,
      ...(owner ? {review_attempts: histories.get(id) || []} : {})});
  }
  if (url.endsWith('/apex')) {
    const task = tasks.find(t => t.id === Number(url.split('/').at(-2)));
    recordHandoff(task, JSON.parse(opts.body));
    return Response.json({});
  }
  throw Error(url);
};
const timers = new Map();
w.setInterval = (callback, interval) => timers.set(interval, callback);
function delayDetail(id) {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  waitForDetail = {id, promise};
  return () => { waitForDetail = null; release(); };
}
w.eval(fs.readFileSync(path.join(base,'work.js'),'utf8'));
const tick=()=>new Promise(r=>setTimeout(r,30));
(async()=>{
  await tick();await tick();
  // Today: the headline and sections reflect the work.
  assert.match($('headline').textContent,/1 overdue, 1 due today/);
  assert.match($('subline').textContent,/1 task ready for your review/);
  assert.match($('view-today').textContent,/late report.*2 days late/s);
  assert.equal($('view-board').hidden,true);
  // Area filter, then quick add files the task there.
  [...$('areas').children].find(b=>b.textContent.startsWith('business')).click();await tick();
  assert.doesNotMatch($('view-today').textContent,/invoice Karim/,'the filter hides other areas');
  $('quick-text').value='order shelves';$('quick').dispatchEvent(new w.Event('submit',{cancelable:true}));await tick();await tick();
  assert.deepEqual(calls.find(c=>c.url==='/api/work/tasks').body,{quick:'order shelves',area:'business'});
  [...$('areas').children][0].click();await tick();
  // Board: dropping a card on a column changes its status.
  d.querySelector('[data-view=board]').click();await tick();
  assert.equal($('view-board').hidden,false);assert.equal($('view-today').hidden,true);
  const doing=d.querySelector('.col[data-status=doing]');
  const drop=new w.Event('drop',{bubbles:true,cancelable:true});drop.dataTransfer={getData:()=> '2'};doing.dispatchEvent(drop);await tick();await tick();
  assert.deepEqual(calls.filter(c=>c.method==='PATCH').at(-1),{url:'/api/work/tasks/2',method:'PATCH',body:{status:'doing'}});
  // Detail: Apex's result is shown; Give to Apex sends the chosen cap.
  d.querySelector('[data-view=today]').click();await tick();
  [...d.querySelectorAll('.t-main')].find(e=>e.textContent.includes('laptop research')).click();await tick();await tick();
  assert.equal($('detail').open,true);assert.equal($('d-apex-summary').textContent,'Wrote result.md');
  assert.equal($('d-apex-files').textContent, 'C:\\ApexWork\\3\\result.md');
  $('detail').close();
  [...d.querySelectorAll('.t-main')].find(e=>e.textContent.includes('late report')).click();await tick();
  assert.equal($('d-engine').value,'claude','the first plan in the order is the default');
  assert.equal($('d-budget-label').hidden,true,'no spending cap on a plan');
  $('d-engine').value = 'api';
  $('d-engine').dispatchEvent(new w.Event('change'));
  assert.equal($('d-budget-label').hidden, false);
  await tick();
  assert.equal($('d-goal-field').hidden, false);
  $('d-goal').value = String(goal.id);
  $('d-goal').dispatchEvent(new w.Event('change'));
  assert.match($('d-criteria').textContent, /File exists.*release-notes.md.*contains.*Known issues/);
  $('d-budget').value = '1.5';
  $('d-give').click();
  await tick();
  assert.deepEqual(calls.find(c => c.url.endsWith('/apex')).body, {budget_usd: 1.5, engine: 'api', goal_id: 101, expected_run_id: null});
  assert.equal($('detail').open, false);

  async function openTask(id) {
    d.querySelector('.view:not([hidden]) .task[data-id="' + id + '"] .t-main').click();
    await tick();
  }
  await openTask(1);
  assert.equal($('d-engine').value, 'api');
  assert.equal($('d-goal').value, '101', 'retry retains the linked goal');
  assert.equal($('d-status').value, 'review');
  const first = $('d-attempts').firstElementChild;
  assert.match(first.querySelector('summary').textContent, /Attempt 1 · Worker finished · Checks failed/);
  assert.match(first.textContent, /Missing “Known issues” <img src=x>/);
  assert.equal(first.querySelector('img'), null, 'evidence is literal text');
  $('d-engine').value = 'claude';
  $('d-engine').dispatchEvent(new w.Event('change'));
  assert.equal($('d-plan-note').hidden, false);
  assert.equal($('d-goal-field').hidden, true);
  $('d-engine').value = 'api';
  $('d-engine').dispatchEvent(new w.Event('change'));
  assert.equal($('d-goal').value, '101');
  conflict = '/api/work/tasks/1/apex';
  const sent = calls.filter(c => c.url.endsWith('/apex')).length;
  $('d-give').click();
  await tick();
  assert.equal(calls.filter(c => c.url.endsWith('/apex')).length, sent + 1, 'conflicts never resubmit a run');
  assert.equal(calls.filter(c => c.url.endsWith('/apex')).at(-1).body.expected_run_id, 'work_1');
  assert.match($('d-error').textContent, /review the latest attempt/);
  assert.equal($('detail').open, true);
  $('detail').close();
  await openTask(1);
  $('d-give').click();
  await tick();
  const patchCount = calls.filter(c => c.method === 'PATCH').length;
  await openTask(1);
  const [latest, earlier] = $('d-attempts').children;
  assert.equal(latest.open, true);
  assert.equal(earlier.open, false);
  assert.match(latest.querySelector('summary').textContent, /Attempt 2 · Worker finished · Checks passed/);
  assert.match(latest.textContent, /Changes since the previous API attempt.*Known issues.*Failed → Passed/);
  assert.match(earlier.textContent, /Missing “Known issues”/);
  assert.equal($('d-status').value, 'review', 'passing leaves acceptance with the owner');
  assert.equal(calls.filter(c => c.method === 'PATCH').length, patchCount);
  $('d-status').value = 'done';
  $('d-status').dispatchEvent(new w.Event('change'));
  conflict = '/api/work/tasks/1';
  $('d-save').click();
  await tick();
  assert.equal($('detail').open, true);
  assert.match($('d-error').textContent, /review the latest attempt/);
  assert.equal(calls.filter(c => c.method === 'PATCH').at(-1).body.expected_run_id, 'work_2');
  $('detail').close();
  await openTask(1);
  assert.equal($('d-accept').hidden, false);
  $('d-notes').value = 'Reviewed against the release.';
  $('d-accept').click();
  await tick();
  const accepted = calls.filter(c => c.method === 'PATCH').at(-1).body;
  assert.deepEqual([accepted.status, accepted.expected_run_id, accepted.notes], ['done', 'work_2', 'Reviewed against the release.']);
  // While Apex works, Stop is offered and ends it.
  [...d.querySelectorAll('.t-main')].find(e=>e.textContent.includes('draft proposal')).click();await tick();await tick();
  assert.equal($('d-stop').hidden,false);assert.equal($('d-give').disabled,true);
  $('d-stop').click();await tick();await tick();
  assert.ok(calls.some(c=>c.url==='/api/work/tasks/4/apex/stop'&&c.method==='POST'));assert.match($('message').textContent,/Stopped/);
  // Polling an open, active task refreshes results without resetting edits.
  const resultTask = tasks.find(t => t.id === 3);
  const manual = {contract_id: 13, kind: 'manual', spec: 'Read the release notes', detail: '', status: 'pending', evidence: 'Awaiting owner'};
  const pending = {run_id: 'work_active', status: 'running', verification_status: 'pending',
    goal_title: goal.title, checks: [manual], changes: [], previous_run_id: 'work_unknown'};
  const unknown = {run_id: 'work_unknown', status: 'done', verification_status: 'unknown', reason: 'Criteria changed', checks: [], changes: []};
  const unchecked = {run_id: 'work_old', status: 'done', verification_status: 'unverified', checks: [], changes: []};
  histories.set(3, [pending, unknown, unchecked]);
  Object.assign(resultTask, {apex_state: 'running', status: 'doing', goal_id: goal.id, apex_folder: '/tmp/work/3'});
  catalog = [goal, {id: 102, title: 'Other goal', checks: criteria}];
  await openTask(3);
  assert.deepEqual([...$('d-attempts').querySelectorAll('summary')].map(s => s.textContent),
    ['Attempt 3 · Worker running · Checks pending', 'Attempt 2 · Worker finished · Check results unknown', 'Attempt 1 · Worker finished · Unverified']);
  assert.match($('d-attempts').textContent, /Pending · Manual confirmation/);
  assert.equal($('d-apex-files').textContent, '/tmp/work/3/result.md');
  assert.equal($('d-give').disabled, true);
  $('d-attempts').children[1].open = true;
  $('d-notes').value = 'Unsaved review notes';
  $('d-title').value = 'My draft task title';
  $('d-status').value = 'waiting';
  $('d-goal').value = '102';
  $('d-goal').dispatchEvent(new w.Event('change'));
  const completed = {...pending, status: 'done', verification_status: 'pending',
    changes: [{...manual, before: 'pending', after: 'pending', before_evidence: 'No draft', after_evidence: 'Awaiting owner', evidence_changed: true}]};
  histories.set(3, [completed, unknown, unchecked]);
  Object.assign(resultTask, {apex_state: 'done', status: 'review'});
  const release = delayDetail(3);
  const count = () => calls.filter(c => c.url === '/api/work/tasks/3' && c.method === 'GET').length;
  const beforePoll = count();
  timers.get(5000)();
  timers.get(5000)();
  assert.equal(count(), beforePoll + 1, 'one pending refresh per task');
  release();
  await tick();
  assert.equal($('d-give').disabled, false);
  assert.match($('d-attempts').textContent, /Worker finished · Checks pending.*Evidence changed.*No draft.*Awaiting owner/);
  assert.equal($('d-attempts').children[1].open, true, 'expanded earlier attempts stay open');
  assert.deepEqual(['d-title', 'd-notes', 'd-status', 'd-goal'].map(id => $(id).value),
    ['My draft task title', 'Unsaved review notes', 'waiting', '102']);
  const afterPoll = count();
  timers.get(5000)();
  assert.equal(count(), afterPoll, 'terminal details stop polling');
  $('detail').close();

  // An earlier detail response must never populate a newer dialog or a paired device.
  const stale = delayDetail(3);
  d.querySelector('#view-today .task[data-id="3"] .t-main').click();
  $('detail').close();
  owner = false;
  await openTask(4);
  stale();
  await tick();
  assert.equal($('d-title').value, 'draft proposal');
  assert.equal($('d-handoff').hidden, true);
  assert.equal($('d-history').hidden, true);
  assert.equal($('d-attempts').children.length, 0);
  $('detail').close();
  owner = true;

  // A missing catalog can be retried. A removed goal requires an explicit replacement.
  catalogFails = true;
  await openTask(3);
  assert.equal($('d-give').disabled, true);
  assert.match($('d-goal-note').textContent, /Could not load goal checks.*Offline/);
  assert.equal($('d-reload-goals').hidden, false);
  catalogFails = false;
  catalog = [];
  $('d-reload-goals').click();
  await tick();
  assert.equal($('d-goal').value, String(goal.id));
  assert.match($('d-goal-note').textContent, /saved goal is unavailable/);
  assert.equal($('d-give').disabled, true);
  $('d-goal').value = '';
  $('d-goal').dispatchEvent(new w.Event('change'));
  assert.match($('d-goal-note').textContent, /ask Apex in chat.*release-notes.md.*Known issues/);
  $('d-give').click();
  await tick();
  assert.equal(calls.filter(c => c.url.endsWith('/apex')).at(-1).body.goal_id, null);
  await openTask(3);
  assert.match($('d-attempts').firstElementChild.textContent, /Unverified/);
  $('detail').close();
  catalog = [goal];
  // A task the night shift coded opens its session in Apex Code, not a folder.
  d.querySelector('[data-view=board]').click();await tick();
  [...d.querySelectorAll('.t-main')].find(e=>e.textContent.includes('fix login')).click();await tick();await tick();
  const link=$('d-apex-files').querySelector('a');
  assert.equal(link.getAttribute('href'),'/code#s=41');assert.equal(link.textContent,'Open the session in Apex Code');
  assert.equal($('d-apex-files').children.length, 1, 'Code tasks show their session and omit folder paths');
  $('detail').close();d.querySelector('[data-view=today]').click();await tick();
  // "Apex can take this" saves with the task.
  [...d.querySelectorAll('.t-main')].find(e=>e.textContent.includes('invoice Karim')).click();await tick();
  $('d-apex-ok').checked=true;$('d-save').click();await tick();
  assert.equal(calls.filter(c=>c.method==='PATCH').at(-1).body.apex_ok,true);
  // Ticking a task done.
  d.querySelector('#view-today .task[data-id="2"] .done').click();await tick();
  assert.deepEqual(calls.filter(c=>c.method==='PATCH').at(-1).body,{status:'done',expected_run_id:null});
  // Projects: a software project links to an Apex Code project (the owner's list, from /api/code).
  d.querySelector('[data-view=projects]').click();await tick();await tick();
  const sel=$('project-list').querySelector('.code-link select');
  assert.ok(sel,'a Code project select on the software project only');assert.equal($('project-list').querySelectorAll('.code-link').length,1);
  assert.deepEqual([...sel.options].map(o=>o.textContent),['No code project','Apex','NI code']);
  sel.value='2';sel.dispatchEvent(new w.Event('change'));await tick();await tick();
  assert.deepEqual(calls.filter(c=>c.url==='/api/work/projects/8').at(-1).body,{code_project_id:2});
  assert.match($('message').textContent,/coded overnight/);
  // Always on: plans in order with why one is resting; reorder, switch on, save.
  d.querySelector('[data-view=agent]').click();await tick();await tick();
  assert.equal($('view-agent').hidden,false);
  const plans=()=>[...$('a-plans').children];
  assert.deepEqual(plans().map(li=>li.querySelector('.name').textContent),['1. Claude plan','2. ChatGPT plan','API credits']);
  assert.match(plans()[0].textContent,/resting until 15:00/);assert.ok(plans()[2].classList.contains('off'));
  assert.match($('a-events').textContent,/usage limit/);
  plans()[1].querySelector('button').click();
  assert.deepEqual(plans().map(li=>li.querySelector('.name').textContent),['1. ChatGPT plan','2. Claude plan','API credits']);
  $('a-enabled').checked=true;$('a-auto').checked=true;
  $('agent-form').dispatchEvent(new w.Event('submit',{cancelable:true}));await tick();await tick();
  const put=calls.filter(c=>c.method==='PUT').at(-1).body;
  assert.deepEqual([put.enabled,put.auto_work,put.engines,put.plan_runs],[true,true,['chatgpt','claude'],8]);
  assert.equal(put.night_until,'06:30','the night shift\'s end is kept');
  assert.ok($('agent-dot').classList.contains('on'));
  plans()[0].querySelector('input').click();plans()[0].querySelector('input').click();   // untick both plans
  $('agent-form').dispatchEvent(new w.Event('submit',{cancelable:true}));await tick();
  assert.match($('message').textContent,/at least one/);
  $('a-clear').click();await tick();
  // Check sign-in: a plan signed in with an API key is flagged, with what to do.
  $('a-check').click();await tick();await tick();
  assert.match($('message').textContent,/ChatGPT plan is signed in with an API key/);assert.equal($('message').className,'message error');
  assert.match(plans().find(li=>li.textContent.includes('ChatGPT')).querySelector('.how').textContent,/codex login/);
  console.log('PASS: Work API goal selection, criterion preview, failed checks and retry history, evidence changes, manual acceptance, live status refresh, paired device visibility, safe text, stale responses, and catalog recovery.');
  console.log('PASS: Today headline and sections, area filter and quick add into it, views switch, drag to a column changes status, the detail shows Apex\'s result and files, ticking marks done, Give to Apex uses the chosen plan (cap only for API credits), "Apex can take this" saves, and Stop ends a running task, and Always on orders plans, shows resting ones, saves, and Check sign-in flags a plan that would bill credits; a software project links to an Apex Code project, and a coded task opens its session.');
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});
