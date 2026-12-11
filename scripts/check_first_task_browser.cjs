// Open the same file a new user can double-click before installing Apex.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const {pathToFileURL} = require('node:url');
const {chromium} = require('playwright');

async function main() {
  const browser = await chromium.launch({executablePath: process.env.APEX_BROWSER_EXECUTABLE});
  let server;
  try {
    const hosted = process.argv.includes('--served');
    const page = await browser.newPage({offline: !hosted, viewport: {width: 320, height: 720}});
    const entry = path.resolve(__dirname, '../dashboard/static/first-task.html');
    let url = pathToFileURL(entry).href;
    let origin;
    if (hosted) {
      const assets = new Map(Object.entries({
        'first-task.html': 'text/html', 'first-task.js': 'text/javascript',
        'first-task.css': 'text/css', 'icons/apex-refined.svg': 'image/svg+xml'
      }));
      server = http.createServer(async (req, res) => {
        const name = req.url.slice('/static/'.length);
        if (!assets.has(name)) return res.writeHead(404).end();
        try {
          const data = await fs.readFile(path.join(path.dirname(entry), name));
          res.writeHead(200, {'Content-Type': assets.get(name)}).end(data);
        } catch {
          res.writeHead(500).end();
        }
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      origin = 'http://127.0.0.1:' + server.address().port;
      url = origin + '/static/first-task.html';
    }
    const unexpected = [];
    page.on('pageerror', error => unexpected.push(error.message));
    page.on('request', request => {
      if (/^https?:/.test(request.url()) && new URL(request.url()).origin !== origin) unexpected.push(request.url());
    });
    await page.goto(url);
    await page.context().setOffline(true);
    assert.equal(await page.locator('#next').textContent(), hosted ? 'Open Work' : 'First task guide');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    for (const key of ['release', 'meeting', 'decision']) {
      await page.locator('#sample').selectOption(key);
      assert.match(await page.locator('#summary').innerText(), /Attempt 1 · 1 of 2/);
      const original = await page.locator('#draft').inputValue();
      await page.locator('#example').click();
      const revision = await page.locator('#draft').inputValue();
      assert.ok(revision.startsWith(original));
      await page.locator('#check').click();
      assert.match(await page.locator('#summary').innerText(), /Attempt 2 · 2 of 2/);
      assert.match(await page.locator('#checks').innerText(), /Result unchanged[\s\S]+Failed → Passed/);
      assert.ok(await page.locator('#example').isDisabled());
      await page.locator('#attempt').selectOption('0');
      assert.equal(await page.locator('#snapshot').textContent(), original);
      assert.equal(await page.locator('#draft').inputValue(), revision);
      const downloadEvent = page.waitForEvent('download');
      await page.locator('#download').click();
      const download = await downloadEvent;
      assert.equal(download.suggestedFilename(), await page.locator('#filename').innerText());
      assert.equal(await fs.readFile(await download.path(), 'utf8'), original);
    }
    await page.locator('#sample').selectOption('release');
    assert.equal(await page.locator('#attempt option').count(), 2);
    await page.locator('#attempt').selectOption('1');
    if (process.env.APEX_FIRST_TASK_SCREENSHOT) {
      await page.setViewportSize({width: 1060, height: 770});
      await page.screenshot({path: process.env.APEX_FIRST_TASK_SCREENSHOT, fullPage: true});
    }
    await page.locator('#draft').fill('');
    await page.locator('#check').click();
    assert.match(await page.locator('#summary').innerText(), /Attempt 3 · 0 of 2/);
    await page.locator('#draft').fill('é');
    await page.locator('#check').click();
    assert.match(await page.locator('#checks').innerText(), /2 bytes/);
    if (hosted) await page.context().setOffline(false);
    await page.reload();
    assert.equal(await page.locator('#attempt option').count(), 1);
    assert.deepEqual(unexpected, []);
    console.log('Passed offline onboarding, three templates, retry history, downloads and mobile width.');
  } finally {
    await browser.close();
    if (server) await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
