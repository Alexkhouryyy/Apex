// Real /work, SQLite, Team execution and file checks, using an offline model.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
const {chromium} = require('playwright');

const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-work-review-'));
const artifacts = process.env.APEX_WORK_REVIEW_ARTIFACTS || scratch;
const token = randomUUID();
const headers = {Authorization: 'Bearer ' + token};
fs.mkdirSync(artifacts, {recursive: true});

async function fixtureAddress(child, logs) {
  const deadline = Date.now() + 45000;
  const infoFile = path.join(scratch, 'server.json');
  while (Date.now() < deadline && child.exitCode === null) {
    if (fs.existsSync(infoFile)) {
      const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
      const origin = 'http://127.0.0.1:' + info.port;
      try {
        if ((await fetch(origin + '/health')).ok) return {...info, origin};
      } catch {} // Uvicorn may still be starting.
    }
    await delay(100);
  }
  throw new Error('Work review fixture did not start. ' + logs());
}

function card(page, id, status) {
  return page.locator(`#view-board [data-status="${status}"] .task[data-id="${id}"] .t-title`);
}

async function runFromDialog(page, endpoint) {
  const submitted = page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST')
    .then(async response => {
      assert.equal(response.status(), 200, await response.text());
      const task = await response.json();
      assert.ok(task.apex_run, 'The handoff must identify its run');
      return task;
    });
  // On a retry the previous Review card can remain visible until the board's
  // next poll. Wait for the board itself to receive this run's terminal state.
  const overview = new URL('/api/work', endpoint).href;
  const reviewed = page.waitForResponse(async response => {
    if (response.url() !== overview || response.request().method() !== 'GET' || !response.ok()) return false;
    const [task, board] = await Promise.all([submitted, response.json()]);
    return board.tasks.some(t => t.id === task.id && t.apex_run === task.apex_run
      && t.apex_state === 'done' && t.status === 'review');
  }, {timeout: 45000});
  await Promise.all([submitted, reviewed, page.locator('#d-give').click()]);
  await page.locator('#detail').waitFor({state: 'hidden'});
}

async function detail(request, endpoint) {
  const result = await request.get(endpoint, {headers});
  assert.equal(result.status(), 200, await result.text());
  return result.json();
}

async function checkChangedCriteria(page, origin, releaseGoal) {
  await page.locator('#quick-text').fill('Draft a second release');
  const [created] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + '/api/work/tasks' && r.request().method() === 'POST'),
    page.locator('#quick-add').click(),
  ]);
  assert.equal(created.status(), 200, await created.text());
  const {id} = await created.json();
  const endpoint = origin + '/api/work/tasks/' + id;
  const attempts = page.locator('#d-attempts details');
  await card(page, id, 'todo').click();
  await page.locator('#d-engine').selectOption('api');
  await page.locator('#d-goal').selectOption('');
  await runFromDialog(page, endpoint + '/apex');
  await card(page, id, 'review').click();
  await attempts.first().waitFor();
  assert.match(await attempts.first().innerText(), /unverified/i);
  assert.deepEqual((await detail(page.request, endpoint)).review_attempts[0].checks, []);

  await page.locator('#d-engine').selectOption('api');
  const editorial = page.locator('#d-goal option').filter({hasText: 'Editorial approval'});
  await page.locator('#d-goal').selectOption(await editorial.getAttribute('value'));
  await runFromDialog(page, endpoint + '/apex');
  await card(page, id, 'review').click();
  await attempts.nth(1).waitFor();
  const manual = (await detail(page.request, endpoint)).review_attempts[0];
  assert.equal(manual.verification_status, 'pending');
  assert.equal(manual.checks[0].status, 'pending');
  assert.match(await attempts.first().innerText(), /Editor sign-off/);

  await page.locator('#d-goal').selectOption(String(releaseGoal));
  await runFromDialog(page, endpoint + '/apex');
  await card(page, id, 'review').click();
  await attempts.nth(2).waitFor();
  const [revised, earlier] = (await detail(page.request, endpoint)).review_attempts;
  assert.deepEqual(earlier, manual);
  assert.equal(revised.verification_status, 'verified');
  assert.deepEqual(Object.fromEntries(revised.changes.map(c => [c.kind, [c.before, c.after]])), {
    manual: ['pending', null], file_exists: [null, 'passed'], contains: [null, 'passed'],
  });
  assert.match(await attempts.first().innerText(), /Removed.*Pending/is);
}

