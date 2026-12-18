/**
 * M91 in your app — the half that runs INSIDE a client's own app.
 *
 * Your users already get M91 alerts on their phones. `M91Inbox` shows the same
 * alerts in your desktop, web or mobile app: a live feed, the list, and answers
 * that reach M91 exactly like a tap in the M91 app.
 *
 * Two halves, two credentials:
 *
 *   your SERVER   M91Platform.appToken(phone)   holds the API key, mints a
 *                                               one-hour token for ONE person
 *   your APP      new M91Inbox({ getToken })    holds only that token
 *
 * The API key never ships inside an app. `getToken` is a function YOU write
 * that asks your own server for a fresh token for whoever is signed in; the
 * inbox calls it on start, before each token expires, and whenever M91 says a
 * token has expired.
 *
 * Browser-safe: fetch and WebSocket only, no Node built-ins. Runs in browsers,
 * Electron (main or renderer), React Native and Node 22+. On Node 18–21 pass
 * `WebSocketImpl` (e.g. from the `ws` package).
 */

import { Transport } from './http.js';
import { M91AuthError, M91ValidationError } from './exceptions.js';
import { DEFAULT_BASE_URL } from './platform.js';

// ── shapes ─────────────────────────────────────────────────────────────────

/** What `M91Platform.appToken()` returns and what your `getToken` hands back. */
export interface AppToken {
  token: string;
  expiresAt: string;
  /** Null when M91 runs without live events; the inbox then polls. */
  rtlayer: { url: string; channel: string; token: string } | null;
}

export type InboxSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface InboxResponseOption {
  label: string;
  /** SHARED takes the alert on for everyone; PERSONAL answers for this person only. */
  effect: 'SHARED' | 'PERSONAL';
  /** `note` and/or `attachment`, demanded before this answer can be sent. */
  required: string[];
  optional: string[];
  /** An https link to open when the option is tapped. */
  url?: string;
  /**
   * true: `respond()` refuses this option with NEEDS_CONFIRMATION. Open the link
   * from `confirmLink()` instead; the sender's server records the answer.
   */
  confirm?: true;
}

/**
 * A file on an alert or an answer. On an alert, the sender's own link as given
 * (`size` null, `type` guessed from the name or null). On an answer, a copy M91
 * stores, with its real type and size.
 */
export interface InboxAttachment {
  id: string;
  url: string;
  name: string | null;
  /** MIME type: images render inline; PDF, audio and video open in a viewer. */
  type: string | null;
  size: number | null;
}

/** One row of `needsMe()`, `taken()` and `closed()`. */
export interface InboxAlert {
  _id: string;
  title: string;
  description: string | null;
  severity: InboxSeverity;
  status: 'OPEN' | 'RESOLVED';
  channelId: string | null;
  channelName: string | null;
  createdAt: string;
  resolvedAt: string | null;
  responseOptions: InboxResponseOption[];
  /** Set once somebody gives a SHARED answer. */
  decision: { label: string | null; by?: string | null; at: string | null } | null;
  /** RESPONDED once this person answered; anything else means not yet. */
  myState: string | null;
}

/** `get()`, `respond()` and every live event's `alert`. */
export interface InboxAlertDetail extends InboxAlert {
  sentBy: string | null;
  isAutoClose: boolean;
  /** Whether the built-in Other answer (`optionIndex` -1, PERSONAL) is offered. */
  other: boolean;
  attachments: InboxAttachment[];
  responses: Array<{
    name: string | null;
    label: string;
    effect: 'SHARED' | 'PERSONAL';
    optionIndex: number;
    at: string;
    note: string | null;
    attachments: InboxAttachment[];
    /** Null when answered in the M91 app, else the client app's name. */
    via: string | null;
  }>;
  /**
   * Whether this person may close it now: show Close only when true. The M91
   * app's rule, from the server: false only while a SHARED answer is still up
   * for grabs (the channel's owner may always close).
   */
  canClose: boolean;
}

export type InboxSound = 'm91_alert' | 'm91_alert_still_waiting';

export type InboxEvent =
  /** Raised, and this person is a recipient. Ring: play `sound`. */
  | { type: 'alert.created'; sound: InboxSound; at: string; alert: InboxAlertDetail }
  /** Still unanswered; the phone just re-rang. Ring again: play `sound`. */
  | { type: 'alert.reminder'; sound: InboxSound; at: string; alert: InboxAlertDetail }
  /** Somebody answered. If `alert.decision` is set or this person answered, stop ringing. */
  | { type: 'alert.answered'; sound: null; at: string; alert: InboxAlertDetail }
  /** Resolved. Stop ringing and close any notification for it. */
  | { type: 'alert.closed'; sound: null; at: string; alert: InboxAlertDetail }
  /**
   * The open alerts that need this person, re-read after every (re)connect and
   * on each poll. Live delivery is at most once, so this is how anything
   * missed while offline comes back: treat it as the truth and redraw.
   */
  | { type: 'sync'; alerts: InboxAlert[] };

