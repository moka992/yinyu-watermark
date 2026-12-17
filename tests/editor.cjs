// Run with Node and Playwright. Generates all test images locally.
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const playwright = require('playwright');

const url = process.env.TEST_URL || pathToFileURL(join(__dirname, '..', 'index.html')).href;
const sizes = [
  [280, 653], [320, 568], [360, 800], [390, 844], [430, 932], [512, 360],
  [568, 320], [640, 360], [844, 390], [720, 720], [674, 842], [768, 1024],
  [820, 1180], [1024, 768], [1280, 800], [1366, 768], [1440, 900],
  [1920, 1080], [2560, 1080], [1080, 1920], [3440, 1440], [3840, 2160]
];

async function imageFile(page, name, width, height, color) {
  const data = await page.evaluate(({ width, height, color }) => {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    const ctx = c.getContext('2d');
    if (color) {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, width, height);
    }
    return c.toDataURL().split(',')[1];
  }, { width, height, color });
  return { name, mimeType: 'image/png', buffer: Buffer.from(data, 'base64') };
}

async function snapshot(page) {
  return page.evaluate(() => {
    const canvas = document.getElementById('canvas');
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let sum = 0;
    for (let i = 0; i < pixels.length; i += 4) sum += pixels[i] + pixels[i + 3];
    return sum;
  });
}

async function download(page, format, batch = false) {
  await page.click('#exportBtn');
  await page.click('#format [data-value="' + format + '"]');
  if (batch) await page.click('#scope [data-value=all]');
  const [file] = await Promise.all([page.waitForEvent('download'), page.click('#downloadBtn')]);
  const bytes = await readFile(await file.path());
  if (process.env.TEST_OUTPUT) await file.saveAs(join(process.env.TEST_OUTPUT, file.suggestedFilename()));
  assert.equal(await file.failure(), null);
  assert.ok(bytes.length > 80);
  return bytes;
}

async function inspect(page, bytes, format) {
  return page.evaluate(async url => {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const rgba = ctx.getImageData(0, 0, c.width, c.height).data;
    let red = 0, transparent = 0, ink = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i] > 220 && rgba[i + 1] < 40 && rgba[i + 3] > 0) red++;
      if (!rgba[i + 3]) transparent++;
      if (rgba[i] < 250 && rgba[i + 3] > 0) ink++;
    }
    return { size: [c.width, c.height], red, transparent, ink };
  }, 'data:image/' + format + ';base64,' + bytes.toString('base64'));
}

