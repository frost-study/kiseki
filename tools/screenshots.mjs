// Regenerates the screenshots in docs/ (shown in the README and the specification) at twice the CSS pixel size, so they
// stay sharp on high-density screens.
//
//   node tools/screenshots.mjs            # all of them
//   node tools/screenshots.mjs trades     # only the ones whose name contains "trades"
//
// It needs a local Chrome or Chromium (set CHROME to its path if it is not in the usual place) and nothing else: the page is
// served by tools/serve.mjs and driven over the DevTools protocol (see tools/chrome.mjs). Every run uses a fresh browser
// profile, English, the light theme and a fixed clock-independent layout, so saved settings never leak into the images.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openPage as open, root, sleep, withChrome } from './chrome.mjs';

const SCALE = 2;
const PORT = 5199;
let BASE = '';

async function openPage(cdp, { width, height }) {
  // reduced motion: the price ribbon then lies still instead of being caught mid-scroll
  const page = await open(cdp, BASE, { width, height, scale: SCALE, reducedMotion: true, userAgent: 'kiseki-screenshots' });
  /** A PNG of `clip` (CSS px; the whole viewport when omitted), at SCALE. */
  page.shot = async (file, clip) => {
    await sleep(300); // two frames of rendering after the last change, with room to spare
    const params = { format: 'png', captureBeyondViewport: false };
    if (clip) params.clip = { ...clip, scale: 1 };
    const { data } = await page.send('Page.captureScreenshot', params);
    await writeFile(join(root, 'docs', file), Buffer.from(data, 'base64'));
    console.log(`docs/${file}`);
  };
  return page;
}

