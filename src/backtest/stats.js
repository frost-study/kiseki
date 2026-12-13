/**
 * Statistics of a backtest: what the trades and the equity curve add up to.
 *
 * Everything here is a pure function of plain data, never throws, and answers NaN where a number is not
 * defined (an average of no trades, a ratio of two zeros). Signs follow the money: grossLoss, avgLoss and
 * largestLoss are negative or zero; drawdowns are given as positive magnitudes, except drawdownSeries, which
 * is ≤ 0 for plotting under a zero line. Fields that end in Pct are percentages; winRate and exposure are
 * fractions from 0 to 1.
 */

const DAY = 86_400_000;
const YEAR = 365.25 * DAY;

/** a / b, where a ratio with nothing below it is ±Infinity when there is something above, and NaN when not. */
function ratio(a, b) {
  if (a !== a || b !== b) return NaN;
  if (b === 0) return a > 0 ? Infinity : a < 0 ? -Infinity : NaN;
  return a / b;
}

function lengthOf(equity) {
  if (!equity || !equity.value) return 0;
  return Math.min(equity.length ?? equity.value.length, equity.value.length, equity.time?.length ?? Infinity);
}

/**
 * Drawdown of every point of an equity curve, in percent of the highest equity before it (≤ 0).
 * @param {{ time?: ArrayLike<number>, value: ArrayLike<number>, length?: number }} equity
 * @returns {Float64Array}
 */
export function drawdownSeries(equity) {
  const n = lengthOf(equity);
  const out = new Float64Array(n);
  let peak = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = equity.value[i];
    if (v > peak) peak = v;
    // (v − peak) / peak: how far below its best the account is, as a share of that best.
    out[i] = peak > 0 ? ((v - peak) / peak) * 100 : NaN;
  }
  return out;
}

/**
 * @param {object} o
 * @param {object[]} [o.trades] round trips as the Broker lists them ({ pnl, pnlPct, cost, entry, exit? }); open ones have no exit
 * @param {{ time: ArrayLike<number>, value: ArrayLike<number>, length?: number }} [o.equity] equity curve
 * @param {number} [o.capital] starting capital
 * @param {import('../core/BarData.js').BarData} [o.data] the traded bars (for buy and hold, and exposure)
 * @param {number} [o.exposureBars] number of traded bars during which a position was held
 * @returns {object} a flat object of numbers
 */
