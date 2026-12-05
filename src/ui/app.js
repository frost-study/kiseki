/**
 * Entry point of the demo page: it just places the full chart widget full-screen.
 * The initial state can be set in the URL: ?symbol=FABLE&tf=tick&lang=en&ticks=3000000&trades=1&page=500
 * (`page` serves the history in pages of that many bars, to show loading on demand).
 */
import { localZone } from '../core/timezone.js';
import { DemoFeed } from '../data/feed.js';
import { createChartWidget, setFeed } from '../widgets/index.js';

const params = new URLSearchParams(location.search);
// For stress tests, ?ticks= raises the number of synthesized ticks.
if (params.get('ticks') || params.get('page')) {
  setFeed(new DemoFeed({ utcOffset: localZone(), ticks: Number(params.get('ticks')) || 1_200_000, page: Number(params.get('page')) || 0 }));
}

// Exposed for the console (window.kiseki.chart etc.).
window.kiseki = createChartWidget(document.getElementById('app'), {
  persist: 'kiseki:v2',
  symbol: params.get('symbol') ?? undefined,
  timeframe: params.get('tf') ?? undefined,
  lang: params.get('lang') ?? undefined,
  sampleTrades: params.get('trades') ?? undefined,
});
document.documentElement.lang = window.kiseki.state.lang;