const SHOTS = {
  /** The demo: 4-hour candles, Bollinger Bands, an EMA, volume and MACD, a trend line, a measurement and the crosshair. */
  async chart(cdp) {
    const page = await openPage(cdp, { width: 1200, height: 750 });
    await page.goto('/?lang=en&symbol=MYTH/USD&tf=4h');
    await page.until('window.kiseki?.chart?.data?.length > 100');
    await page.eval(`(() => {
      const k = window.kiseki;
      k.pauseSaving(true);
      k.setLive(false);
      const c = k.chart;
      for (const ind of [...c.indicators]) c.removeIndicator(ind);
      c.addIndicator('volume');
      c.addIndicator('bb');
      c.addIndicator('ema', { length: 50 });
      c.addIndicator('macd');
      c.showLastBars(130);
      const d = c.data;
      const n = d.length;
      const at = (i, col) => ({ t: d.time[n - i], p: d[col][n - i] });
      c.drawings.restore([
        { tool: 'trend', points: [at(120, 'high'), at(46, 'high')] },
        { tool: 'measure', points: [at(28, 'high'), at(6, 'low')] },
      ]);
      return true;
    })()`);
    // the crosshair on a bar about two thirds of the way along
    const pos = await page.eval(`(() => {
      const { chart: c, root } = window.kiseki;
      const r = root.querySelector('canvas').getBoundingClientRect();
      const x = c.timeScale.x(c.data.length - 52);
      return { x: r.left + x, y: r.top + r.height * 0.33 };
    })()`);
    await page.mouse(pos.x, pos.y);
    await page.shot('chart.png');
    await page.close();
  },

  /** The top of the widget gallery: the price ribbon and the price cards. */
  async widgets(cdp) {
    // tall enough that the whole clip lies inside the viewport (anything past it would come out blank)
    const page = await openPage(cdp, { width: 1000, height: 2400 });
    await page.goto('/widgets.html');
    await page.until(`[...document.querySelectorAll('kiseki-price-card')].length > 0`);
    await sleep(1500); // history for every card, and their first frame
    const clip = await page.eval(`(() => {
      // only the widgets themselves: the settings and code panels are left out
      for (const p of document.querySelectorAll('.panel')) p.style.display = 'none';
      const heads = [...document.querySelectorAll('h2')];
      const ribbon = heads.find((h) => /ribbon/i.test(h.textContent)).closest('section');
      const cards = heads.find((h) => /price card/i.test(h.textContent)).closest('section');
      const a = ribbon.getBoundingClientRect();
      const b = cards.getBoundingClientRect();
      const left = document.querySelector('.wrap').getBoundingClientRect().left;
      return { x: left, y: a.top - 6, width: document.querySelector('.wrap').clientWidth, height: b.bottom - a.top + 12 };
    })()`);
    await page.shot('widgets.png', clip);
    await page.close();
  },

  /** Order flow on the demo's equity at its last close: a footprint of 1-minute bars, then the liquidity heatmap of 1-second bars. */
  async orderflow(cdp) {
    const page = await openPage(cdp, { width: 1000, height: 560 });
    await page.goto('/?lang=en&symbol=FABLE&tf=1m&claude=0');
    await page.until('window.kiseki?.chart?.data?.length > 100');
    await page.eval(`(() => {
      const k = window.kiseki;
      k.pauseSaving(true);
      k.setLive(false);
      const c = k.chart;
      for (const ind of [...c.indicators]) c.removeIndicator(ind);
      c.addIndicator('volume');
      return true;
    })()`);
    await sleep(1000); // leaving live reloads the bars, which resets the zoom
    await page.eval(`(() => {
      const k = window.kiseki;
      const c = k.chart;
      k.setType('footprint');
      c.animateView({ barSpacing: 100, rightIndex: c.data.length + 0.5 }, 0);
      return true;
    })()`);
    await page.shot('footprint.png');
    await page.eval(`(() => {
      window.kiseki.setTimeframe('1s');
      return true;
    })()`);
    await page.until('window.kiseki.chart.data.length > 10000');
    await page.eval(`(() => {
      const k = window.kiseki;
      k.setType('liquidity');
      const c = k.chart;
      Object.assign(c.timeScale, { barSpacing: 3, rightIndex: c.data.length + 12 });
      c.invalidate();
      return true;
    })()`);
    await page.shot('liquidity.png');
    await page.close();
  },

  /** examples/trades.html: round trips, a single fill and a price line. */
  async trades(cdp) {
    const page = await openPage(cdp, { width: 1000, height: 640 });
    await page.goto('/examples/trades.html');
    await page.until('window.chart?.data?.length > 0');
    const clip = await page.eval(`(() => {
      const r = document.getElementById('chart').getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    })()`);
    await page.shot('trades.png', clip);
    await page.close();
  },

  /** The strategy tester: a rule's trades on the chart, the equity in its pane, the statistics and the trades. */
  async tester(cdp) {
    const page = await openPage(cdp, { width: 1200, height: 780 });
    await page.goto('/?lang=en&symbol=FABLE&tf=4h');
    await page.until('window.kiseki?.chart?.data?.length > 100');
    await page.eval(`(() => {
      const k = window.kiseki;
      k.pauseSaving(true);
      k.setLive(false);
      const c = k.chart;
      for (const ind of [...c.indicators]) c.removeIndicator(ind);
      c.addIndicator('formula', { expr: 'highest(high, 20)[1]\\nlowest(low, 10)[1]' });
      const t = k.tester.config;
      t.strategy = 'rules';
      Object.assign(t.rules, { long: 'crossover(close, highest(high, 20)[1])', exit: 'crossunder(close, lowest(low, 10)[1])', short: '', cover: '' });
      t.rules.stop = { kind: 'atr', value: 2, formula: '' };
      t.rules.target = { kind: 'none', value: 4, formula: '' };
      Object.assign(t, { capital: 100000, sizeType: 'percent', sizeValue: 100, commission: 0.05, slippage: 1, shorts: false, range: 'all' });
      k.tester.run();
      c.showLastBars(170);
      return true;
    })()`);
    await page.shot('tester.png');
    await page.close();
  },

  /** Trading practice on a replay: a long position with its stop and its target as lines, after an earlier trade. */
  async practice(cdp) {
    const page = await openPage(cdp, { width: 1200, height: 640 });
    await page.goto('/?lang=en&symbol=MYTH/USD&tf=15m');
    await page.until('window.kiseki?.chart?.data?.length > 100');
    await page.eval(`(() => {
      const k = window.kiseki;
      k.pauseSaving(true);
      k.setLive(false);
      const c = k.chart;
      for (const ind of [...c.indicators]) c.removeIndicator(ind);
      c.addIndicator('ema', { length: 20 });
      k.startReplay(c.data.length - 260);
      k.setPractice(true);
      const p = k.practice;
      const player = k.replay();
      const step = (n) => { for (let i = 0; i < n; i++) player.stepBar(); };
      // One round trip first, then a position that is still open.
      p.buy(2); step(14); p.close(); step(9);
      p.buy(2); step(2);
      const at = p.broker.position.avgPrice;
      p.setStop(Math.round(at * 0.992 * 10) / 10);
      p.setTarget(Math.round(at * 1.015 * 10) / 10);
      step(7);
      c.showLastBars(110);
      return true;
    })()`);
    await page.shot('practice.png');
    await page.close();
  },
};

const filter = process.argv[2] ?? '';
await withChrome(
  PORT,
  async (cdp, base) => {
    BASE = base;
    for (const [name, run] of Object.entries(SHOTS)) if (name.includes(filter)) await run(cdp);
  },
  ['--font-render-hinting=none'],
);
