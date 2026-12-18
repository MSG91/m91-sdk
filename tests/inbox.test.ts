/**
 * M91Inbox: what a client's app relies on.
 *
 *   - getToken is called once and shared, refreshed near expiry and after a 401.
 *   - Events from the person's own channel are delivered; status frames,
 *     broadcasts and other channels are not.
 *   - Every (re)connect starts with a `sync` of the list.
 *   - No live config means polling, not silence.
 *
 * No network: fetch and WebSocket are fakes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { M91Inbox, M91Platform, M91_SOUNDS, type AppToken, type InboxEvent } from '../src/index.js';
import { API_KEY, ok, err } from './helpers.js';

const HOUR = 3600_000;

function token(overrides: Partial<AppToken> = {}): AppToken {
  return {
    token: 'm91at_abc',
    expiresAt: new Date(Date.now() + HOUR).toISOString(),
    rtlayer: { url: 'wss://ws.rtlayer.com/org/svc/', channel: 'm91-mine', token: 'rt' },
    ...overrides,
  };
}

class FakeSocket {
  static last: FakeSocket | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  close() {
    this.closed = true;
  }
  frame(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test('getToken is shared by concurrent calls and its token sent as Bearer', async () => {
  let calls = 0;
  const seen: string[] = [];
  const inbox = new M91Inbox({
    getToken: async () => {
      calls += 1;
      return token();
    },
    fetchImpl: (async (_url: string, init: RequestInit) => {
      seen.push((init.headers as Record<string, string>).authorization);
      return ok([]);
    }) as typeof fetch,
  });
  await Promise.all([inbox.needsMe(), inbox.needsMe(), inbox.needsMe()]);
  assert.equal(calls, 1);
  assert.deepEqual(seen, ['Bearer m91at_abc', 'Bearer m91at_abc', 'Bearer m91at_abc']);
});

test('a token near expiry is refreshed before use', async () => {
  let calls = 0;
  const inbox = new M91Inbox({
    getToken: async () => {
      calls += 1;
      return token({ expiresAt: new Date(Date.now() + 60_000).toISOString() });
    },
    fetchImpl: (async () => ok([])) as typeof fetch,
  });
  await inbox.needsMe();
  await inbox.needsMe();
  assert.equal(calls, 2, 'one minute left is inside the five-minute refresh window');
});

test('a 401 forces one refresh and retries', async () => {
  let calls = 0;
  let requests = 0;
  const inbox = new M91Inbox({
    getToken: async () => {
      calls += 1;
      return token({ token: `m91at_${calls}` });
    },
    fetchImpl: (async () => {
      requests += 1;
      return requests === 1 ? err('UNAUTHORIZED', 'App token expired', 401) : ok([]);
    }) as typeof fetch,
  });
  assert.deepEqual(await inbox.needsMe(), []);
  assert.equal(calls, 2);
});

test('getToken returning something else is a clear error', async () => {
  const inbox = new M91Inbox({ getToken: async () => ({ token: 'm91sk_oops' }) as AppToken });
  await assert.rejects(() => inbox.needsMe(), /M91Platform\.appToken/);
});

test('list sends filters as query strings', async () => {
  let url = '';
  const inbox = new M91Inbox({
    getToken: async () => token(),
    baseUrl: 'http://localhost:3000',
    fetchImpl: (async (u: string) => {
      url = u;
      return ok([]);
    }) as typeof fetch,
  });
  await inbox.closed({ severity: ['HIGH', 'CRITICAL'], page: 2 });
  assert.equal(url, 'http://localhost:3000/api/v1/inbox/closed?severity=HIGH%2CCRITICAL&page=2');
  await inbox.taken();
  assert.equal(url, 'http://localhost:3000/api/v1/inbox/taken');
  await inbox.needsMe({ search: 'payments' });
  assert.equal(url, 'http://localhost:3000/api/v1/inbox/needs-me?search=payments');
});

test('upload gets a signed URL, PUTs the bytes with its headers, returns the key', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const inbox = new M91Inbox({
    getToken: async () => token(),
    fetchImpl: (async (u: string, init: RequestInit) => {
      calls.push({ url: u, init });
      if (u.endsWith('/attachments')) {
        return ok({ key: 'k/1.png', uploadUrl: 'https://storage.example/put', headers: { 'content-type': 'image/png' }, maxBytes: 10 });
      }
      return new Response(null, { status: 200 });
    }) as typeof fetch,
  });
  const key = await inbox.upload('a1', new Uint8Array([1, 2, 3]), 'image/png');
  assert.equal(key, 'k/1.png');
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { contentType: 'image/png' });
  assert.equal(calls[1].url, 'https://storage.example/put');
  assert.equal(calls[1].init.method, 'PUT');
  assert.deepEqual(calls[1].init.headers, { 'content-type': 'image/png' });
  await assert.rejects(() => inbox.upload('a1', new Uint8Array(11), 'image/png'), /limit/);
});

test('respond posts the index and note', async () => {
  let body: unknown;
  let url = '';
  const inbox = new M91Inbox({
    getToken: async () => token(),
    fetchImpl: (async (u: string, init: RequestInit) => {
      url = u;
      body = JSON.parse(String(init.body));
      return ok({ _id: 'a1', closed: true });
    }) as typeof fetch,
  });
  await inbox.respond('a1', 0, { note: 'on it' });
  assert.match(url, /\/api\/v1\/inbox\/a1\/respond$/);
  assert.deepEqual(body, { optionIndex: 0, note: 'on it' });
});

test('confirmLink posts the index and returns the tokened url', async () => {
  let body: unknown;
  let url = '';
  const inbox = new M91Inbox({
    getToken: async () => token(),
    fetchImpl: (async (u: string, init: RequestInit) => {
      url = u;
      body = JSON.parse(String(init.body));
      return ok({ url: 'https://panel.example.com/r/1?m91_token=m91ct_x' });
    }) as typeof fetch,
  });
  const link = await inbox.confirmLink('a1', 0);
  assert.match(url, /\/api\/v1\/inbox\/a1\/link$/);
  assert.deepEqual(body, { optionIndex: 0 });
  assert.equal(link, 'https://panel.example.com/r/1?m91_token=m91ct_x');
});

test('subscribe: sync on open, own-channel events only', async () => {
  const events: InboxEvent[] = [];
  const inbox = new M91Inbox({
    getToken: async () => token(),
    fetchImpl: (async () => ok([{ _id: 'a0' }])) as typeof fetch,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
  });
  const stop = inbox.subscribe((e) => events.push(e));
  await tick();
  const ws = FakeSocket.last as FakeSocket;
  assert.equal(ws.url, 'wss://ws.rtlayer.com/org/svc/?token=rt');
  ws.onopen?.();
  await tick();

  const alert = { _id: 'a1', title: 'Payments down' };
  ws.frame({ status: 'connected' });
  ws.frame({ channel: '', message: JSON.stringify({ type: 'alert.created', alert }) }); // broadcast
  ws.frame({ channel: 'm91-other', message: JSON.stringify({ type: 'alert.created', alert }) });
  ws.frame({ channel: 'm91-mine', message: JSON.stringify({ type: 'alert.created', sound: 'm91_alert', alert }) });

  assert.deepEqual(
    events.map((e) => e.type),
    ['sync', 'alert.created'],
  );
  assert.equal((events[1] as { sound: string }).sound, 'm91_alert');
  stop();
  assert.equal(ws.closed, true);
});

test('subscribe: no live config means polling with sync events', async () => {
  const events: InboxEvent[] = [];
  const statuses: string[] = [];
  const inbox = new M91Inbox({
    getToken: async () => token({ rtlayer: null }),
    fetchImpl: (async () => ok([])) as typeof fetch,
    pollMs: 10,
  });
  const stop = inbox.subscribe((e) => events.push(e), { onStatus: (s) => statuses.push(s) });
  await new Promise((r) => setTimeout(r, 40));
  stop();
  assert.ok(events.filter((e) => e.type === 'sync').length >= 2);
  assert.ok(statuses.every((s) => s === 'polling'));
});

test('appToken posts the phone with the API key and returns the token unchanged', async () => {
  let auth = '';
  let body: unknown;
  const platform = new M91Platform(API_KEY, {
    fetchImpl: (async (_u: string, init: RequestInit) => {
      auth = (init.headers as Record<string, string>).authorization;
      body = JSON.parse(String(init.body));
      return ok(token());
    }) as typeof fetch,
  });
  const t = await platform.appToken('919876543210');
  assert.equal(auth, `Bearer ${API_KEY}`);
  assert.deepEqual(body, { phone: '919876543210' });
  assert.equal(t.token, 'm91at_abc');
  assert.equal(t.rtlayer?.channel, 'm91-mine');
});

test('the hosted sounds are the two M91 files', () => {
  assert.deepEqual(Object.keys(M91_SOUNDS).sort(), ['m91_alert', 'm91_alert_still_waiting']);
  assert.match(M91_SOUNDS.m91_alert, /\/sounds\/m91_alert\.mp3$/);
});

test('close() posts to /inbox/:id/close with the app token', async () => {
  const calls: Array<[string, string | undefined]> = [];
  const inbox = new M91Inbox({
    getToken: async () => token(),
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push([String(url), init.method]);
      return ok({ _id: 'a1', status: 'RESOLVED', canClose: false });
    }) as typeof fetch,
  });
  const closed = await inbox.close('a1');
  assert.equal(closed.status, 'RESOLVED');
  assert.ok(calls[0][0].endsWith('/api/v1/inbox/a1/close'));
  assert.equal(calls[0][1], 'POST');
});
