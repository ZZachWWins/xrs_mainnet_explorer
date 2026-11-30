// The reader's appearance choice, and the clock that keeps "auto" in step with the
// sun. The sums (time zone -> place -> sunrise and sunset) live in theme-core.js, which
// the page loads before first paint. This module adds the manual choice, the timer
// that switches at sunrise and sunset, and the slow fade between the two themes.
const MODES = ['auto', 'light', 'dark'];
const TRANSITION_CLASS = 'theme-transition', TRANSITION_MS = 1800;
// A sleeping laptop pauses timers and may wake without any event, so "auto" never
// waits longer than this before looking at the clock again.
const MAX_DELAY_MS = 5 * 60_000, MIN_DELAY_MS = 250, DAY_MS = 86_400_000;

// Stand-in for the rare visit where the head script did not load: the reader's own
// choice still works and is still saved, and "auto" follows a plain 07:00-19:00 clock.
const STORAGE_KEY = 'xeris:explorer:theme';
const plainCore = Object.freeze({
  STORAGE_KEY,
  readMode(storage) { try { const saved = storage.getItem(STORAGE_KEY); return MODES.includes(saved) ? saved : 'auto'; } catch { return 'auto'; } },
  writeMode(storage, mode) { try { storage.setItem(STORAGE_KEY, mode); return true; } catch { return false; } },
  queryMode: () => null,
  resolve(mode, nowMs) {
    const next = new Date(nowMs), hour = next.getHours(), isDay = hour >= 7 && hour < 19;
    next.setHours(isDay ? 19 : 7, 0, 0, 0);
    if (next.getTime() <= nowMs) next.setDate(next.getDate() + 1);
    return {theme: mode === 'auto' ? (isDay ? 'light' : 'dark') : mode, mode, isDay, sunriseMs: null, sunsetMs: null, nextChangeMs: next.getTime(), source: 'clock'};
  },
  apply(document, theme) { try { document.documentElement.dataset.theme = theme; return true; } catch { return false; } },
});
const usable = core => Boolean(core) && ['readMode', 'writeMode', 'resolve', 'apply'].every(name => typeof core[name] === 'function');

/**
 * One theme controller for the page.
 *   mode()      'auto' | 'light' | 'dark': the reader's choice (or a ?theme= link's, for this page view).
 *   setMode(m)  saves the choice and applies it at once; false when m is not a mode.
 *   theme()     'light' | 'dark': what is showing.
 *   schedule()  {theme, mode, isDay, sunriseMs, sunsetMs, nextChangeMs, source} as of now.
 *   subscribe(listener) -> unsubscribe; the listener gets schedule() whenever the mode,
 *               the theme or (in auto) the next switch time changes.
 *   start() / stop()  keep the page in step with the sun / let go of timers and listeners.
 *   describe()  a short status line for the control. Never throws.
 * timeZone and offsetMinutes are read from the device each time they are needed unless
 * given (as a value, or a function returning one), so travel and clock changes are picked up.
 */