/** Filters every list takes. All optional; they combine with AND. */
export interface InboxListOptions {
  /** 1-based. Default 1. */
  page?: number;
  /** 10–100. Default 20. */
  limit?: number;
  /** Words in the title or description, up to 120 characters. */
  search?: string;
  /** Any of these severities. */
  severity?: InboxSeverity[];
  /** Any of these channels (ids from an alert's `channelId`), up to 50. Narrows, never widens. */
  channelId?: string[];
  /** Raised on or after this time (ISO 8601). */
  from?: string;
  /** Raised on or before this time (ISO 8601). */
  to?: string;
}

export interface InboxOptions {
  /** Your function: ask YOUR server for a fresh app token for the signed-in user. */
  getToken: () => Promise<AppToken>;
  baseUrl?: string;
  /** Default: the global WebSocket. Required on Node 18–21. */
  WebSocketImpl?: typeof WebSocket;
  /** Poll interval when live events are off. Default 15 s. */
  pollMs?: number;
  fetchImpl?: typeof fetch;
}

export interface SubscribeOptions {
  /** A connection problem worth showing; the inbox keeps retrying by itself. */
  onError?: (error: Error) => void;
  /** live, polling, or reconnecting: for a status dot in your UI. */
  onStatus?: (status: 'live' | 'polling' | 'reconnecting') => void;
}

// ── the client ─────────────────────────────────────────────────────────────

const REFRESH_EARLY_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 30_000;

export class M91Inbox {
  readonly baseUrl: string;
  private readonly getToken: () => Promise<AppToken>;
  private readonly WebSocketImpl: typeof WebSocket | undefined;
  private readonly pollMs: number;
  private readonly fetchImpl: typeof fetch | undefined;
  private current: AppToken | null = null;
  private pending: Promise<AppToken> | null = null;

  constructor(options: InboxOptions) {
    if (typeof options?.getToken !== 'function') {
      throw new M91ValidationError(
        'M91Inbox needs getToken: a function that asks YOUR server for a fresh app token (M91Platform.appToken) for the signed-in user.',
      );
    }
    this.getToken = options.getToken;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.WebSocketImpl = options.WebSocketImpl ?? (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
    this.pollMs = options.pollMs ?? 15_000;
    this.fetchImpl = options.fetchImpl;
  }

  // ── token ──

  /** A token with at least five minutes left, fetched from your server when not. */
  async token(force = false): Promise<AppToken> {
    const fresh = this.current && Date.parse(this.current.expiresAt) - Date.now() > REFRESH_EARLY_MS;
    if (fresh && !force) return this.current as AppToken;
    // One request at a time: a burst of calls at expiry shares one refresh.
    if (!this.pending) {
      this.pending = this.getToken()
        .then((t) => {
          if (!t || typeof t.token !== 'string' || !t.token.startsWith('m91at_')) {
            throw new M91ValidationError(
              'getToken() must resolve to what M91Platform.appToken() returned on your server: { token: "m91at_…", expiresAt, rtlayer }.',
            );
          }
          this.current = t;
          return t;
        })
        .finally(() => {
          this.pending = null;
        });
    }
    return this.pending;
  }

  private async call<T>(method: string, path: string, body?: unknown, query?: Record<string, string>): Promise<T> {
    const send = async (t: AppToken) =>
      new Transport({
        headers: { authorization: `Bearer ${t.token}` },
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      }).request({ method, url: `${this.baseUrl}/api/v1${path}`, body, query }) as Promise<T>;

    try {
      return await send(await this.token());
    } catch (error) {
      // Expired between our check and the server's, or revoked and re-issued:
      // one forced refresh, then let it fail for real.
      if (error instanceof M91AuthError) return send(await this.token(true));
      throw error;
    }
  }

  // ── reads and writes ──

  private list(path: string, options: InboxListOptions): Promise<InboxAlert[]> {
    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries(options)) {
      if (v === undefined || v === null) continue;
      query[k] = Array.isArray(v) ? v.join(',') : String(v);
    }
    return this.call<InboxAlert[]>('GET', `/inbox/${path}`, undefined, Object.keys(query).length ? query : undefined);
  }

  /**
   * What this person must deal with now: open, nobody took it, and they have
   * not answered. Exactly the alerts that should ring. Newest raised first.
   */
  needsMe(options: InboxListOptions = {}): Promise<InboxAlert[]> {
    return this.list('needs-me', options);
  }

  /**
   * Open, but somebody took it with a SHARED answer: this person or another.
   * `decision` says what and when; `get()` says who. Most recently changed first.
   */
  taken(options: InboxListOptions = {}): Promise<InboxAlert[]> {
    return this.list('taken', options);
  }