async function test(engine) {
  const options = engine === 'chromium' && process.env.CHROME_CHANNEL ? { channel: process.env.CHROME_CHANNEL } : {};
  const browser = await playwright[engine].launch(options);
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
    const errors = [];
    page.setDefaultTimeout(8000);
    page.on('pageerror', err => errors.push(err.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text().slice(0, 180)); });
    if (url.startsWith('file:')) {
      page.on('request', request => {
        if (/^https?:/.test(request.url())) errors.push('Unexpected request ' + request.url());
      });
    }
    const settle = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))));
    const click = async selector => { await page.click(selector); await settle(); };
    const value = id => page.inputValue('#' + id);
    await page.goto(url);
    await page.waitForSelector('#canvas:visible');
    await settle();
    const first = await snapshot(page);
    await click('#compare');
    assert.equal(await page.getAttribute('#compare', 'aria-pressed'), 'true');
    const original = await snapshot(page);
    assert.ok(first > original, 'compare must show original photo');
    await click('#compare');
    assert.equal(await page.getAttribute('#compare', 'aria-pressed'), 'false');
    // Repeated readbacks may switch a browser between GPU and software rendering.
    assert.ok(await snapshot(page) > original, 'compare must restore the watermark');
    await page.fill('#watermarkText', '试用图片\nCONFIDENTIAL');
    await page.fill('#colorText', '#ab1');
    await page.locator('#colorText').blur();
    assert.equal(await value('color'), '#aabb11');
    await click('#undo');
    assert.equal(await value('color'), '#ffffff');
    await click('#redo');
    assert.equal(await value('color'), '#aabb11');

    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await settle();
      const result = await page.evaluate(() => {
        const issues = [];
        for (const selector of ['body', 'header', 'aside', '.stage', '.settings']) {
          const el = document.querySelector(selector);
          if (el.scrollWidth > el.clientWidth + 1) issues.push(selector + ' overflow ' + el.scrollWidth + '/' + el.clientWidth);
        }
        for (const selector of ['#addBtn', '#exportBtn', '#canvas', '#compare', '#expand']) {
          const r = document.querySelector(selector).getBoundingClientRect();
          if (!r.width || !r.height || r.x < -1 || r.right > innerWidth + 1 || r.y < -1 || r.bottom > innerHeight + 1) {
            issues.push(selector + ' ' + JSON.stringify(r));
          }
        }
        return issues;
      });
      assert.deepEqual(result, [], engine + ' ' + width + 'x' + height + ': ' + result.join(', '));
      assert.equal(await value('watermarkText'), '试用图片\nCONFIDENTIAL');
    }
    console.log(engine, 'responsive layouts OK', sizes.length);
    await page.setViewportSize({ width: 1280, height: 800 });
    await click('#resetBtn');
    assert.equal(await value('watermarkText'), '仅供内部使用');
    const box = await page.locator('#canvas').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 22, box.y + box.height / 2 + 12, { steps: 3 });
    await page.mouse.up();
    assert.ok(Number(await value('offsetX')) > 0);
    await click('#undo');
    assert.equal(await value('offsetX'), '0');
    const zoom = await page.textContent('#zoom');
    await click('#zoomIn');
    assert.notEqual(await page.textContent('#zoom'), zoom);
    await click('#fit');
    assert.equal(await page.textContent('#zoom'), zoom);
    await click('#expand');
    assert.equal(await page.isVisible('aside'), false);
    await page.keyboard.press('Escape');
    assert.equal(await page.isVisible('aside'), true);

    const white = await imageFile(page, '合同.png', 1024, 640, 'white');
    const clear = await imageFile(page, '合同.png', 320, 512);
    const stamp = await imageFile(page, 'mark.png', 80, 40, 'red');
    await page.setInputFiles('#imageInput', [white, clear]);
    await page.waitForSelector('#batch:visible');
    assert.equal(await value('color'), '#15191e');
    assert.equal(await value('fontSize'), '20');
    await page.fill('#opacityValue', '53');
    await click('[data-value=grid]');
    const png = await download(page, 'png');
    const info = await inspect(page, png, 'png');
    assert.deepEqual(info.size, [1024, 640]);
    assert.ok(info.ink > 1000, 'watermark missing from white image');
    await click('#next');
    await page.waitForFunction(() => document.querySelector('#imageMeta').textContent === '320 × 512 px');
    assert.equal(await value('fontSize'), '10');
    await click('[data-value=logo]');
    await page.setInputFiles('#logoInput', stamp);
    await page.waitForSelector('#logoPreview:visible');
    await click('[data-value=single]');
    await click('[data-anchor="8"]');
    await page.fill('#opacityValue', '100');
    await page.fill('#rotationValue', '0');
    const transparent = await inspect(page, await download(page, 'png'), 'png');
    assert.deepEqual(transparent.size, [320, 512]);
    assert.ok(transparent.transparent > 100000 && transparent.red > 1000);
    const jpg = await download(page, 'jpeg');
    assert.equal(jpg.readUInt16BE(0), 0xffd8);
    const jpeg = await inspect(page, jpg, 'jpeg');
    assert.equal(jpeg.transparent, 0);
    assert.ok(jpeg.red > 1000);
    if (!await page.locator('[data-value=webp]').evaluate(el => el.hidden)) {
      const webp = await download(page, 'webp');
      assert.equal(webp.toString('ascii', 8, 12), 'WEBP');
      assert.ok((await inspect(page, webp, 'webp')).transparent > 100000);
    }
    const zip = await download(page, 'png', true);
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    assert.equal(zip.readUInt16LE(zip.length - 12), 2);
    assert.ok(zip.includes(Buffer.from('01-合同-watermark.png')));
    assert.ok(zip.includes(Buffer.from('02-合同-watermark.png')));
    await click('#remove');
    await page.waitForSelector('#removeOne:visible');
    await click('#removeOne');
    await page.waitForSelector('#sampleTag:visible');
    await page.setInputFiles('#imageInput', { name: 'invalid.png', mimeType: 'image/png', buffer: Buffer.from('bad format') });
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('无法读取'));
    assert.equal(await page.isVisible('#sampleTag'), true);
    assert.deepEqual(errors, []);
    console.log(engine, 'editing, downloads, transparency, ZIP and invalid files OK');
  } finally {
    await browser.close();
  }
}

(async () => {
  const engines = process.argv.slice(2);
  const results = await Promise.allSettled((engines.length ? engines : ['chromium']).map(test));
  results.forEach((result, i) => {
    if (result.status === 'rejected') {
      console.error(engines[i] || 'chromium', result.reason);
      process.exitCode = 1;
    }
  });
})().catch(error => { console.error(error); process.exitCode = 1; });