export function createTheme({core = globalThis.XerisThemeCore, storage = null, now = Date.now, timeZone, offsetMinutes, document = null, location = null,
  setTimeout: setTimer = globalThis.setTimeout, clearTimeout: clearTimer = globalThis.clearTimeout, locale = () => 'en-US',
  maxDelayMs = MAX_DELAY_MS} = {}) {
  const engine = usable(core) ? core : plainCore;
  const heartbeat = Number.isFinite(maxDelayMs) && maxDelayMs >= MIN_DELAY_MS ? Math.min(maxDelayMs, DAY_MS) : MAX_DELAY_MS;
  const html = document?.documentElement ?? null, view = document?.defaultView ?? null;
  const listeners = new Set(), bound = [];
  const attempt = (read, fallback) => { try { return read(); } catch { return fallback; } };

  // A ?theme= link pins this page view only and is never saved. The head script
  // remembers the one it honoured, in case in-page navigation has since dropped it.
  let pinned = attempt(() => engine.queryMode(location.search), null) ?? attempt(() => engine.bootOverride(document), null) ?? null;
  if (!MODES.includes(pinned)) pinned = null;
  let chosen = pinned ?? engine.readMode(storage);
  let applied = null, announced = null, timer = null, fadeTimer = null, running = false;

  const clock = () => { const value = attempt(now, NaN); return Number.isFinite(value) ? value : Date.now(); };
  const setting = (given, device) => attempt(() => given === undefined ? device() : typeof given === 'function' ? given() : given, undefined);
  function look() {
    const at = clock();
    const env = {timeZone: setting(timeZone, () => Intl.DateTimeFormat().resolvedOptions().timeZone),
      offsetMinutes: setting(offsetMinutes, () => -new Date(at).getTimezoneOffset())};
    return {at, env, state: engine.resolve(chosen, at, env)};
  }
  const signature = state => `${state.mode}|${state.theme}|${state.mode === 'auto' ? state.nextChangeMs : ''}`;

  // A change of theme fades like dusk; the stylesheet does the fade while this class is set.
  function fade() {
    const classes = html?.classList;
    if (!classes) return;
    if (fadeTimer !== null) attempt(() => clearTimer(fadeTimer));
    fadeTimer = attempt(() => setTimer(() => { fadeTimer = null; attempt(() => classes.remove(TRANSITION_CLASS)); }, TRANSITION_MS), null);
    // No timer to take the class off again means no fade: left behind, it would slow every hover on the page.
    if (fadeTimer !== null) attempt(() => classes.add(TRANSITION_CLASS));
  }
  function paint(theme) {
    if (theme === applied) return;
    // The first apply only confirms what the head script painted. Later ones are real changes.
    if (applied !== null) fade();
    if (document) engine.apply(document, theme);
    applied = theme;
  }
  function disarm() {
    if (timer !== null) attempt(() => clearTimer(timer));
    timer = null;
  }
  function arm(state, at) {
    disarm();
    if (state.mode !== 'auto') return;   // a fixed choice has nothing to wait for
    const wait = state.nextChangeMs - at;
    const delay = Number.isFinite(wait) ? Math.min(heartbeat, Math.max(MIN_DELAY_MS, wait)) : heartbeat;
    timer = attempt(() => setTimer(() => { timer = null; check(); }, delay), null);
  }
  function check() {
    const {at, state} = look();
    paint(state.theme);
    const key = signature(state), changed = key !== announced;
    announced = key;
    if (running) arm(state, at);
    if (!changed) return;
    const snapshot = Object.freeze({...state});
    for (const listener of [...listeners]) attempt(() => listener(snapshot));   // one listener cannot stop the rest
  }
  // What the reader sees now is the starting point: only later changes are announced.
  announced = signature(look().state);

  const onWake = () => check();
  const onVisible = () => { if (document.visibilityState !== 'hidden') check(); };
  // Another tab saved a choice (key null means storage was cleared).
  const onStorage = event => {
    if (pinned !== null || (event?.key !== (engine.STORAGE_KEY ?? STORAGE_KEY) && event?.key !== null)) return;
    chosen = engine.readMode(storage);
    check();
  };
  const listen = (target, type, handler) => attempt(() => {
    if (typeof target?.addEventListener !== 'function') return;
    target.addEventListener(type, handler);
    bound.push(() => target.removeEventListener(type, handler));
  });

  // Times read "4:32 PM" in the reader's zone and locale, rounded to the minute.
  function clockTime(ms, env) {
    const at = Math.round(ms / 60_000) * 60_000;
    if (!Number.isFinite(at)) return '';
    const format = (tag, zone, value) => new Intl.DateTimeFormat(tag, {hour: 'numeric', minute: '2-digit', timeZone: zone}).format(new Date(value));
    // Only a real locale name is tried: anything else would make Intl fall back to the device's own locale without saying so.
    for (const tag of [attempt(() => typeof locale === 'function' ? locale() : locale, undefined), 'en-US'].filter(tag => typeof tag === 'string' && tag)) {
      // A zone name Intl does not know still has a UTC offset to tell the time by; failing both, the device's own zone.
      const text = attempt(() => typeof env.timeZone === 'string' ? format(tag, env.timeZone, at) : '', '')
        || attempt(() => Number.isFinite(env.offsetMinutes) ? format(tag, 'UTC', at + env.offsetMinutes * 60_000) : '', '')
        || attempt(() => format(tag, undefined, at), '');
      if (text) return text;
    }
    return '';
  }

  return Object.freeze({
    mode: () => chosen,
    setMode(mode) {
      if (!MODES.includes(mode)) return false;
      pinned = null; chosen = mode;
      engine.writeMode(storage, mode);
      check();
      return true;
    },
    theme: () => running && applied !== null ? applied : look().state.theme,
    schedule: () => Object.freeze({...look().state}),
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    start() {
      if (running) return;
      running = true;
      check();
      listen(document, 'visibilitychange', onVisible);
      listen(view, 'focus', onWake); listen(view, 'pageshow', onWake); listen(view, 'storage', onStorage);
    },
    stop() {
      running = false;
      disarm();
      for (const remove of bound.splice(0)) attempt(remove);
      if (fadeTimer !== null) { attempt(() => clearTimer(fadeTimer)); fadeTimer = null; attempt(() => html.classList.remove(TRANSITION_CLASS)); }
    },
    describe() {
      const {env, state} = look();
      if (state.mode !== 'auto') return state.mode === 'light' ? 'Always light' : 'Always dark';
      const time = clockTime(state.nextChangeMs, env);
      if (!time) return `Auto · ${state.theme}`;
      // Sun times are worked out for the main city of the reader's time zone, so they are
      // "about". Without a known zone the switch is by the clock, and no sunrise is claimed.
      return state.source === 'zone' ? `Auto · ${state.theme} until ${state.isDay ? 'sunset' : 'sunrise'}, about ${time}`
        : `Auto · ${state.theme} until ${time}`;
    },
  });
}
