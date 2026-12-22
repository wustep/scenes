// Captures the twelve gallery shots, six scenes with and without their twist, and fails on any console or page error.
// Usage: npm run build && npm run preview, then in another shell: npm run capture
//        node scripts/capture.mjs --only=1-twist,6-default --wait=4000 --out=/tmp/x --url=http://localhost:4317/ --dpr=1 --ui=0
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const base = arg('url', 'http://localhost:4173/');
const out = arg('out', '/tmp/scenes-shots');
const wait = Number(arg('wait', 4500));
const dpr = Number(arg('dpr', 2));
const only = arg('only', '')?.split(',').filter(Boolean);
const extra = arg('query', '');

await mkdir(out, { recursive: true });
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-webgl'],
});
let bad = 0;
let shots = 0;
for (const demo of [1, 2, 3, 4, 5, 6]) {
  for (const mode of ['default', 'twist']) {
    if (only.length && !only.includes(`${demo}-${mode}`)) continue;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: dpr });
    const issues = [];
    page.on('console', (m) => ['error', 'warning'].includes(m.type()) && issues.push(`${m.type()}: ${m.text().slice(0, 1800)}`));
    page.on('pageerror', (e) => issues.push(`pageerror: ${e.stack ?? e.message}`));
    await page.goto(`${base}?demo=${demo}${mode === 'twist' ? '&twist=1' : ''}&q=1${extra}`);
    try {
      await page.waitForFunction((d) => document.documentElement.dataset.ready === String(d), demo, { timeout: 30000 });
    } catch {
      issues.push('scene never became ready');
    }
    if (arg('ui', '1') === '0') await page.addStyleTag({ content: '#ui{display:none}' });
    await page.waitForTimeout(wait);
    const file = `${out}/demo${demo}-${mode}.png`;
    await page.screenshot({ path: file });
    shots++;
    const gpu = await page.evaluate(() => {
      const g = document.createElement('canvas').getContext('webgl2');
      const e = g?.getExtension('WEBGL_debug_renderer_info');
      return e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'unknown';
    });
    console.log(`${issues.length ? 'FAIL' : 'ok  '} ${file}  (${gpu})`);
    issues.forEach((i) => console.log(`     ${i}`));
    bad += issues.length;
    await page.close();
  }
}
await browser.close();
console.log(bad ? `${bad} issue(s) in ${shots} shots` : `${shots} shots. No console errors, warnings or page errors.`);
process.exit(bad ? 1 : 0);
