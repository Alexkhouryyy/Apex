'use strict';

const tasks = {
  release: {
    file: 'release-notes.md', heading: '## Known issues',
    draft: '# Release notes\n\nThe calendar now shows the meeting time in your local time zone.',
    addition: 'Recurring meetings still display the original time zone.'
  },
  meeting: {
    file: 'meeting-recap.md', heading: '## Action items',
    draft: '# Meeting recap\n\nThe team agreed to try the new welcome screen with five volunteers.',
    addition: 'Sam will invite five volunteers by Friday.'
  },
  decision: {
    file: 'decision-memo.md', heading: '## Rationale',
    draft: '# Decision memo\n\nPublish the setup guide alongside the next release.',
    addition: 'First-time users need a way to verify their installation.'
  }
};

const byId = id => document.getElementById(id);
const sessions = new Map();
let downloadUrl;

function evaluate(draft, task) {
  const bytes = new TextEncoder().encode(draft).length;
  const found = draft.includes(task.heading);
  return [
    {label: 'Nonempty file', pass: bytes > 0, evidence: task.file + ' · ' + bytes + ' bytes'},
    {label: 'Required text', pass: found, evidence: (found ? 'Found ' : 'Missing ') + task.heading}
  ];
}

function session() {
  return sessions.get(byId('sample').value);
}

function renderAttempt() {
  const index = Number(byId('attempt').value);
  session().view = index;
  const { draft, checks } = session().attempts[index];
  const previous = session().attempts[index - 1];
  const list = byId('checks');
  list.replaceChildren();
  const verdict = pass => pass ? 'Passed' : 'Failed';
  checks.forEach((check, i) => {
    const row = document.createElement('li');
    const title = document.createElement('strong');
    title.className = check.pass ? 'pass' : 'fail';
    title.textContent = verdict(check.pass) + ' · ' + check.label;
    const detail = document.createElement('span');
    detail.textContent = check.evidence;
    row.append(title, detail);
    if (previous) {
      const comparison = document.createElement('span');
      const before = previous.checks[i].pass;
      comparison.textContent = before === check.pass ? 'Result unchanged' : verdict(before) + ' → ' + verdict(check.pass);
      row.append(comparison);
    }
    list.append(row);
  });
  byId('summary').textContent = 'Attempt ' + (index + 1) + ' · ' + checks.filter(check => check.pass).length + ' of 2 checks passed.';
  byId('snapshot').textContent = draft;
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = URL.createObjectURL(new Blob([draft], {type: 'text/markdown;charset=utf-8'}));
  byId('download').href = downloadUrl;
  byId('download').download = tasks[byId('sample').value].file;
}

function updateDraft() {
  session().draft = byId('draft').value;
  byId('example').disabled = session().draft.includes(tasks[byId('sample').value].heading);
}

function showTask() {
  const key = byId('sample').value;
  const task = tasks[key];
  if (!sessions.has(key)) {
    sessions.set(key, {draft: task.draft, view: 0, attempts: [{draft: task.draft, checks: evaluate(task.draft, task)}]});
  }
  byId('filename').textContent = task.file;
  byId('draft').value = session().draft;
  byId('criterion').textContent = 'Required text: ' + task.heading;
  byId('attempt').replaceChildren(...session().attempts.map((_, i) => new Option('Attempt ' + (i + 1), i)));
  byId('attempt').value = session().view;
  updateDraft();
  renderAttempt();
}

byId('example').addEventListener('click', () => {
  const task = tasks[byId('sample').value];
  byId('draft').value += '\n\n' + task.heading + '\n\n' + task.addition + '\n';
  updateDraft();
  byId('check').focus();
});
byId('check').addEventListener('click', () => {
  const current = session();
  const checks = evaluate(current.draft, tasks[byId('sample').value]);
  current.view = current.attempts.length;
  current.attempts.push({draft: current.draft, checks});
  byId('attempt').add(new Option('Attempt ' + (current.view + 1), current.view));
  byId('attempt').value = current.view;
  renderAttempt();
});
byId('attempt').addEventListener('change', renderAttempt);
byId('sample').addEventListener('change', showTask);
byId('draft').addEventListener('input', updateDraft);
if (location.protocol !== 'file:') {
  byId('next').textContent = 'Open Work';
  byId('next').href = '/work';
}
showTask();
