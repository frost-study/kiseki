/**
 * Time zones.
 *
 * Wherever the engine takes a time zone it accepts either of two things:
 *   a number            a fixed offset from UTC in ms (9 * 3_600_000 for Tokyo)
 *   a TimeZone object   an IANA zone such as 'America/New_York', whose offset depends on the date (summer time)
 *
 *   const ny = timeZone('America/New_York');
 *   offsetAt(ny, Date.UTC(2026, 0, 15));   // -18_000_000 (EST)
 *   offsetAt(ny, Date.UTC(2026, 6, 15));   // -14_400_000 (EDT)
 *   new Chart(el, { timeZone: 'America/New_York' });
 *
 * The rules come from the browser's own `Intl` data, so nothing is bundled. Offsets are measured once per
 * stretch of about a year and then looked up, so asking for every one of millions of bars stays cheap.
 */
const DAY = 86_400_000;
/** Offsets are measured in blocks of this length… */
const BLOCK = 384 * DAY;
/** …by sampling this often (shorter than any period a zone keeps an offset for) and bisecting where two samples differ. */
const STEP = 6 * DAY;

export class TimeZone {
  /** @param {string} id an IANA time zone name. Throws a RangeError for a name the runtime does not know. */
  constructor(id) {
    this.#format = new Intl.DateTimeFormat('en-US', {
      timeZone: id,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    /** The canonical name, as the runtime spells it. */
    this.id = this.#format.resolvedOptions().timeZone;
  }

  #format;
  /** Block number → the stretches of constant offset in it, in order: [{ lo, hi, off }]. */
  #blocks = new Map();
  #hit = null;

  /** Offset from UTC (ms) at the instant t. */
  offsetAt(t) {
    let s = this.#hit;
    if (s && t >= s.lo && t < s.hi) return s.off;
    if (!(t === t) || !Number.isFinite(t)) return 0;
    const b = Math.floor(t / BLOCK);
    let list = this.#blocks.get(b);
    if (!list) this.#blocks.set(b, (list = this.#survey(b * BLOCK, (b + 1) * BLOCK)));
    for (s of list) if (t < s.hi) break;
    this.#hit = s;
    return s.off;
  }

  /** What the zone's clock shows at t, compared with UTC (whole seconds). */
  #measure(t) {
    let y = 0;
    let mo = 1;
    let d = 1;
    let h = 0;
    let mi = 0;
    let s = 0;
    for (const p of this.#format.formatToParts(t)) {
      if (p.type === 'year') y = +p.value;
      else if (p.type === 'month') mo = +p.value;
      else if (p.type === 'day') d = +p.value;
      else if (p.type === 'hour') h = +p.value % 24;
      else if (p.type === 'minute') mi = +p.value;
      else if (p.type === 'second') s = +p.value;
    }
    return Date.UTC(y, mo - 1, d, h, mi, s) - Math.floor(t / 1000) * 1000;
  }

  #survey(lo, hi) {
    const out = [];
    let from = lo;
    let off = this.#measure(lo);
    for (let a = lo; a < hi; a += STEP) {
      const b = Math.min(hi, a + STEP);
      const next = this.#measure(b);
      if (next === off) continue;
      // The offset changes somewhere in (a, b]: find the first second that has the new one.
      let l = a;
      let r = b;
      while (r - l > 1000) {
        const mid = Math.floor((l + r) / 2000) * 1000;
        if (this.#measure(mid) === off) l = mid;
        else r = mid;
      }
      out.push({ lo: from, hi: r, off });
      from = r;
      off = this.#measure(r);
    }
    out.push({ lo: from, hi, off });
    return out;
  }
}

const zones = new Map();

/**
 * The time zone with an IANA name ('Asia/Tokyo', 'Europe/London', 'UTC'); one object per name.
 * Throws a RangeError for an unknown name.
 */
export function timeZone(id) {
  let zone = zones.get(id);
  if (!zone) zones.set(id, (zone = new TimeZone(id)));
  return zone;
}

/** The time zone the device is set to. */
export function localZone() {
  try {
    return timeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return -new Date().getTimezoneOffset() * 60_000;
  }
}

/**
 * What a `timeZone` or `utcOffset` option means: a number stays a fixed offset, a name becomes its zone, a
 * zone stays itself, and nothing (or a name nobody knows) is the device's zone.
 * @param {number | string | TimeZone | null | undefined} zone
 * @returns {number | TimeZone}
 */
export function resolveZone(zone) {
  if (typeof zone === 'number' && zone === zone) return zone;
  if (zone && typeof zone.offsetAt === 'function') return zone;
  if (typeof zone === 'string' && zone) {
    try {
      return timeZone(zone);
    } catch {
      /* fall through to the device's zone */
    }
  }
  return localZone();
}

/** Offset from UTC (ms) of a zone (or a fixed offset) at the instant t. */
export function offsetAt(zone, t) {
  return typeof zone === 'number' ? zone : zone ? zone.offsetAt(t) : 0;
}

/**
 * The instant at which the zone's clock shows `wall` (a wall-clock time written as if it were UTC ms).
 * A time the clock skips (the hour lost in spring) is read with the offset from before the jump; one it shows
 * twice gives the first.
 */
export function wallToUtc(zone, wall) {
  if (typeof zone === 'number') return wall - zone;
  if (!zone) return wall;
  const o1 = zone.offsetAt(wall);
  const u1 = wall - o1;
  const o2 = zone.offsetAt(u1);
  if (o2 === o1) return u1;
  // Across a change of offset the first guess lands on the other side of it.
  const u2 = wall - o2;
  return zone.offsetAt(u2) === o2 ? u2 : Math.max(u1, u2);
}

/** Start of the zone's calendar day that contains t. */
export function startOfDay(zone, t) {
  return wallToUtc(zone, Math.floor((t + offsetAt(zone, t)) / DAY) * DAY);
}
