// Block time is the only clock a transaction has. Every view formats it here so
// a date is never shown as a bare clock time, and no row silently loses its time.
const MAX_MS = 8_640_000_000_000_000;
// The reader's language decides how dates and ages are written. English is the default.
let activeLocale = () => 'en-US';
export function setTimeLocale(locale) { activeLocale = typeof locale === 'function' ? locale : () => locale; }
function currentLocale() {
  try { const value = activeLocale(); return typeof value === 'string' && value.length <= 35 && value ? value : 'en-US'; } catch { return 'en-US'; }
}
const relativeFormatters = new Map();
function relativeFormatter(locale, numeric) {
  const key = locale + '|' + numeric;
  if (!relativeFormatters.has(key)) relativeFormatters.set(key, new Intl.RelativeTimeFormat(locale, {numeric, style: 'short'}));
  return relativeFormatters.get(key);
}

// A date string counts only with its zone stated, so every reader gets the same instant.
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/;
/** Accepts milliseconds, seconds from older endpoints, or a full ISO-8601 time; anything else is null. */
export function timestampMs(value) {
  if (typeof value === 'string' && /^\d{1,16}$/.test(value)) value = Number(value);
  if (typeof value === 'string') { const parsed = value.length <= 40 && ISO.test(value) ? Date.parse(value) : NaN; return Number.isFinite(parsed) && parsed > 0 ? parsed : null; }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_MS) return null;
  return Math.floor(value < 100_000_000_000 ? value * 1000 : value);
}

/** "Nov 29, 2026, 6:57:43 PM EST" in the reader's zone; zone is always named. */
export function formatDateTime(value, {timeZone, locale = currentLocale()} = {}) {
  const ms = timestampMs(value);
  if (ms === null) return '—';
  try {
    return new Intl.DateTimeFormat(locale, {year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
      second: '2-digit', timeZoneName: 'short', ...(timeZone ? {timeZone} : {})}).format(new Date(ms));
  } catch { return formatUTC(ms); }
}

