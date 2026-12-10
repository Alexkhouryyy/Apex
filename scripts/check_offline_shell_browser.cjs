const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const {chromium} = require('playwright');

const assets = path.join(__dirname, '../dashboard/static');
const pages = {'/': 'index.html', '/apps': 'apps.html', '/home': 'home.html'};
const mime = {'.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css'};

async function check() {
  let attempts = 0;
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://localhost');
    res.setHeader('Cache-Control', 'no-store');
    if (pathname === '/probe') {
      res.setHeader('Content-Type', 'text/html');
      return res.end('<!doctype html><title>Shell test</title>');
    }
    if (pathname === '/static/recover.css') {
      res.statusCode = ++attempts === 1 ? 503 : 200;
      return res.end('retry');
    }
    const file = pages[pathname] || pathname.replace(/^\/(?:static\/)?/, '');
    try {
      const body = await fs.readFile(path.join(assets, file));
      res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({executablePath: process.env.CHROMIUM_EXECUTABLE});
    const context = await browser.newContext();
    const page = await context.newPage();
    const origin = 'http://127.0.0.1:' + server.address().port;
    await page.goto(origin + '/probe');
    await page.evaluate(async () => {
      await caches.open('sibling-app');
      await caches.open('apex-shell-v1');
      await navigator.serviceWorker.register('/sw.js');
    });
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    const keys = await page.evaluate(() => caches.keys());
    assert(keys.includes('sibling-app'));
    assert(!keys.includes('apex-shell-v1'));
    const statuses = await page.evaluate(async () => {
      const codes = [];
      for (let n = 0; n < 2; n++) codes.push((await fetch('/static/recover.css')).status);
      return codes;
    });
    assert.deepEqual(statuses, [503, 200]);
    await page.waitForFunction(async () => (await caches.match('/static/recover.css'))?.status === 200);
    assert.equal(await page.evaluate(async () => (await fetch('/static/recover.css')).status), 200);
    assert.equal(attempts, 2);

    await context.setOffline(true);
    for (const route of Object.keys(pages)) {
      const missing = await page.evaluate(async route => {
        const html = await (await caches.match(route)).text();
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const refs = [...doc.querySelectorAll('script[src], link[href]')]
          .map(node => node.getAttribute('src') || node.getAttribute('href'))
          .filter(url => url.startsWith('/'));
        return (await Promise.all(refs.map(async url => {
          try { if ((await fetch(url)).ok) return null; } catch {}
          return url;
        }))).filter(Boolean);
      }, route);
      assert.deepEqual(missing, [], route + ' offline assets');
    }
    const response = await page.goto(origin + '/apps', {waitUntil: 'domcontentloaded'});
    assert.equal(response.status(), 200);
    assert.equal(await page.title(), 'Apps · Apex');
    console.log('PASS offline navigation, complete first-install assets, cache isolation and transient errors');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

check().catch(error => { console.error(error); process.exitCode = 1; });
