// Touch and offline smoke test. Only the app shell is served on loopback.
const { createServer } = require('node:http');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');

const files = {
  'index.html': 'text/html; charset=utf-8',
  'manifest.webmanifest': 'application/manifest+json',
  'icons/island-192.png': 'image/png',
  'icons/island-512.png': 'image/png',
  'sw.js': 'text/javascript'
};
const startServer = () => createServer(async (req, res) => {
  const path = req.url.split('?')[0].slice(1) || 'index.html';
  if (req.method !== 'GET' || !Object.hasOwn(files, path)) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': files[path] });
  res.end(await readFile(join(__dirname, '..', path)));
});

async function test(engine) {
  const chrome = engine === chromium;
  const options = chrome && process.env.CHROME_CHANNEL ? { channel: process.env.CHROME_CHANNEL } : {};
  const browser = await engine.launch(options);
  const server = startServer();
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    const context = await browser.newContext({
      hasTouch: true, isMobile: true, deviceScaleFactor: 2, viewport: { width: 390, height: 844 }
    });
    const page = await context.newPage();
    const errors = [];
    page.setDefaultTimeout(10000);
    page.on('pageerror', err => errors.push(err.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text().slice(0, 180)); });
    page.on('request', req => { if (req.method() !== 'GET') errors.push('Unexpected ' + req.method()); });
    await page.goto(url);
    await page.waitForSelector('#canvas:visible');
    await page.tap('#compare');
    assert.equal(await page.getAttribute('#compare', 'aria-pressed'), 'true');
    await page.tap('#compare');
    if (chrome) {
      const client = await context.newCDPSession(page);
      const box = await page.locator('#canvas').boundingBox();
      const x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height / 2);
      const touch = (type, touchPoints) => client.send('Input.dispatchTouchEvent', { type, touchPoints });
      await touch('touchStart', [{ x, y }]);
      await touch('touchMove', [{ x: x + 25, y: y + 10 }]);
      await touch('touchEnd', []);
      assert.ok(+await page.inputValue('#offsetX') > 0);
      const start = parseInt(await page.textContent('#zoom'));
      await touch('touchStart', [{ x: x - 28, y, id: 1 }, { x: x + 28, y, id: 2 }]);
      await touch('touchMove', [{ x: x - 56, y, id: 1 }, { x: x + 56, y, id: 2 }]);
      await touch('touchEnd', []);
      assert.ok(parseInt(await page.textContent('#zoom')) > start);
      await page.tap('#fit');
    }
    await page.fill('#watermarkText', '触控测试');
    await page.locator('#watermarkText').blur();
    await page.tap('[data-value=single]');
    await page.tap('[data-anchor="8"]');
    const sample = await page.locator('#sample').getAttribute('src');
    const image = {
      name: '多图切换和很长的文件名测试.webp',
      mimeType: 'image/webp',
      buffer: Buffer.from(sample.split(',')[1], 'base64')
    };
    await page.setInputFiles('#imageInput', [image, image]);
    await page.waitForSelector('#batch:visible');
    for (const [width, height] of [[280, 653], [320, 568], [390, 844], [844, 390], [720, 720],
                                    [768, 1024], [1024, 768], [1280, 800]]) {
      await page.setViewportSize({ width, height });
      await page.waitForFunction(() => document.querySelector('#canvas').getBoundingClientRect().width > 20);
      const overflow = await page.evaluate(() => [...document.querySelectorAll('body,header,aside,.stage,.settings')]
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.tagName + '.' + el.className));
      assert.deepEqual(overflow, [], engine.name() + ' overflow at ' + width + 'px ' + overflow);
      for (const selector of ['#remove', '#queue', '#compare', '#zoomIn', '#expand']) {
        const reachable = await page.locator(selector).evaluate(el => {
          const box = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        });
        assert.ok(reachable, engine.name() + ' ' + selector + ' not reachable at ' + width + 'px');
      }
      assert.equal(await page.inputValue('#watermarkText'), '触控测试');
      assert.equal(await page.getAttribute('[data-anchor="8"]', 'aria-pressed'), 'true');
      await page.tap('#exportBtn');
      await page.waitForSelector('#downloadBtn:visible');
      await page.tap('#close');
    }
    console.log(engine.name(), 'touch and rotation OK');
    await page.waitForFunction(() => !!navigator.serviceWorker?.controller);
    // Stop the origin itself, including open sockets, so the service worker
    // must handle the navigation without a network response.
    server.close();
    server.closeAllConnections();
    const response = await page.reload({ waitUntil: 'domcontentloaded' });
    assert.equal(response.status(), 200);
    await page.waitForSelector('#canvas:visible');
    assert.equal(await page.inputValue('#watermarkText'), '仅供内部使用');
    assert.deepEqual(errors, []);
    console.log(engine.name(), 'offline restart OK');
  } finally {
    if (server.listening) server.close();
    await browser.close();
  }
}
Promise.allSettled([test(chromium), test(webkit)]).then(results => {
  for (const result of results) {
    if (result.status === 'rejected') {
      console.error(result.reason);
      process.exitCode = 1;
    }
  }
});
