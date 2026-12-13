/**
 * Entry point of the demo page: the full chart widget full-screen, with the Claude panel beside it when the dev server's
 * Claude bridge answers (tools/serve.mjs). On a static host there is no bridge, and the chart has the page to itself.
 * The initial state can be set in the URL: ?symbol=FABLE&tf=tick&lang=en&ticks=3000000&trades=1&page=500
 * (`page` serves the history in pages of that many bars, to show loading on demand; claude=0 leaves the panel out).
 */
import { attachAssistant } from '../assistant/panel.js';
import { localZone } from '../core/timezone.js';
import { DemoFeed } from '../data/feed.js';
import { createChartWidget, setFeed } from '../widgets/index.js';

const params = new URLSearchParams(location.search);
// For stress tests, ?ticks= raises the number of synthesized ticks.
if (params.get('ticks') || params.get('page')) {
  setFeed(new DemoFeed({ utcOffset: localZone(), ticks: Number(params.get('ticks')) || 1_200_000, page: Number(params.get('page')) || 0 }));
}

const app = document.getElementById('app');
app.style.display = 'flex';
const stage = app.appendChild(document.createElement('div'));
stage.style.cssText = 'flex: 1; min-width: 0; height: 100%;';

// Exposed for the console (window.kiseki.chart etc.).
window.kiseki = createChartWidget(stage, {
  persist: 'kiseki:v2',
  symbol: params.get('symbol') ?? undefined,
  timeframe: params.get('tf') ?? undefined,
  lang: params.get('lang') ?? undefined,
  sampleTrades: params.get('trades') ?? undefined,
});
document.documentElement.lang = window.kiseki.state.lang;

// The bridge only ever runs on this machine (it refuses any other Host), so a page served from elsewhere does not ask.
const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
if (local && params.get('claude') !== '0') {
  const side = document.createElement('aside');
  side.style.cssText = 'flex: none; height: 100%; width: 0;';
  app.append(side);
  attachAssistant(window.kiseki, { container: side }).then((panel) => {
    if (panel) window.kiseki.assistant = panel;
    else side.remove();
  });
}