/** "2026-11-29 23:57:43 UTC": identical for every reader, used in tooltips and details. */
export function formatUTC(value) {
  const ms = timestampMs(value);
  return ms === null ? '—' : new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

export function isoTime(value) {
  const ms = timestampMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

const unit = (count, name) => `${count} ${name}${count === 1 ? '' : 's'} ago`;
export function relativeAge(value, now = Date.now(), locale = currentLocale()) {
  const ms = timestampMs(value);
  if (ms === null) return '—';
  // A node clock slightly ahead of the reader's is still "now"; far-future is not an age.
  if (ms > now + 120_000) return '—';
  const seconds = Math.max(0, Math.floor((now - ms) / 1000));
  if (!/^en\b/i.test(locale)) {
    // Other languages use the platform's own wording and plural rules, largest unit only.
    try {
      if (seconds < 5) return relativeFormatter(locale, 'auto').format(0, 'second');
      const [amount, step] = seconds < 60 ? [seconds, 'second'] : seconds < 3600 ? [Math.floor(seconds / 60), 'minute']
        : seconds < 86_400 ? [Math.floor(seconds / 3600), 'hour'] : seconds < 2_592_000 ? [Math.floor(seconds / 86_400), 'day']
        : seconds < 31_536_000 ? [Math.floor(seconds / 2_592_000), 'month'] : [Math.floor(seconds / 31_536_000), 'year'];
      return relativeFormatter(locale, 'always').format(-amount, step);
    } catch { /* fall through to English */ }
  }
  if (seconds < 5) return 'just now';
  if (seconds < 60) return unit(seconds, 'sec');
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return unit(minutes, 'min');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) { const rest = minutes % 60; return rest && hours < 6 ? `${hours} hr${hours === 1 ? '' : 's'} ${rest} min ago` : unit(hours, 'hr'); }
  const days = Math.floor(hours / 24);
  if (days < 30) { const rest = hours % 24; return rest && days < 7 ? `${days} day${days === 1 ? '' : 's'} ${rest} hr${rest === 1 ? '' : 's'} ago` : unit(days, 'day'); }
  if (days < 365) return unit(Math.floor(days / 30), 'month');
  return unit(Math.floor(days / 365), 'year');
}

/**
 * Slot -> block time. A block's time never changes, so successes are kept (and old
 * blocks are remembered across visits); failures are retried instead of being
 * remembered forever. Readers are tried in order (archive first, then the live node).
 *
 * The node rate-limits bursts, so reads are paced and few run at once. A reader
 * that throws is a temporary failure: the pool pauses, backs off and tries again.
 * A reader that returns null, or throws NOT_INDEXED, RECORD_UNAVAILABLE or
 * RECORD_MISMATCH, simply does not have the block.
 */
export function createBlockTimes({readers = [], concurrency = 2, minIntervalMs = 120, backoffMs = 1500, maxBackoffMs = 12_000, attempts = 3,
  maxEntries = 5000, retryMs = 20_000, maxWaitMs = 15_000, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  storage = null, storageKey = 'xeris:explorer:block-times:v1', persistAfterMs = 3_600_000, maxStored = 3000} = {}) {
  const known = new Map(), pending = new Map(), failed = new Map();
  let nextStart = 0, pausedUntil = 0, penalty = 0, refusals = 0, dirty = false;
  const valid = slot => Number.isSafeInteger(slot) && slot > 0;
  // Definitive answers: this source does not hold the block. Asking again would not change it.
  const ABSENT = new Set(['NOT_INDEXED', 'RECORD_UNAVAILABLE', 'RECORD_MISMATCH']);
  // A saved time is trusted only as whole milliseconds from a plausible era, never from the future.
  const plausible = value => Number.isSafeInteger(value) && value >= 1_000_000_000_000 && value <= now() + 86_400_000;
  try {
    const saved = JSON.parse(storage?.getItem?.(storageKey) || 'null');
    if (saved && typeof saved === 'object' && !Array.isArray(saved))
      for (const [key, value] of Object.entries(saved).slice(-maxStored)) { const slot = Number(key); if (valid(slot) && plausible(value)) known.set(slot, value); }
  } catch { try { storage?.removeItem?.(storageKey); } catch { /* storage is optional */ } }
  function persist() {
    if (!dirty || !storage?.setItem) return;
    dirty = false;
    // Only settled history is kept between visits; a very recent block could still be replaced.
    const settled = [...known].filter(([, ms]) => now() - ms >= persistAfterMs).slice(-maxStored);
    try { storage.setItem(storageKey, JSON.stringify(Object.fromEntries(settled))); } catch { /* storage is optional */ }
  }
  function remember(slot, value) {
    const ms = timestampMs(value);
    if (!valid(slot) || ms === null) return false;
    if (known.get(slot) !== ms) dirty = true;
    known.delete(slot); known.set(slot, ms);
    while (known.size > maxEntries) known.delete(known.keys().next().value);
    failed.delete(slot);
    return true;
  }
  async function read(slot) {
    let transient = false, waitMs = 0;
    for (const reader of readers) {
      try { if (remember(slot, await reader(slot))) return {value: known.get(slot), transient: false, waitMs: 0}; }
      catch (error) {
        if (!ABSENT.has(error?.code)) transient = true;
        // A source that is busy says when to come back; asking sooner only gets the same refusal.
        if (Number.isFinite(error?.retryAfterMs) && error.retryAfterMs > 0) waitMs = Math.max(waitMs, Math.min(error.retryAfterMs, maxWaitMs));
      }
    }
    failed.set(slot, now());
    if (failed.size > maxEntries) failed.delete(failed.keys().next().value);
    return {value: null, transient, waitMs};
  }
  function attempt(slot, force = false) {
    if (!valid(slot)) return Promise.resolve({value: null, transient: false});
    if (known.has(slot)) return Promise.resolve({value: known.get(slot), transient: false});
    if (pending.has(slot)) return pending.get(slot);
    if (!force && now() - (failed.get(slot) ?? -Infinity) < retryMs) return Promise.resolve({value: null, transient: false});
    const task = read(slot).finally(() => pending.delete(slot));
    pending.set(slot, task);
    return task;
  }
  // One shared pace for every caller, so two views cannot add up to a burst.
  async function turn() {
    const start = Math.max(now(), nextStart, pausedUntil);
    nextStart = start + minIntervalMs;
    if (start > now()) await sleep(start - now());
  }
  return Object.freeze({
    get: slot => known.get(slot) ?? null,
    remember,
    load: slot => attempt(slot).then(result => result.value),
    /**
     * Resolves every distinct slot; onProgress fires as times arrive. Never throws. A block that could not be
     * read is left alone for a while; `force` asks for it again now, for a caller that has done its own waiting.
     */
    async resolve(slots, {active = () => true, onProgress = () => {}, force = false} = {}) {
      const queue = [...new Set([...slots].filter(valid))].filter(slot => !known.has(slot)), tries = new Map(), notBefore = new Map();
      let changed = false, reported = 0;
      const due = slot => notBefore.get(slot) ?? 0;
      const worker = async () => {
        while (queue.length && active()) {
          // A block whose source asked for a wait is left until then, while the others are read.
          const ready = queue.findIndex(slot => due(slot) <= now());
          if (ready < 0) {
            const first = queue.reduce((soonest, slot) => due(slot) < due(soonest) ? slot : soonest);
            await sleep(Math.max(0, due(first) - now()));
            notBefore.delete(first);
            continue;
          }
          const slot = queue.splice(ready, 1)[0];
          if (known.has(slot)) continue;
          await turn();
          if (!active()) return;
          const result = await attempt(slot, force || tries.has(slot));
          if (result.value !== null) { penalty = 0; refusals = 0; changed = true; if (active() && ++reported % 4 === 0) onProgress(); continue; }
          if (!result.transient) continue;
          tries.set(slot, (tries.get(slot) || 0) + 1);
          if (result.waitMs > 0) {
            notBefore.set(slot, now() + result.waitMs + 250);
            // One refusal holds back only its own block. A second in a row means the source itself is busy,
            // so every caller waits the time it asked for rather than reading on at full pace.
            if (++refusals >= 2) pausedUntil = Math.max(pausedUntil, now() + result.waitMs);
          } else {
            penalty = Math.min(maxBackoffMs, penalty ? penalty * 2 : backoffMs);
            pausedUntil = Math.max(pausedUntil, now() + penalty);
          }
          if (tries.get(slot) < attempts) queue.push(slot);
        }
      };
      await Promise.all(Array.from({length: Math.min(concurrency, queue.length)}, worker));
      persist();
      if (changed && active()) onProgress();
      return known;
    },
  });
}
