// Run against the checked-out dashboard assets with Playwright and Chromium.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

const assets = path.join(__dirname, '..', 'dashboard', 'static');
const origin = 'http://apex.test';
const contentTypes = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };

async function check(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
  try {
    let telemetryAvailable = false;
    let submissions = 0;
    const responses = {
      '/api/status': { model: 'test-model', agent_ready: false, tools_count: 0, uptime_s: 60 },
      '/api/telemetry/sessions': [{ id: 17, started_at: 100, summary: 'Recorded session' }],
      '/api/replay/17': { turns: [{ ts: 101, role: 'assistant', content: 'Recorded answer' }], usage: [] },
      '/api/relay/activity': { state: 'off', pushed_at: 0, deliveries: [], since_visit: null },
      '/api/constellation/roster': { planets: [] },
    };
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/telemetry') {
        return telemetryAvailable ? route.fulfill({ json: { total_calls: 0, total_cost_usd: 0 } })
          : route.fulfill({ status: 503, body: 'Unavailable' });
      }
      if (url.pathname === '/api/constellation') {
        assert.equal(route.request().postDataJSON().question, 'Review this task');
        submissions++;
        return route.fulfill({ json: { final_answer: 'Council test reply' } });
      }
      if (url.pathname.startsWith('/api/')) return route.fulfill({ json: responses[url.pathname] || [] });
      const file = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/static\//, '');
      try {
        return await route.fulfill({ body: await fs.readFile(path.join(assets, file)),
          contentType: contentTypes[path.extname(file)] || 'application/octet-stream' });
      } catch {
        return route.fulfill({ status: 404, body: '' });
      }
    });

    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#hud-cost').textContent === 'Unavailable');
    assert.match(await page.locator('#hud-systems').textContent(), /Agent offline · 0 tools/);
    await page.locator('.command-activity > summary').click();
    await page.selectOption('#command-session', '17');
    await page.locator('#command-timeline summary').click();
    assert(await page.getByText('Recorded answer', { exact: true }).isVisible());
    await page.click('#command-replay-close');
    assert(await page.locator('#command-replay').isHidden());
    telemetryAvailable = true;
    await page.click('#command-refresh');
    await page.waitForFunction(() => document.querySelector('#hud-calls').textContent === '0');
    await page.fill('#cst-quickask input', 'Review this task');
    await page.locator('#cst-quickask button').click();
    await page.getByText('Council test reply', { exact: true }).waitFor();
    assert.equal(submissions, 1);
    console.log(`PASS Command overview and replay at ${width}px`);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  try {
    for (const width of [1440, 390]) await check(browser, width);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