  /** Resolved: the history. Most recently changed first. */
  closed(options: InboxListOptions = {}): Promise<InboxAlert[]> {
    return this.list('closed', options);
  }

  /** One alert, with every response and who gave it. Does NOT mark it seen. */
  async get(alertId: string): Promise<InboxAlertDetail> {
    return this.call<InboxAlertDetail>('GET', `/inbox/${encodeURIComponent(alertId)}`);
  }

  /**
   * The person looked at it. Call when an alert is OPENED on screen: it pauses
   * their phone's re-rings for three minutes, and for HIGH it counts as opened,
   * so no phone call is placed while they read.
   */
  async seen(alertId: string): Promise<void> {
    await this.call('POST', `/inbox/${encodeURIComponent(alertId)}/seen`);
  }

  /**
   * Close the alert, as the M91 app's Close does: it ends for everyone, stops
   * every phone and app ringing, and moves to `closed()`. Final. Call only when
   * `alert.canClose`; otherwise refused with code CLOSE_NOT_ALLOWED (somebody
   * has to take it first). ALREADY_CLOSED when it closed meanwhile.
   */
  async close(alertId: string): Promise<InboxAlertDetail> {
    return this.call('POST', `/inbox/${encodeURIComponent(alertId)}/close`);
  }

  /**
   * The link to open for an option with `confirm: true`: its `url` with an
   * `m91_token` naming this person and this alert. Records nothing; the sender's
   * server records the answer with `POST /api/v1/alerts/respond` once the action
   * is done in their app. Pauses this person's re-rings for three minutes.
   * Refusals: NOT_A_CONFIRM_OPTION, ALREADY_CLOSED, ALREADY_CLAIMED,
   * ALREADY_RESPONDED, USER_NOT_IN_RESOLVER_GROUP.
   */
  async confirmLink(alertId: string, optionIndex: number): Promise<string> {
    const data = await this.call<{ url: string }>('POST', `/inbox/${encodeURIComponent(alertId)}/link`, { optionIndex });
    return data.url;
  }

  /**
   * Answer, as this person. `optionIndex` is the position in
   * `alert.responseOptions`; -1 is the built-in Other (PERSONAL; the API
   * accepts it without a note, but ask the person to write one).
   *
   * Final: an answer cannot be changed, and a SHARED one stands everyone else
   * down. Refusals arrive as M91ForbiddenError with a readable message and a
   * `code`: ALREADY_RESPONDED, ALREADY_CLAIMED, ALREADY_CLOSED,
   * UNKNOWN_RESPONSE_OPTION, OTHER_NOT_OFFERED, NOTE_REQUIRED,
   * ATTACHMENT_REQUIRED, ATTACHMENT_REFUSED, NEEDS_CONFIRMATION.
   *
   * An option with `confirm: true` cannot be answered here: it is refused with
   * NEEDS_CONFIRMATION. Open the link from `confirmLink()` instead; the answer
   * is recorded when the sender's server confirms it. An option with `url` and no
   * `confirm` is answered normally; open `url` after answering.
   *
   * Every answer may carry one file, and must where the option's `required`
   * includes `attachment`: `attachmentKey` from `upload()`, or `attachmentUrl`,
   * an https link M91 fetches and keeps a copy of.
   */
  async respond(
    alertId: string,
    optionIndex: number,
    options: { note?: string; attachmentKey?: string; attachmentUrl?: string } = {},
  ): Promise<InboxAlertDetail & { closed: boolean; duplicate?: boolean }> {
    const body: Record<string, unknown> = { optionIndex };
    if (options.note) body.note = options.note;
    if (options.attachmentKey) body.attachmentKey = options.attachmentKey;
    else if (options.attachmentUrl) body.attachmentUrl = options.attachmentUrl;
    return this.call('POST', `/inbox/${encodeURIComponent(alertId)}/respond`, body);
  }

  /**
   * Uploads one file for an answer and returns its `attachmentKey`, to pass to
   * `respond()`. The file goes straight to storage; nothing is attached until
   * you answer. Images (JPEG, PNG, WebP, HEIC, GIF) up to 2 MB: shrink larger
   * ones first. PDF up to 5 MB; audio and video (MP3, M4A, AAC, MP4, MOV) up to
   * 25 MB. A file over the limit throws M91ValidationError before uploading;
   * a type M91 does not accept is refused with ATTACHMENT_REFUSED.
   */
  async upload(alertId: string, file: Blob | ArrayBuffer | Uint8Array, contentType: string): Promise<string> {
    const signed = await this.call<{ key: string; uploadUrl: string; headers: Record<string, string>; maxBytes: number }>(
      'POST',
      `/inbox/${encodeURIComponent(alertId)}/attachments`,
      { contentType },
    );
    const size = file instanceof Blob ? file.size : file.byteLength;
    if (size > signed.maxBytes) {
      throw new M91ValidationError(`That file is ${size} bytes; the limit for ${contentType} is ${signed.maxBytes}.`);
    }
    const put = await (this.fetchImpl ?? fetch)(signed.uploadUrl, {
      method: 'PUT',
      headers: signed.headers, // verbatim: the signature covers them
      body: file as BodyInit,
    });
    if (!put.ok) throw new M91ValidationError(`Upload refused by storage (${put.status}).`);
    return signed.key;
  }