async function main() {
  const child = spawn(process.env.APEX_TEST_PYTHON || 'python', [
    '-u', path.join(root, 'tests', 'fixtures', 'work_review_server.py'), scratch, token,
  ], {cwd: root, stdio: ['ignore', 'pipe', 'pipe']});
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => { logs = (logs + chunk).slice(-8000); });
  }
  let browser, page;
  try {
    const {taskId, goalId, draft, origin} = await fixtureAddress(child, () => logs);
    const endpoint = origin + '/api/work/tasks/' + taskId;
    browser = await chromium.launch({
      headless: true,
      ...(process.env.APEX_BROWSER_EXECUTABLE ? {executablePath: process.env.APEX_BROWSER_EXECUTABLE} : {}),
    });
    page = await browser.newPage({viewport: {width: 1440, height: 1000}});
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(value => localStorage.setItem('apex_token', value), token);
    await page.goto(origin + '/work');
    await page.getByRole('tab', {name: 'Board'}).click();
    await card(page, taskId, 'todo').click();
    await page.locator('#d-engine').selectOption('api');
    await page.locator('#d-goal').selectOption(String(goalId));
    assert.match(await page.locator('#d-criteria').innerText(), /release\.md/i);
    assert.doesNotMatch(await page.locator('#d-goal').innerText(), /Goal without checks/);
    await runFromDialog(page, endpoint + '/apex');
    await card(page, taskId, 'review').click();
    const attempts = page.locator('#d-attempts details');
    await attempts.first().waitFor();
    const first = await detail(page.request, endpoint);
    assert.equal(first.status, 'review');
    assert.equal(first.review_attempts.length, 1);
    const original = first.review_attempts[0];
    assert.equal(original.verification_status, 'failed');
    assert.equal(original.checks.find(c => c.kind === 'file_exists').status, 'passed');
    assert.equal(original.checks.find(c => c.kind === 'contains').status, 'failed');
    assert.match(await attempts.first().innerText(), /failed/i);

    // Fix the fixture deliverable. The next real verification must observe that
    // change without altering the earlier result or deciding Done for its owner.
    fs.appendFileSync(draft, 'Ready for publication\n');
    await page.locator('#d-engine').selectOption('api');
    await page.locator('#d-goal:enabled option[value="' + goalId + '"]').waitFor({state: 'attached'});
    assert.equal(await page.locator('#d-goal').inputValue(), String(goalId));
    await runFromDialog(page, endpoint + '/apex');
    await card(page, taskId, 'review').click();
    await attempts.nth(1).waitFor();
    const expected = (await detail(page.request, endpoint)).review_attempts;
    assert.equal(expected.length, 2);
    assert.deepEqual(expected[1], original);
    assert.notEqual(expected[0].run_id, original.run_id);
    assert.equal(expected[0].verification_status, 'verified');
    assert.ok(expected[0].checks.every(c => c.status === 'passed'));
    const changed = expected[0].changes.find(c => c.kind === 'contains');
    assert.deepEqual([changed.before, changed.after], ['failed', 'passed']);
    assert.match(await attempts.first().innerText(), /failed.*passed/is);
    await page.screenshot({path: path.join(artifacts, 'work-review-desktop.png')});

    // Multiple dashboards may read the same completed run during synchronization.
    for (let round = 0; round < 3; round++) {
      const copies = await Promise.all(Array.from({length: 12}, () => detail(page.request, endpoint)));
      for (const task of copies) {
        assert.equal(task.status, 'review');
        assert.deepEqual(task.review_attempts, expected);
      }
    }
    await page.setViewportSize({width: 390, height: 844});
    await page.reload();
    await card(page, taskId, 'review').click();
    await attempts.nth(1).waitFor();
    assert.match(await attempts.first().innerText(), /failed.*passed/is);
    const dialog = page.locator('#detail');
    assert.ok(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth + 1),
      'The task dialog should fit its mobile width');
    await page.locator('#d-attempts').scrollIntoViewIfNeeded();
    await page.screenshot({path: path.join(artifacts, 'work-review-mobile.png')});
    await dialog.getByRole('button', {name: 'Mark done', exact: true}).click();
    await card(page, taskId, 'done').waitFor();
    await page.reload();
    await card(page, taskId, 'done').waitFor();
    assert.equal((await detail(page.request, endpoint)).status, 'done');
    await checkChangedCriteria(page, origin, goalId);
    assert.deepEqual(errors, []);
    console.log('PASS: mixed results, corrected retry, 36 concurrent reads, mobile reload, owner completion, unverified and changed criteria.');
    console.log('Screenshots:', artifacts);
  } catch (error) {
    if (page) {
      await page.screenshot({path: path.join(artifacts, 'work-review-failure.png')}).catch(() => {});
      console.error('Work page:', await page.locator('#message, #d-error').allTextContents());
    }
    if (logs) console.error(logs);
    throw error;
  } finally {
    if (browser) await browser.close();
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await Promise.race([exited, delay(2000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
