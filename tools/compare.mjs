// Runs tools/compare/index.html in headless Chrome and prints the results as Markdown tables (the ones in docs/specification.md):
// Kiseki next to other open-source chart libraries, on the same data and the same steps.
//
//   node tools/compare.mjs           # up to 1 million points
//   node tools/compare.mjs quick     # up to 100 thousand
//
// The page fetches the other libraries from the jsDelivr CDN at pinned versions, so this needs a network connection
// as well as a local Chrome or Chromium (set CHROME if it is elsewhere). It is the only tool here that runs code from
// elsewhere, and nothing it fetches is kept. See tools/compare/compare.js for what is measured and how.
import { openPage, withChrome } from './chrome.mjs';

const PORT = 5199;
const preset = process.argv[2] ?? 'full';

const ms = (v) => (v < 100 ? v.toFixed(1) : v.toFixed(0));
const pair = (r) => (r.skipped ? '—' : `${ms(r.median)} / ${ms(r.p95)}`);
const count = new Intl.NumberFormat('en-US');

await withChrome(PORT, async (cdp, base) => {
  const page = await openPage(cdp, base, { width: 1132, height: 1200, scale: 2, userAgent: 'kiseki-bench' });
  await page.goto('/tools/compare/index.html');
  await page.until('typeof window.runCompare === "function"');
  const results = await page.eval(`window.runCompare(${JSON.stringify(preset)})`);
  const env = await page.eval('window.compareEnvironment()');
  const version = (await cdp.send('Browser.getVersion')).product;

  const notes = [];
  for (const group of results) {
    console.log(`\n**${group.kind === 'line' ? 'Line' : 'Candles'}, ${count.format(group.n)} points**\n`);
    console.log('| Library | Load (ms) | Zoomed out | Panning | Live tick |');
    console.log('|---|--:|--:|--:|--:|');
    for (const row of group.rows) {
      const name = `${row.name}${row.id === 'kiseki' ? '' : ` ${row.version}`}`;
      if (row.error) {
        console.log(`| ${name} | — | — | — | — |`);
        notes.push(`${name}, ${count.format(group.n)} ${group.kind}: ${row.error}`);
        continue;
      }
      console.log(`| ${name} | ${ms(row.load)} | ${pair(row.zoomedOut)} | ${pair(row.panning)} | ${pair(row.live)} |`);
      for (const [what, r] of [['zoomed out', row.zoomedOut], ['panning', row.panning]]) {
        if (r.skipped) notes.push(`${name}, ${count.format(group.n)} ${group.kind}, ${what}: ${r.skipped}`);
      }
    }
  }
  if (notes.length) console.log(`\n${notes.map((n) => `- ${n}`).join('\n')}`);
  console.log(`\nms per step, median / 95th percentile. ${version}, headless, chart ${env.stage[0]}×${env.stage[1]} CSS px at devicePixelRatio ${env.devicePixelRatio}, ${env.cores ?? '?'} logical cores.`);
  await page.close();
});
