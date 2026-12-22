// Captures the sixteen gallery shots, eight scenes with and without their twist, and fails on any console or page error.
// Usage: npm run build && npm run preview, then in another shell: npm run capture
//        node scripts/capture.mjs --only=ferro,velata-twist --wait=4000 --out=/tmp/x --url=http://localhost:4317/ --dpr=1 --ui=0
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

// In the order of the switcher, which is also ?demo=1 to ?demo=8
const SCENES = ['ferro', 'rime', 'calibre', 'spectra', 'medusa', 'nocturne', 'velata', 'sansui'];

const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const base = arg('url', 'http://localhost:4173/');
const out = arg('out', '/tmp/scenes-max-p3-shots');
const wait = Number(arg('wait', 4500));
const dpr = Number(arg('dpr', 2));
const only = arg('only', '').split(',').filter(Boolean);
const extra = arg('query', '');

await mkdir(out, { recursive: true });
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-webgl'],
});
let bad = 0;
let shots = 0;
for (const [i, slug] of SCENES.entries()) {
  for (const twist of [false, true]) {
    const name = twist ? `${slug}-twist` : slug;
    if (only.length && !only.includes(name)) continue;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: dpr });
    const issues = [];
    page.on('console', (m) => ['error', 'warning'].includes(m.type()) && issues.push(`${m.type()}: ${m.text().slice(0, 1800)}`));
    page.on('pageerror', (e) => issues.push(`pageerror: ${e.stack ?? e.message}`));
    await page.goto(`${base}?scene=${slug}${twist ? '&twist=1' : ''}&q=1${extra}`);
    try {
      await page.waitForFunction((n) => document.documentElement.dataset.ready === n, String(i + 1), { timeout: 30000 });
    } catch {
      issues.push('scene never became ready');
    }
    if (arg('ui', '1') === '0') await page.addStyleTag({ content: '#ui{display:none}' });
    await page.waitForTimeout(wait);
    const file = `${out}/${String(i + 1).padStart(2, '0')}-${name}.png`;
    await page.screenshot({ path: file });
    shots++;
    const gpu = await page.evaluate(() => {
      const g = document.createElement('canvas').getContext('webgl2');
      const e = g?.getExtension('WEBGL_debug_renderer_info');
      return e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'unknown';
    });
    console.log(`${issues.length ? 'FAIL' : 'ok  '} ${file}  (${gpu})`);
    issues.forEach((issue) => console.log(`     ${issue}`));
    bad += issues.length;
    await page.close();
  }
}
await browser.close();
console.log(bad ? `${bad} issue(s) in ${shots} shots` : `${shots} shots. No console errors, warnings or page errors.`);
process.exit(bad ? 1 : 0);
