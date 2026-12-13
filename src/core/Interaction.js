import { priceLineAt, snapPrice } from './priceLines.js';

/**
 * Pointer, wheel and keyboard interaction.
 *
 *   Drag the plot            pan (also vertically when the price scale is manual); keeps gliding on release
 *   Wheel / pinch            zoom around the cursor; horizontal scroll pans
 *   Drag the price axis      rescale prices; double-click returns to auto
 *   Drag the time axis       rescale time; double-click resets the view
 *   Drag a pane border       resize panes
 *   ← → / ↑ ↓ / Home / End   pan / zoom / oldest / latest
 *   Esc / Delete             cancel drawing / remove the selected drawing
 *   Ctrl+Z / Ctrl+Shift+Z    undo / redo a change to the drawings (Cmd on a Mac; Ctrl+Y also redoes)
 *   Point at a trade marker  show its details; a click or tap emits 'trade:click'
 *   Point at a bar marker    emits 'marker:hover'; a click or tap emits 'marker:click'
 */
export class Interaction {
  constructor(chart) {
    this.chart = chart;
    this.#pointers = new Map();
    this.#mode = null;
    const root = chart.root;
    const on = (type, fn, opts) => {
      root.addEventListener(type, fn, opts);
      this.#off.push(() => root.removeEventListener(type, fn, opts));
    };
    on('pointerdown', (e) => this.#down(e));
    on('pointermove', (e) => this.#move(e));
    on('pointerup', (e) => this.#up(e));
    on('pointercancel', (e) => this.#up(e));
    on('pointerleave', (e) => {
      if (this.#mode) return;
      this.chart.clearCrosshair();
      // A finger that lifts has left the chart as well, and it cannot hover: what a tap opened stays until the next tap.
      if (e.pointerType !== 'touch') {
        this.chart.trades.pointer(null);
        this.chart.markers.pointer(null);
      }
    });
    on('wheel', (e) => this.#wheel(e), { passive: false });
    on('dblclick', (e) => this.#dblclick(e));
    on('keydown', (e) => this.#key(e));
    on('contextmenu', (e) => chart.options.interactive !== false && e.preventDefault());
  }

  #off = [];
  #pointers;
  #mode;
  #state = {};
  #press = null;
  #kinetic = 0;

  destroy() {
    for (const off of this.#off) off();
    cancelAnimationFrame(this.#kinetic);
  }

  #pos(e) {
    const r = this.chart.root.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /** The draggable price line under the pointer (main pane, plot or axis), unless a drawing or a drawing tool has it. */
  #lineAt(z, y) {
    const chart = this.chart;
    const main = chart.panes[0];
    const d = chart.drawings;
    if (z.pane !== main || d.tool || d.hover || d.busy || !chart.priceLines.length) return null;
    return priceLineAt(chart.priceLines, (price) => main.scale.y(price), y - main.rect.y);
  }

  #lineHover = null;

  /** Something an item of the pane lets be dragged there (see Chart.handleAt), unless a drawing or a drawing tool has the pointer. */
  #handleAt(z, x, y) {
    const d = this.chart.drawings;
    if (z.zone !== 'plot' || d.tool || d.hover || d.busy) return null;
    return this.chart.handleAt?.(z.pane, x, y - z.pane.rect.y) ?? null;
  }

  #handleHover = null;

  /** Which region a coordinate falls in. */
  #zone(x, y) {
    const chart = this.chart;
    const plotW = chart.plotWidth;
    if (y >= chart.height - chart.timeAxisHeight) return { zone: x < plotW ? 'time' : 'corner' };
    const panes = chart.panes;
    for (let i = 1; i < panes.length; i++) {
      if (Math.abs(y - panes[i].rect.y) <= 4) return { zone: 'sep', index: i };
    }
    const pane = panes.find((p) => y >= p.rect.y && y <= p.rect.y + p.rect.h) ?? panes[panes.length - 1];
    return { zone: x >= plotW ? 'axis' : 'plot', pane };
  }

  #cursor(z) {
    const d = this.chart.drawings;
    let c = 'crosshair';
    if (z.zone === 'axis') c = 'ns-resize';
    else if (z.zone === 'time') c = 'ew-resize';
    else if (z.zone === 'sep') c = 'row-resize';
    else if (z.zone === 'corner') c = 'default';
    else if (!d.tool && d.hover) c = 'pointer';
    else if (this.#lineHover) c = 'ns-resize';
    else if (this.#handleHover) c = this.#handleHover.cursor ?? 'ew-resize';
    else if (!d.tool && (this.chart.trades.hover || this.chart.markers.hover)) c = 'pointer';
    this.chart.root.style.cursor = c;
  }

  #down(e) {
    if (e.target.closest('.kc-row, .kc-live')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const chart = this.chart;
    if (chart.options.interactive === false) {
      // Non-interactive view: just read the value at the pressed position (dragging is left to the page).
      const p = this.#pos(e);
      const z = this.#zone(p.x, p.y);
      if (z.zone === 'plot') {
        chart.setCrosshair(p.x, p.y, z.pane);
        // the markers show at once (a finger has no hover); a click is reported on lift, and only if the press did not move
        this.#tapTrade(z.pane, p.x, p.y, false);
        this.#press = { id: e.pointerId, x: p.x, y: p.y, pane: z.pane };
      }
      return;
    }
    chart.releaseFit();
    const { x, y } = this.#pos(e);
    chart.root.focus({ preventScroll: true });
    chart.stopAnimation();
    cancelAnimationFrame(this.#kinetic);
    this.#pointers.set(e.pointerId, { x, y });
    chart.root.setPointerCapture(e.pointerId);

    if (this.#pointers.size === 2) {
      const [p, q] = [...this.#pointers.values()];
      this.#mode = 'pinch';
      this.#state = { dist: Math.hypot(p.x - q.x, p.y - q.y), mid: (p.x + q.x) / 2 };
      chart.clearCrosshair();
      return;
    }

    const z = this.#zone(x, y);
    const main = chart.panes[0];
    const line = z.zone === 'plot' || z.zone === 'axis' ? this.#lineAt(z, y) : null;
    const handle = line ? null : this.#handleAt(z, x, y);
    if (handle) {
      this.#mode = 'handle';
      this.#state = { handle, pane: z.pane };
      chart.clearCrosshair();
      chart.root.style.cursor = handle.cursor ?? 'ew-resize';
    } else if (line) {
      // A draggable price line (a stop, a target): the scale holds still while it moves.
      this.#mode = 'line';
      this.#state = { line, from: line.price, auto: main.scale.auto };
      main.scale.auto = false;
      chart.root.style.cursor = 'ns-resize';
    } else if (z.zone === 'plot') {
      if (z.pane === main && chart.drawings.down(x, y - main.rect.y)) {
        this.#mode = 'draw';
      } else {
        if (z.pane !== main) chart.drawings.select(null);
        this.#mode = 'pan';
        this.#state = { pane: z.pane, x, y, sx: x, sy: y, touch: e.pointerType !== 'mouse', samples: [{ t: e.timeStamp, x }] };
        if (e.pointerType === 'mouse') chart.root.style.cursor = 'grabbing';
      }
    } else if (z.zone === 'axis') {
      this.#mode = 'axis';
      this.#state = { pane: z.pane, y };
    } else if (z.zone === 'time') {
      this.#mode = 'time';
      this.#state = { x };
    } else if (z.zone === 'sep') {
      this.#mode = 'sep';
      this.#state = { index: z.index, y };
    }
  }

  #move(e) {
    const chart = this.chart;
    const { x, y } = this.#pos(e);
    const ts = chart.timeScale;
    const main = chart.panes[0];
    const s = this.#state;
    if (this.#pointers.has(e.pointerId)) this.#pointers.set(e.pointerId, { x, y });

    switch (this.#mode) {
      case 'pinch': {
        if (this.#pointers.size < 2) return;
        const [p, q] = [...this.#pointers.values()];
        const dist = Math.hypot(p.x - q.x, p.y - q.y);
        const mid = (p.x + q.x) / 2;
        if (s.dist > 0 && dist > 0) ts.zoomAt(mid, dist / s.dist);
        ts.scrollPx(mid - s.mid);
        s.dist = dist;
        s.mid = mid;
        chart.invalidate();
        return;
      }
      case 'pan': {
        if (Math.hypot(x - s.sx, y - s.sy) > 4) {
          chart.trades.pointer(null);
          chart.markers.pointer(null);
        }
        ts.scrollPx(x - s.x);
        if (!s.pane.scale.auto) s.pane.scale.pan(y - s.y);
        s.x = x;
        s.y = y;
        s.samples.push({ t: e.timeStamp, x });
        if (s.samples.length > 6) s.samples.shift();
        if (s.touch) chart.clearCrosshair();
        else chart.setCrosshair(x, y, s.pane);
        chart.invalidate();
        return;
      }
      case 'draw':
        chart.drawings.move(x, y - main.rect.y);
        chart.setCrosshair(x, y, main);
        return;
      case 'line': {
        const yPane = Math.max(0, Math.min(main.rect.h, y - main.rect.y));
        const price = snapPrice(main.scale.value(yPane), chart.main.precision, s.line);
        if (price !== s.line.price && Number.isFinite(price)) {
          chart.updatePriceLine(s.line, { price });
          chart.emit('priceline:drag', { line: s.line, price, from: s.from });
        }
        if (x < chart.plotWidth) chart.setCrosshair(x, main.rect.y + main.scale.y(price), main);
        return;
      }
      case 'axis':
        s.pane.scale.zoom(Math.exp((y - s.y) * 0.006));
        s.y = y;
        chart.invalidate();
        return;
      case 'time':
        ts.zoomAt(chart.plotWidth, Math.exp((s.x - x) * 0.006));
        s.x = x;
        chart.invalidate();
        return;
      case 'sep':
        chart.resizePanes(s.index, y - s.y);
        s.y = y;
        return;
      case 'handle':
        s.handle.move(x, y - s.pane.rect.y);
        return;
      default: {
        if (e.target.closest('.kc-actions, .kc-live')) return;
        const z = this.#zone(x, y);
        this.#lineHover = null;
        this.#handleHover = null;
        if (z.zone === 'plot') {
          const d = chart.drawings;
          if (z.pane === main || d.busy) d.move(x, y - main.rect.y);
          this.#lineHover = this.#lineAt(z, y);
          if (!this.#lineHover) this.#handleHover = this.#handleAt(z, x, y);
          // Drawings come first: a marker under a drawing or a drawing tool is not hovered.
          if (z.pane === main && !d.tool && !d.hover && !d.busy) {
            chart.trades.pointer(x, y - main.rect.y);
            chart.markers.pointer(x, y - main.rect.y);
          } else {
            chart.trades.pointer(null);
            chart.markers.pointer(null);
          }
          chart.setCrosshair(x, y, z.pane);
        } else {
          chart.clearCrosshair();
          chart.trades.pointer(null);
          chart.markers.pointer(null);
        }
        this.#cursor(z);
      }
    }
  }

  #up(e) {
    if (this.chart.options.interactive === false) {
      const press = this.#press;
      this.#press = null;
      if (!press || press.id !== e.pointerId || e.type !== 'pointerup') return;
      const { x, y } = this.#pos(e);
      if (Math.hypot(x - press.x, y - press.y) < 5) this.#tapTrade(press.pane, x, y);
      return;
    }
    if (!this.#pointers.has(e.pointerId)) return;
    const chart = this.chart;
    const { x, y } = this.#pos(e);
    this.#pointers.delete(e.pointerId);
    const mode = this.#mode;
    const s = this.#state;
    if (mode === 'pinch') {
      // When one finger remains, carry on as a pan.
      const rest = [...this.#pointers.values()][0];
      if (rest) {
        this.#mode = 'pan';
        this.#state = { pane: chart.panes[0], x: rest.x, y: rest.y, sx: rest.x, sy: rest.y, touch: true, samples: [] };
      } else {
        this.#mode = null;
      }
      return;
    }
    this.#mode = null;
    if (mode === 'draw') {
      chart.drawings.up(x, y - chart.panes[0].rect.y);
    } else if (mode === 'line') {
      chart.panes[0].scale.auto = s.auto;
      chart.invalidate();
      if (s.line.price !== s.from) chart.emit('priceline:change', { line: s.line, price: s.line.price, from: s.from });
    } else if (mode === 'pan') {
      const moved = Math.hypot(x - s.sx, y - s.sy);
      if (moved < 5 && e.type === 'pointerup') this.#tapTrade(s.pane, x, y);
      if (s.touch && moved < 6) chart.setCrosshair(x, y, s.pane);
      else this.#fling(s.samples, e.timeStamp);
    }
    this.#cursor(this.#zone(x, y));
  }

  /** A click or tap that did not move: if it is on a trade or bar marker, show it (touch has no hover) and report the click. */
  #tapTrade(pane, x, y, click = true) {
    const chart = this.chart;
    const main = chart.panes[0];
    if (pane !== main) return;
    chart.trades.pointer(x, y - main.rect.y);
    chart.markers.pointer(x, y - main.rect.y);
    if (!click) return;
    chart.trades.click();
    chart.markers.click();
  }

  /** Glide at the release velocity and stop by friction. */
  #fling(samples, now) {
    const first = samples.find((p) => now - p.t < 90);
    const last = samples[samples.length - 1];
    if (!first || !last || last.t === first.t) return;
    let v = (last.x - first.x) / (last.t - first.t);
    if (Math.abs(v) < 0.25) return;
    const chart = this.chart;
    let prev = performance.now();
    const step = (t) => {
      const dt = Math.min(40, t - prev);
      prev = t;
      chart.timeScale.scrollPx(v * dt);
      v *= 0.94 ** (dt / 16);
      chart.invalidate();
      if (Math.abs(v) > 0.03) this.#kinetic = requestAnimationFrame(step);
    };
    this.#kinetic = requestAnimationFrame(step);
  }

  #wheel(e) {
    const chart = this.chart;
    if (chart.options.interactive === false) return; // do not block page scrolling
    e.preventDefault();
    chart.releaseFit();
    const { x, y } = this.#pos(e);
    chart.stopAnimation();
    cancelAnimationFrame(this.#kinetic);
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 120 : 1;
    const dx = e.deltaX * unit;
    const dy = e.deltaY * unit;
    const z = this.#zone(x, y);
    if (z.zone === 'axis') {
      z.pane.scale.zoom(Math.exp(dy * 0.002));
    } else if (Math.abs(dx) > Math.abs(dy) && !e.ctrlKey) {
      chart.timeScale.scrollPx(-dx);
    } else {
      // ctrlKey marks a trackpad pinch. Its deltas are small, so raise the sensitivity.
      const k = e.ctrlKey ? 0.012 : 0.0022;
      chart.timeScale.zoomAt(Math.min(x, chart.plotWidth), Math.exp(-dy * k));
    }
    if (z.zone === 'plot') chart.setCrosshair(x, y, z.pane);
    chart.invalidate();
  }

  #dblclick(e) {
    if (e.target.closest('.kc-row, .kc-live')) return;
    const chart = this.chart;
    if (chart.options.interactive === false) return;
    const { x, y } = this.#pos(e);
    const z = this.#zone(x, y);
    if (z.zone === 'axis') {
      z.pane.scale.auto = true;
      chart.invalidate();
    } else if (z.zone === 'time') {
      chart.animateView({ barSpacing: 8, rightIndex: chart.timeScale.realtimeIndex });
    } else if (z.zone === 'sep') {
      chart.resetPanes();
    } else {
      this.#handleAt(z, x, y)?.reset?.();
    }
  }

  #key(e) {
    const chart = this.chart;
    if (chart.options.interactive === false) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && ['z', 'Z', 'y', 'Y'].includes(e.key)) {
      const redo = e.shiftKey || e.key === 'y' || e.key === 'Y';
      if (redo ? chart.drawings.redo() : chart.drawings.undo()) e.preventDefault();
      return;
    }
    chart.releaseFit();
    const ts = chart.timeScale;
    const step = Math.max(40, ts.barSpacing * (e.shiftKey ? 20 : 4));
    switch (e.key) {
      case 'ArrowLeft':
        ts.scrollPx(step);
        break;
      case 'ArrowRight':
        ts.scrollPx(-step);
        break;
      case 'ArrowUp':
      case '+':
      case '=':
        ts.zoomAt(chart.plotWidth - ts.rightOffset * ts.barSpacing, 1.2);
        break;
      case 'ArrowDown':
      case '-':
        ts.zoomAt(chart.plotWidth - ts.rightOffset * ts.barSpacing, 1 / 1.2);
        break;
      case 'Home':
        chart.animateView({ rightIndex: ts.width / ts.barSpacing - ts.rightOffset });
        return e.preventDefault();
      case 'End':
        chart.scrollToRealtime();
        return e.preventDefault();
      case 'Escape':
        chart.drawings.cancel();
        return;
      case 'Delete':
      case 'Backspace':
        if (chart.drawings.selected) chart.drawings.remove(chart.drawings.selected);
        return;
      default:
        return;
    }
    e.preventDefault();
    chart.stopAnimation();
    chart.invalidate();
  }
}
