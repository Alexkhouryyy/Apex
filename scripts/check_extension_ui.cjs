const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const read = name => fs.readFileSync(path.join(__dirname, '../apex-extension', name), 'utf8');
const dom = new JSDOM(read('sidepanel.html'), {runScripts: 'outside-only'});
const w = dom.window, $ = id => w.document.getElementById(id);
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

async function checkPairing() {
  const options = new JSDOM(read('options.html'), {runScripts: 'outside-only'});
  const {window} = options;
  const field = id => window.document.getElementById(id);
  let saved = {baseUrl: 'https://previous.test', token: 'old-test-token'};
  window.chrome = {storage: {sync: {get: async () => saved, set: async data => { saved = data; }}}};
  try {
    window.eval(read('options.js'));
    await nextTurn();
    for (const [hash, token] of [['', ''], ['#token=new-test-token', 'new-test-token']]) {
      field('pair').value = 'https://next.test/?source=pair' + hash;
      field('pair').dispatchEvent(new window.Event('input'));
      field('save').click();
      await nextTurn();
      assert.equal(saved.baseUrl, 'https://next.test');
      assert.equal(saved.token, token);
    }
  } finally {
    window.close();
  }
}

async function check() {
  await checkPairing();
  const style = w.document.createElement('style');
  style.textContent = read('sidepanel.css');
  w.document.head.appendChild(style);
  w.HTMLElement.prototype.scrollIntoView = () => {};
  let config = {}, onChange, finishChat, finishStatus;
  const messages = [];
  w.chrome = {storage: {
    sync: {get: async () => config},
    onChanged: {addListener: fn => { onChange = fn; }},
  }};
  w.fetch = async (url, options) => {
    if (url.endsWith('/status')) return new Promise(resolve => { finishStatus = resolve; });
    assert.equal(url, 'https://apex.test/api/chat');
    messages.push(JSON.parse(options.body).message);
    return new Promise(resolve => { finishChat = resolve; });
  };
  const success = {ok: true, json: async () => ({response: 'Reply'})};
  w.eval(read('sidepanel.js'));
  await nextTurn();
  assert.equal($('ax-status').textContent, 'not set up');
  assert.equal(w.getComputedStyle($('ax-form')).display, 'none');
  assert.equal(w.getComputedStyle($('ax-context')).display, 'none');

  function configure(baseUrl) {
    config = {baseUrl};
    onChange({baseUrl: {newValue: baseUrl}}, 'sync');
  }
  configure('https://old.test');
  await nextTurn();
  const oldStatus = finishStatus;
  configure('https://apex.test');
  await nextTurn();
  finishStatus(success);
  await nextTurn();
  oldStatus({ok: false, status: 503});
  await nextTurn();
  assert.equal($('ax-status').textContent, 'connected');
  assert.equal($('ax-form').hidden, false);
  $('ax-use-page').checked = false;
  $('ax-input').value = 'First turn';
  $('ax-form').requestSubmit();
  $('ax-input').value = 'Next draft';
  for (let i = 0; i < 100; i++) {
    $('ax-input').dispatchEvent(new w.KeyboardEvent('keydown', {key: 'Enter', cancelable: true}));
  }
  await nextTurn();
  assert.deepEqual(messages, ['First turn']);
  assert.equal($('ax-input').value, 'Next draft');
  finishChat(success);
  await nextTurn();
  $('ax-input').dispatchEvent(new w.KeyboardEvent('keydown', {key: 'Enter', isComposing: true}));
  assert.equal($('ax-input').value, 'Next draft');
  $('ax-form').requestSubmit();
  await nextTurn();
  assert.deepEqual(messages, ['First turn', 'Next draft']);
  finishChat({ok: false, status: 503});
  await nextTurn();
  assert.equal($('ax-send').disabled, false);
  assert.match($('ax-messages').textContent, /HTTP 503/);
  configure('');
  await nextTurn();
  assert.equal(w.getComputedStyle($('ax-form')).display, 'none');
}

check().then(() => console.log('PASS extension setup changes, stale status, repeated Enter and error recovery'))
  .catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => w.close());
