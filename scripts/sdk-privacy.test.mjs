import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';

// Exercise the complete shipped SDK, capturing its real serialized network body.
const built = await build({
  entryPoints: [new URL('../sdk/src/f.ts', import.meta.url).pathname],
  bundle: true, minify: true, format: 'iife', target: 'es2019', legalComments: 'none', write: false,
});
const bundle = built.outputFiles[0].text;

function browser({ start = 'https://example.com/', exclude = '/share', spa = true,
  referrer = '', firstTouch, preload = [], readyState = 'complete' } = {}) {
  const location = new URL(start);
  const sent = [], timers = new Map(), cookies = new Map(), listeners = new Map();
  let timerId = 0, now = Date.now();
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  if (firstTouch) cookies.set('_pv_ft', encodeURIComponent(JSON.stringify(firstTouch)));
  const attrs = { 'data-site': 'TestSite', 'data-api': 'https://collector.invalid',
    'data-spa': String(spa), 'data-exclude': exclude, 'data-sensors': 'off' };
  const capture = (_url, body) => {
    const parsed = JSON.parse(body);
    sent.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  };
  const on = (type, callback) => {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(callback);
  };
  const document = {
    currentScript: { getAttribute: key => attrs[key] ?? null }, referrer, readyState, visibilityState: 'visible',
    body: { appendChild() {} }, head: { appendChild() {} },
    documentElement: { scrollHeight: 900, scrollTop: 0, clientHeight: 900 },
    addEventListener: on,
    createElement: () => ({ getContext: () => null, setAttribute() {}, style: {} }),
    get cookie() { return [...cookies].map(([key, value]) => `${key}=${value}`).join('; '); },
    set cookie(raw) {
      const [pair, ...options] = raw.split(';');
      const i = pair.indexOf('='), key = pair.slice(0, i), value = pair.slice(i + 1);
      if (options.some(option => option.trim() === 'Max-Age=0')) cookies.delete(key);
      else cookies.set(key, value);
    },
  };
  const storage = new Map();
  const window = { addEventListener: on, removeEventListener() {}, innerWidth: 1400,
    innerHeight: 800, outerWidth: 1440, outerHeight: 900, scrollY: 0,
    pvuv: { q: preload } };
  const move = (_state, _title, url) => {
    if (url != null) location.href = new URL(url, location.href).href;
  };
  const history = { pushState: move, replaceState: move };
  const context = { Date: ClockDate, window, document, location, history, crypto: webcrypto, URL, URLSearchParams, TextEncoder,
    navigator: { userAgent: 'Mozilla/5.0 Firefox/140.0', language: 'en-US', languages: ['en-US'],
      sendBeacon: (url, body) => { capture(url, body); return true; } },
    screen: { width: 1440, height: 900, colorDepth: 24 },
    performance: { now: () => 0, getEntriesByType: () => [] },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => timers.delete(id),
    fetch: async (url, options) => { capture(url, options.body); return { ok: true }; },
  };
  vm.runInNewContext(bundle, context, { displayErrors: false });
  const flush = () => {
    for (const [id, timer] of [...timers]) {
      if (timer.ms === 3000) { timers.delete(id); timer.fn(); }
    }
  };
  const emit = (type, event) => { for (const callback of listeners.get(type) ?? []) callback(event); };
  return { location, history, window, sent, flush, emit, cookies, advance: ms => { now += ms; } };
}

const pageviews = browser => browser.sent.filter(event => event.e === 'pageview');

test('served SDK asset matches the tested source bundle', async () => {
  assert.equal(await readFile(new URL('../workers/console/public/f.js', import.meta.url), 'utf8'), bundle);
});

for (const route of ['pushState', 'replaceState', 'popstate']) {
  test(`${route}: excluded route is absent from subsequent referrers`, () => {
    const b = browser({ start: 'https://example.com/share?secret=value#private' });
    b.flush();
    assert.equal(b.sent.length, 0);
    if (route === 'popstate') { b.location.href = 'https://example.com/'; b.emit('popstate'); }
    else b.history[route]({}, '', '/');
    b.flush();
    assert.equal(pageviews(b).length, 1);
    assert.equal(pageviews(b)[0].r, undefined);
    assert.ok(!JSON.stringify(b.sent).includes('secret=value'));
  });
}