  // ── live ──

  /**
   * Live events for the signed-in person. Returns a function that stops them.
   *
   * Emits `sync` first and after every reconnect (the list, re-read), then
   * `alert.created` / `alert.reminder` / `alert.answered` / `alert.closed` as
   * they happen. Reconnects by itself with a fresh token, forever, until
   * stopped. Falls back to polling when M91 has live events off.
   */
  subscribe(onEvent: (event: InboxEvent) => void, options: SubscribeOptions = {}): () => void {
    let stopped = false;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let backoff = 1000;

    const report = (error: unknown) => {
      if (!stopped) options.onError?.(error instanceof Error ? error : new Error(String(error)));
    };
    const emit = (event: InboxEvent) => {
      if (stopped) return;
      try {
        onEvent(event);
      } catch (error) {
        report(error); // your handler threw; the feed carries on
      }
    };
    const sync = async () => emit({ type: 'sync', alerts: await this.needsMe({ limit: 100 }) });
    const later = (fn: () => void, ms: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(fn, ms);
    };

    const retry = () => {
      if (stopped) return;
      options.onStatus?.('reconnecting');
      later(start, backoff);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    };

    const poll = async () => {
      if (stopped) return;
      options.onStatus?.('polling');
      try {
        await sync();
      } catch (error) {
        report(error);
      }
      later(start, this.pollMs);
    };

    const start = async () => {
      if (stopped) return;
      let t: AppToken;
      try {
        t = await this.token();
      } catch (error) {
        report(error);
        return retry();
      }
      if (!t.rtlayer) return poll();
      if (!this.WebSocketImpl) {
        report(new Error('No WebSocket available. On Node 18–21 pass WebSocketImpl (e.g. from the "ws" package).'));
        return poll();
      }

      const live = t.rtlayer;
      const ws = new this.WebSocketImpl(`${live.url}?token=${encodeURIComponent(live.token)}`);
      socket = ws;

      ws.onopen = () => {
        backoff = 1000;
        options.onStatus?.('live');
        // Catch up on anything raised while we were not connected.
        sync().catch(report);
        // Reconnect with a fresh token before this one lapses; RTLayer closes
        // nothing by itself when a token expires mid-connection, but the next
        // reconnect would fail.
        const msLeft = Date.parse(t.expiresAt) - Date.now() - REFRESH_EARLY_MS;
        later(() => ws.close(), Math.max(msLeft, 60_000));
      };

      ws.onmessage = (frame: MessageEvent) => {
        let data: { channel?: string; message?: unknown; status?: string };
        try {
          data = JSON.parse(String(frame.data));
        } catch {
          return;
        }
        // {"status":"connected"} and error frames carry `status`; only our own
        // channel carries events. Anything else is not for us.
        if (data.status || data.channel !== live.channel) return;
        try {
          const event = typeof data.message === 'string' ? JSON.parse(data.message) : data.message;
          if (event && typeof event.type === 'string' && event.alert) emit(event as InboxEvent);
        } catch (error) {
          report(error);
        }
      };

      ws.onerror = () => report(new Error('Live connection error; reconnecting.'));
      ws.onclose = () => {
        if (socket !== ws) return;
        socket = null;
        if (stopped) return;
        // Likely an expired or rejected token: start fresh rather than replay it.
        this.current = null;
        retry();
      };
    };

    start();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (socket) {
        const s = socket;
        socket = null;
        s.close();
      }
    };
  }
}

// ── sounds ─────────────────────────────────────────────────────────────────

/**
 * The two M91 alert sounds, hosted. Use these and no others, so a person hears
 * the same alert on their phone and in your app: `m91_alert` for the first
 * ring, `m91_alert_still_waiting` for reminders. Every event names its own
 * `sound`, so `M91_SOUNDS[event.sound]` is all an app needs.
 *
 * The files also ship in this package under `sounds/` for bundling offline;
 * `@msg91comm/m91/sounds` gives their paths on disk (Node and Electron only).
 */
export const M91_SOUNDS: Record<InboxSound, string> = {
  m91_alert: `${DEFAULT_BASE_URL}/sounds/m91_alert.mp3`,
  m91_alert_still_waiting: `${DEFAULT_BASE_URL}/sounds/m91_alert_still_waiting.mp3`,
};
