// Talks to the trade site: one request at a time, always through the rate limiter.
//
// These endpoints aren't part of GGG's documented API and can change or go away. So: no login or
// cookies, no retries after an error, and if the site turns us away (rate limit, Cloudflare) we
// stop and stay away for a while instead of trying to get around it.
import type { RateLimiter } from "./rate-limiter";

export type RequestKind = "search" | "fetch";
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** An error whose message is meant for the user. */
export class TradeError extends Error {
  readonly code: "rate-limited" | "blocked" | "rejected" | "offline" | "stopped";
  constructor(code: TradeError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export interface SearchReply {
  id: string;
  total: number;
  result: string[];
}

const TIMEOUT_MS = 20_000;
/** How long to stay away after the site refused us without saying for how long. */
const REFUSED_BLOCK_S = 15 * 60;
export const FETCH_SIZE = 10;

export function inWords(ms: number): string {
  const s = Math.ceil(ms / 1000);
  if (s < 90) return `${s} second${s === 1 ? "" : "s"}`;
  return `${Math.ceil(s / 60)} minutes`;
}

const askedToPause = (ms: number) => `The trade site asked for a break: it told this app to pause. Try again in ${inWords(ms)}. Your browser may still work.`;

export class TradeClient {
  private queue: Promise<unknown> = Promise.resolve();
  /** When the last request was finished, for anyone. */
  lastSent = 0;
  private host: string;
  private limiter: RateLimiter;
  private fetch: Fetch;
  private log: (...parts: unknown[]) => void;

  constructor(host: string, limiter: RateLimiter, fetch: Fetch, log: (...parts: unknown[]) => void = () => {}) {
    this.log = log;
    this.host = host;
    this.limiter = limiter;
    this.fetch = fetch;
  }

  search(league: string, body: unknown, signal: AbortSignal, onWait: (ms: number) => void): Promise<SearchReply> {
    const url = `${this.host}/api/trade2/search/poe2/${encodeURIComponent(league)}`;
    return this.enqueue("search", url, { method: "POST", body: JSON.stringify(body) }, signal, onWait).then((r) => {
      if (typeof r?.id !== "string" || !Array.isArray(r.result)) throw new TradeError("rejected", "The trade site sent a reply this app doesn't understand.");
      return { id: r.id, total: Number(r.total) || r.result.length, result: r.result.filter((x: unknown) => typeof x === "string") };
    });
  }

  /** At most FETCH_SIZE listings per request. */
  listings(ids: string[], queryId: string, signal: AbortSignal, onWait: (ms: number) => void): Promise<any[]> {
    const list = ids.slice(0, FETCH_SIZE).map(encodeURIComponent).join(",");
    const url = `${this.host}/api/trade2/fetch/${list}?query=${encodeURIComponent(queryId)}&realm=poe2`;
    return this.enqueue("fetch", url, { method: "GET" }, signal, onWait).then((r) => (Array.isArray(r?.result) ? r.result.filter((x: any) => x?.item) : []));
  }

  private enqueue(kind: RequestKind, url: string, init: RequestInit, signal: AbortSignal, onWait: (ms: number) => void): Promise<any> {
    const run = this.queue.then(() => this.request(kind, url, init, signal, onWait));
    this.queue = run.catch(() => {});
    return run;
  }

  private async request(kind: RequestKind, url: string, init: RequestInit, signal: AbortSignal, onWait: (ms: number) => void): Promise<any> {
    for (;;) {
      if (signal.aborted) throw new TradeError("stopped", "Stopped.");
      const blocked = this.limiter.blockedFor();
      if (blocked > 0) throw new TradeError("rate-limited", askedToPause(blocked));
      const wait = this.limiter.waitFor(kind);
      if (wait <= 0) break;
      onWait(wait);
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, Math.min(wait, 1000));
        signal.addEventListener("abort", done);
      });
    }
    onWait(0);

    this.limiter.sent(kind);
    let res: Response;
    let text: string;
    try {
      res = await this.fetch(url, {
        ...init,
        headers: { Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}) },
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      this.limiter.received(kind, res.status, res.headers);
      if (!res.ok) {
        const limits = [...res.headers].filter(([name]) => /^(x-rate-limit|retry-after)/i.test(name)).map(([name, value]) => `${name}=${value}`);
        this.log(`trade: ${kind} answered ${res.status}`, limits.join(" "));
      }
      text = await res.text();
    } catch (err) {
      if (signal.aborted) throw new TradeError("stopped", "Stopped.");
      throw new TradeError("offline", `Couldn't reach the trade site: ${(err as Error).message}`);
    }

    if (res.status === 429) throw new TradeError("rate-limited", askedToPause(this.limiter.blockedFor()));
    this.lastSent = Date.now();
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      /* an HTML page: maintenance, or Cloudflare's check */
    }
    if (res.status === 401 || res.status === 403 || (!body && res.status !== 400)) {
      this.limiter.block(REFUSED_BLOCK_S);
      throw new TradeError("blocked", `The trade site refused the request (${res.status}). This app won't try again for ${inWords(REFUSED_BLOCK_S * 1000)}.`);
    }
    if (res.status >= 500) throw new TradeError("rejected", `The trade site had a problem of its own (error ${res.status}). Try again in a moment.`);
    if (!res.ok || body?.error) throw new TradeError("rejected", String(body?.error?.message ?? `The trade site answered with an error (${res.status}).`));
    return body;
  }
}
