const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { test } = require('node:test');
const { chromium } = require('playwright');
const ColorUtils = require('../accessibility-inspector/utils/color-utils.js');

test('extension popup and populated report have no automatic WCAG AA violations', async () => {
  const extension = path.resolve('accessibility-inspector');
  const context = await chromium.launchPersistentContext('', {
    channel: process.env.EXTENSION_TEST_CHANNEL || 'chromium', headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension]
  });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
    const origin = 'chrome-extension://' + new URL(worker.url()).hostname;
    await worker.evaluate(async () => chrome.storage.local.set({ currentReport: {
      url: 'https://example.test/', timestamp: '2026-12-02T00:00:00.000Z',
      summary: { total: 2, errors: 1, warnings: 1 }, issues: [
        { type: 'error', category: 'images', message: 'Отсутствует альтернативный текст', element: '<img src="example.png">', selector: 'img', details: { criterion: '1.1.1' } },
        { type: 'warning', category: 'contrast', message: 'Требуется ручная проверка', element: '<p>Текст</p>', selector: 'p', details: { criterion: '1.4.3' } }
      ]
    } }));
    for (const file of ['popup.html', 'report-popup.html']) {
      const page = await context.newPage();
      await page.goto(origin + '/popup/' + file);
      if (file === 'report-popup.html') {
        await page.locator('.issues__list__details').first().waitFor();
        await page.locator('details').evaluateAll(elements => elements.forEach(element => { element.open = true; }));
        await page.locator('#downloadAsFormat').focus();
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement).outlineWidth), '3px');
      } else {
        await page.locator('details').evaluate(element => { element.open = true; });
        const colors = await page.evaluate(() => {
          const root = getComputedStyle(document.documentElement);
          const pairs = ['--primary', '--primary-press'].map(name => [root.getPropertyValue(name).trim(), '#ffffff']);
          const status = document.getElementById('status');
          for (const state of ['loading', 'success', 'error']) {
            status.className = 'status ' + state;
            const style = getComputedStyle(status);
            pairs.push([style.color, style.backgroundColor]);
          }
          status.className = 'status';
          return pairs;
        });
        for (const [foreground, background] of colors) assert.ok(ColorUtils.calculateContrastRatio(foreground, background) >= 4.5, foreground);
        await page.locator('#url-input').focus();
        await page.keyboard.press('Tab');
        const focus = await page.evaluate(() => ({
          id: document.activeElement.id,
          outline: getComputedStyle(document.activeElement).outlineStyle,
          width: getComputedStyle(document.activeElement).outlineWidth
        }));
        assert.equal(focus.id, 'format-select');
        assert.equal(focus.outline, 'solid');
        assert.equal(focus.width, '3px');
        await page.setViewportSize({ width: 320, height: 900 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
      await page.addScriptTag({ url: origin + '/vendor/axe.min.js' });
      const failures = await page.evaluate(async () => {
        const result = await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] } });
        return result.violations.map(rule => ({ rule: rule.id, nodes: rule.nodes.map(node => ({ target: node.target, summary: node.failureSummary })) }));
      });
      assert.deepEqual(failures, [], file + ': ' + JSON.stringify(failures));
      await page.close();
    }
  } finally { await context.close(); }
});

test('popup serializes selected formats, blocks duplicate starts and opens only the latest report once', async () => {
  const extension = path.resolve('accessibility-inspector');
  const context = await chromium.launchPersistentContext('', {
    channel: process.env.EXTENSION_TEST_CHANNEL || 'chromium', headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension]
  });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
    const origin = 'chrome-extension://' + new URL(worker.url()).hostname;
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/popup/popup.html');
    await page.evaluate(() => {
      window.requests = []; window.openedReports = [];
      chrome.runtime.sendMessage = (request, callback) => window.requests.push({ request, callback });
      chrome.windows.create = async options => { window.openedReports.push(options); };
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedReport = text; } } });
      window.finishReport = label => {
        const data = { url: 'https://example.test/' + label, timestamp: '2026-12-02T00:00:00Z', summary: { total: 1, errors: 1, warnings: 0 },
          issues: [{ type: 'error', category: 'images', message: label, element: '<img src="example.png">', details: { criterion: '1.1.1' } }] };
        const pending = window.requests.at(-1);
        pending.callback({ data, report: new ReportGenerator().generate(data, pending.request.format), format: pending.request.format });
      };
    });
    await page.locator('#url-input').fill('https://example.test/');
    await page.locator('#format-select').selectOption('html');
    await page.locator('#check-btn').click();
    await page.locator('#url-input').press('Enter');
    assert.equal(await page.evaluate(() => window.requests.length), 1);
    await page.evaluate(() => window.finishReport('first'));
    await page.locator('#format-select').selectOption('json');
    const downloadPromise = page.waitForEvent('download');
    await page.locator('#download-btn').click();
    const download = await downloadPromise;
    const data = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
    assert.equal(data.issues[0].message, 'first');
    await page.locator('#format-select').selectOption('text');
    await page.locator('#copy-btn').click();
    assert.ok((await page.evaluate(() => window.copiedReport)).includes('<img src="example.png">'));
    await page.locator('#check-btn').click();
    await page.evaluate(() => window.finishReport('second'));
    await page.locator('#open-report').click();
    await page.waitForFunction(() => window.openedReports.length === 1);
    assert.equal(await page.evaluate(() => window.openedReports.length), 1);
    assert.equal(await page.evaluate(() => window.openedReports[0].url), origin + '/popup/report-popup.html');
    const saved = await worker.evaluate(async () => (await chrome.storage.local.get('currentReport')).currentReport);
    assert.equal(saved.issues[0].message, 'second');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('report preview treats malicious metadata and Markdown as data and handles missing storage', async () => {
  const extension = path.resolve('accessibility-inspector');
  const context = await chromium.launchPersistentContext('', {
    channel: process.env.EXTENSION_TEST_CHANNEL || 'chromium', headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension]
  });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
    const origin = 'chrome-extension://' + new URL(worker.url()).hostname;
    const errors = [];
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/popup/report-popup.html');
    await page.waitForFunction(() => document.getElementById('downloadAsFormat').disabled);
    await worker.evaluate(async () => chrome.storage.local.set({ currentReport: {
      url: 'javascript:alert(1)', summary: { total: 1, errors: 1, warnings: 0 },
      issues: [{ type: 'error', category: '<img id="injected-category" src="https://bad.test/">',
        message: '<iframe src="https://bad.test/"></iframe> ![image](https://bad.test/image)', element: '<button>```</button>',
        guideLinks: [{ title: 'Unsafe', url: 'javascript:alert(1)' }] }]
    } }));
    const network = [];
    page.on('request', request => { if (request.url().startsWith('https://bad.test')) network.push(request.url()); });
    await page.reload();
    await page.locator('.issues__list__details').first().waitFor();
    assert.equal(await page.locator('#injected-category').count(), 0);
    assert.equal(await page.locator('a[href^="javascript:"]').count(), 0);
    await page.evaluate(() => renderMarkdownPreview(document.getElementById('report--content--markdown--preview'), '<img src="https://bad.test/x" onerror="window.injected=true"><script>window.injected=true</script>\n[Bad](javascript:alert(1))\n[Good](https://example.test/)'));
    assert.equal(await page.locator('#report--content--markdown--preview img, #report--content--markdown--preview script, #report--content--markdown--preview a[href^="javascript:"]').count(), 0);
    assert.equal(await page.evaluate(() => window.injected), undefined);
    assert.deepEqual(network, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