test('tracked → excluded → tracked preserves old page leave and clears referrer', () => {
  const b = browser({ start: 'https://example.com/start?keep=1#old' });
  b.flush();
  b.advance(1000);
  b.history.pushState({}, '', '/share#private');
  b.window.pvuv('event', 'hidden_event');
  b.window.pvuv('identify', 'hidden-user');
  b.flush();
  b.history.pushState({}, '', '/end#new');
  b.flush();
  assert.deepEqual(pageviews(b).map(event => event.u), ['https://example.com/start?keep=1', 'https://example.com/end']);
  assert.equal(pageviews(b).at(-1).r, undefined);
  assert.equal(pageviews(b).at(-1).uid, undefined);
  assert.ok(b.sent.some(event => event.e === 'page_leave' && event.u === 'https://example.com/start?keep=1'));
  assert.ok(!JSON.stringify(b.sent).includes('private'));
});

for (const readyState of ['complete', 'loading']) {
  test(`excluded custom/identify calls and preload queue stay silent (${readyState})`, () => {
    const b = browser({ start: 'https://example.com/share#private', readyState,
      preload: [['event', 'queued_event'], ['identify', 'queued-user']] });
    b.window.pvuv('event', 'hidden_event');
    b.window.pvuv('identify', 'hidden-user');
    b.flush();
    assert.equal(b.sent.length, 0);
    assert.equal(b.cookies.has('_pv_uid'), false);
    if (readyState === 'loading') b.emit('DOMContentLoaded');
    b.history.pushState({}, '', '/');
    b.flush();
    assert.equal(pageviews(b)[0].uid, undefined);
  });
}

test('allowed custom/identify and preloaded calls still work before DOMContentLoaded', () => {
  const b = browser({ start: 'https://example.com/start?keep=1#private', readyState: 'loading',
    preload: [['event', 'queued_event'], ['identify', 'known-user']] });
  b.window.pvuv('event', 'early_event');
  b.flush();
  assert.deepEqual(b.sent.map(event => event.e), ['queued_event', 'identify', 'early_event']);
  b.emit('DOMContentLoaded');
  b.flush();
  assert.equal(pageviews(b)[0].uid, 'known-user');
  for (const event of b.sent) assert.equal(event.u, 'https://example.com/start?keep=1');
});

test('non-SPA URL drops fragment and preserves query bytes', () => {
  const b = browser({ start: 'https://example.com/results?utm_source=test&value=a%23b#private', spa: false });
  b.flush();
  assert.equal(pageviews(b)[0].u, 'https://example.com/results?utm_source=test&value=a%23b');
  assert.equal(pageviews(b)[0].ft.s, 'test');
});

test('same-origin excluded document referrer is absent from r and first touch', () => {
  const b = browser({ referrer: 'https://example.com/share?secret=value' });
  b.flush();
  assert.equal(pageviews(b)[0].r, undefined);
  assert.equal(pageviews(b)[0].ft.r, undefined);
});

for (const firstTouch of [undefined, { s: 'original', r: 'https://external.example/path?keep=1#private' }]) {
  test(`external referrer drops fragment and keeps attribution (${firstTouch ? 'cached' : 'new'} first touch)`, () => {
    const b = browser({ referrer: 'https://external.example/path?keep=1#private', firstTouch });
    b.flush();
    assert.equal(pageviews(b)[0].r, 'https://external.example/path?keep=1');
    assert.equal(pageviews(b)[0].ft.r, 'https://external.example/path?keep=1');
    if (firstTouch) assert.equal(pageviews(b)[0].ft.s, 'original');
  });
}

test('cached excluded first-touch referrer cannot reintroduce the private URL', () => {
  const b = browser({ firstTouch: { s: 'original', r: 'https://example.com/share?secret=value#private' } });
  b.flush();
  assert.equal(pageviews(b)[0].ft.r, undefined);
  assert.equal(pageviews(b)[0].ft.s, 'original');
});

test('hash-only SPA transitions remain observable without transmitting fragments', () => {
  const b = browser({ start: 'https://example.com/page?keep=1#one' });
  b.flush();
  b.history.pushState({}, '', '#two');
  b.flush();
  assert.equal(pageviews(b).length, 2);
  assert.equal(pageviews(b)[1].u, 'https://example.com/page?keep=1');
  assert.equal(pageviews(b)[1].r, 'https://example.com/page?keep=1');
});

test('outbound link URL drops fragment while preserving query', () => {
  const b = browser();
  const link = { href: 'https://external.example/path?keep=1#private', tagName: 'A',
    classList: [], innerText: 'External link', getAttribute: () => null };
  link.closest = selector => selector === '[data-pvuv-event]' ? null : link;
  b.emit('click', { target: link });
  assert.equal(b.sent.find(event => event.e === 'outbound_click').p.href, 'https://external.example/path?keep=1');
});