export function summarize({ trades = [], equity = null, capital = NaN, data = null, exposureBars = NaN } = {}) {
  const list = Array.isArray(trades) ? trades.filter((t) => t && typeof t === 'object') : [];
  const closed = list.filter((t) => t.exit).sort((a, b) => a.exit.time - b.exit.time);
  const open = list.filter((t) => !t.exit);
  const s = {};

  /* ───── Closed trades ───── */
  let grossProfit = 0;
  let grossLoss = 0;
  let wins = 0;
  let losses = 0;
  let pctSum = 0;
  let largestWin = NaN;
  let largestLoss = NaN;
  let streak = 0;
  let maxWinStreak = 0;
  let maxLossStreak = 0;
  let holdSum = 0;
  for (const t of closed) {
    const pnl = +t.pnl;
    if (pnl > 0) {
      grossProfit += pnl;
      wins++;
      if (!(pnl <= largestWin)) largestWin = pnl;
      streak = streak > 0 ? streak + 1 : 1;
      if (streak > maxWinStreak) maxWinStreak = streak;
    } else if (pnl < 0) {
      grossLoss += pnl;
      losses++;
      if (!(pnl >= largestLoss)) largestLoss = pnl;
      streak = streak < 0 ? streak - 1 : -1;
      if (-streak > maxLossStreak) maxLossStreak = -streak;
    } else streak = 0; // a trade that broke even ends both streaks
    pctSum += +t.pnlPct;
    holdSum += t.exit.time - t.entry.time;
  }
  const count = closed.length;
  const netProfit = grossProfit + grossLoss;
  s.netProfit = netProfit;
  s.netProfitPct = (netProfit / capital) * 100;
  s.grossProfit = grossProfit;
  s.grossLoss = grossLoss;
  // Profit factor: what the winners made for every unit the losers lost.
  s.profitFactor = ratio(grossProfit, -grossLoss);
  s.trades = count;
  s.wins = wins;
  s.losses = losses;
  // Win rate: winners over all closed trades (break-even trades count as trades, not as wins).
  s.winRate = count ? wins / count : NaN;
  s.avgTrade = count ? netProfit / count : NaN;
  s.avgTradePct = count ? pctSum / count : NaN;
  s.avgWin = wins ? grossProfit / wins : NaN;
  s.avgLoss = losses ? grossLoss / losses : NaN;
  // Payoff: the average win over the size of the average loss.
  s.payoff = wins && losses ? s.avgWin / -s.avgLoss : NaN;
  // Expectancy, in units of the average loss ("R"): winRate × payoff − lossRate. A trade is expected to earn
  // this many times what an average losing trade costs. (It equals avgTrade / |avgLoss| without break-evens.)
  s.expectancy = count && losses ? s.winRate * (wins ? s.payoff : 0) - losses / count : NaN;
  s.largestWin = largestWin;
  s.largestLoss = largestLoss;
  s.maxWinStreak = maxWinStreak;
  s.maxLossStreak = maxLossStreak;
  s.avgHoldMs = count ? holdSum / count : NaN;

  /* ───── Equity curve ───── */
  const n = lengthOf(equity);
  const value = n ? equity.value : null;
  const times = n ? equity.time : null;
  // Max drawdown: the largest fall from a peak of the equity to a later trough, in money and in percent of the
  // peak. From and to are the times of the peak and the trough of the largest one in percent.
  let peak = -Infinity;
  let peakAt = NaN;
  let dd = 0;
  let ddPct = 0;
  let ddFrom = NaN;
  let ddTo = NaN;
  for (let i = 0; i < n; i++) {
    const v = value[i];
    if (v > peak) {
      peak = v;
      peakAt = times ? times[i] : i;
    }
    if (peak - v > dd) dd = peak - v;
    const pct = peak > 0 ? ((peak - v) / peak) * 100 : 0;
    if (pct > ddPct) {
      ddPct = pct;
      ddFrom = peakAt;
      ddTo = times ? times[i] : i;
    }
  }
  s.maxDrawdown = n ? dd : NaN;
  s.maxDrawdownPct = n ? ddPct : NaN;
  s.maxDrawdownFrom = ddFrom;
  s.maxDrawdownTo = ddTo;

  const { sharpe, sortino } = n && times ? dailyRatios(times, value, n) : { sharpe: NaN, sortino: NaN };
  s.sharpe = sharpe;
  s.sortino = sortino;

  // CAGR: the yearly rate that compounds the first equity into the last over the time between them, in percent.
  // An annual rate from less than a day of data means nothing, so that is NaN.
  s.cagr = NaN;
  if (n >= 2 && times) {
    const span = times[n - 1] - times[0];
    const first = value[0];
    const last = value[n - 1];
    if (span >= DAY && first > 0) s.cagr = last > 0 ? ((last / first) ** (YEAR / span) - 1) * 100 : -100;
  }

  /* ───── The bars ───── */
  const bars = data?.length ?? 0;
  // Exposure: the share of traded bars during which a position was held.
  s.exposure = bars ? exposureBars / bars : NaN;
  // Buy and hold: the instrument from the open of the first traded bar to the close of the last, in percent.
  s.buyHoldPct = bars ? (data.close[bars - 1] / data.open[0] - 1) * 100 : NaN;

  /* ───── Costs and what is still open ───── */
  let costs = 0;
  for (const t of list) costs += +t.cost || 0;
  let openPnl = 0;
  for (const t of open) openPnl += +t.pnl || 0;
  s.costs = costs;
  s.open = open.length;
  s.openPnl = openPnl;
  return s;
}

/**
 * Sharpe and Sortino ratios from the equity sampled once per calendar day (UTC): the last value of each day,
 * after the starting value. Returns are r = v_d / v_(d−1) − 1 between consecutive days that have data, so days
 * without trading (weekends, holidays) are not counted as days of no change. They are annualised by the number
 * of such days per year actually observed: returns ÷ (calendar days spanned / 365.25), which is about 365 for a
 * market open every day and about 260 for one open on weekdays.
 *   sharpe  = mean(r) / stdev(r) × √(days per year)                 (sample stdev, no risk-free rate)
 *   sortino = mean(r) / √(Σ min(r, 0)² / count) × √(days per year)  (downside deviation below zero)
 * NaN with fewer than 3 daily returns.
 */
function dailyRatios(times, value, n) {
  const samples = [value[0]];
  let firstDay = NaN;
  let day = NaN;
  for (let i = 0; i < n; i++) {
    const d = Math.floor(times[i] / DAY);
    if (i === 0) continue;
    if (d !== day) {
      if (firstDay !== firstDay) firstDay = d;
      samples.push(value[i]);
      day = d;
    } else samples[samples.length - 1] = value[i];
  }
  const count = samples.length - 1;
  if (count < 3) return { sharpe: NaN, sortino: NaN };
  const r = new Float64Array(count);
  let mean = 0;
  for (let k = 0; k < count; k++) {
    r[k] = samples[k + 1] / samples[k] - 1;
    mean += r[k];
  }
  mean /= count;
  let variance = 0;
  let downside = 0;
  for (let k = 0; k < count; k++) {
    variance += (r[k] - mean) ** 2;
    if (r[k] < 0) downside += r[k] ** 2;
  }
  const sd = Math.sqrt(variance / (count - 1));
  const dd = Math.sqrt(downside / count);
  // The first sample day counts as a whole day: `count` returns over `days` calendar days.
  const days = day - firstDay + 1;
  const perYear = (count / days) * 365.25;
  const scale = Math.sqrt(perYear);
  return { sharpe: ratio(mean, sd) * scale, sortino: ratio(mean, dd) * scale };
}
