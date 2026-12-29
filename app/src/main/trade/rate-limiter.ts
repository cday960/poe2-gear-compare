// Keeps requests to the trade site under its rate limits. The rules come from the site's own
// headers on every reply and can change at any time:
//   X-Rate-Limit-Policy: trade-search-request-limit
//   X-Rate-Limit-Rules: Ip
//   X-Rate-Limit-Ip: 5:10:60,15:60:300        max requests : seconds : penalty seconds
//   X-Rate-Limit-Ip-State: 1:10:0,1:60:0      requests counted : seconds : seconds still locked out
//
// The site counts per internet address, so a browser or another tool shares the same allowance.
// That's why the site's own count is believed over ours, and why we stay well below the maximum.
// The history is saved, so restarting the app doesn't forget requests just made.

export interface Rule {
  max: number;
  period: number;
  penalty: number;
}

export interface LimiterState {
  /** Rules last seen per policy. */
  rules: Record<string, Rule[]>;
  /** When requests were made per policy (ms since epoch). */
  hits: Record<string, number[]>;
  /** Kind of request -> policy name, once the site has told us. */
  policies: Record<string, string>;
  /** No requests at all before this time: the site told us to wait. */
  blockedUntil: number;
}

/** Used until the site has told us its rules. Deliberately slower than any seen so far. */
const FIRST_RULES: Rule[] = [
  { max: 3, period: 15, penalty: 60 },
  { max: 10, period: 90, penalty: 300 },
  { max: 20, period: 400, penalty: 1800 },
];
/** Share of the allowance we use. The rest is for the user's browser and other tools. */
const SHARE = 0.7;
/** Extra time on every window, for clock differences and requests in transit. */
const MARGIN_MS = 1500;
/** Never faster than this, whatever the rules say. */
const MIN_GAP_MS = 2000;
const DEFAULT_BLOCK_S = 300;
/**
 * The site also turns an address away for 10 minutes without naming a limit. Seen after about 36
 * requests of both kinds in 5 minutes, the browser's included. So: a limit of our own on all together.
 */
const OVERALL = { max: 30, period: 300 };

const empty = (): LimiterState => ({ rules: {}, hits: {}, policies: {}, blockedUntil: 0 });

const triples = (header: string | null): number[][] =>
  (header ?? "")
    .split(",")
    .map((part) => part.trim().split(":").map(Number))
    .filter((t) => t.length === 3 && t.every((n) => Number.isFinite(n) && n >= 0));

export class RateLimiter {
  private state: LimiterState;
  private now: () => number;
  private save: (s: LimiterState) => void;
  private overall: { max: number; period: number };

  constructor(opts: { now?: () => number; saved?: unknown; save?: (s: LimiterState) => void; overall?: { max: number; period: number } } = {}) {
    this.now = opts.now ?? Date.now;
    this.save = opts.save ?? (() => {});
    this.overall = opts.overall ?? OVERALL;
    this.state = { ...empty(), ...(opts.saved && typeof opts.saved === "object" ? (opts.saved as LimiterState) : {}) };
  }

  /** ms left of a lock-out by the site, 0 if there is none. */
  blockedFor(): number {
    return Math.max(0, this.state.blockedUntil - this.now());
  }

  /** ms to wait before the next request of this kind may go out. */
  waitFor(kind: string): number {
    const now = this.now();
    const policy = this.policy(kind);
    const hits = this.state.hits[policy] ?? [];
    let until = this.state.blockedUntil;
    // One gap for all kinds together.
    const latest = Math.max(0, ...Object.values(this.state.hits).flat());
    if (latest) until = Math.max(until, latest + MIN_GAP_MS);
    for (const rule of this.rulesFor(policy)) {
      const window = rule.period * 1000 + MARGIN_MS;
      const allowed = Math.max(1, Math.floor(rule.max * SHARE));
      const recent = hits.filter((t) => t > now - window);
      // Wait until enough of them are out of the window for one more to fit.
      if (recent.length >= allowed) until = Math.max(until, recent[recent.length - allowed] + window);
    }
    const span = this.overall.period * 1000;
    const all = Object.values(this.state.hits).flat().filter((t) => t > now - span).sort((a, b) => a - b);
    if (all.length >= this.overall.max) until = Math.max(until, all[all.length - this.overall.max] + span);
    return Math.max(0, until - now);
  }

  /** Call right before sending: a request counts even if the reply never arrives. */
  sent(kind: string): void {
    this.add(this.policy(kind), 1);
    this.save(this.state);
  }

  /** Call with every reply, whatever its status. */
  received(kind: string, status: number, headers: { get(name: string): string | null }): void {
    const now = this.now();
    const name = headers.get("x-rate-limit-policy");
    if (name) this.rename(kind, name);
    const policy = this.policy(kind);

    const rules: Rule[] = [];
    const groups = (headers.get("x-rate-limit-rules") ?? "").split(",").map((r) => r.trim()).filter(Boolean);
    for (const group of groups) {
      for (const [max, period, penalty] of triples(headers.get(`x-rate-limit-${group}`))) {
        if (max > 0 && period > 0) rules.push({ max, period, penalty });
      }
    }
    if (rules.length) this.state.rules[policy] = rules;
    for (const group of groups) {
      // Shortest window first. If the site has seen more requests than we made, something else is
      // using the allowance too. Those not counted in a shorter window must be older than it.
      let newest = now;
      for (const [count, period, locked] of triples(headers.get(`x-rate-limit-${group}-state`)).sort((a, b) => a[1] - b[1])) {
        if (locked > 0) this.block(locked);
        const ours = (this.state.hits[policy] ?? []).filter((t) => t > now - period * 1000).length;
        if (count > ours) this.add(policy, count - ours, newest);
        newest = now - period * 1000;
      }
    }

    if (status === 429) {
      const retry = Number(headers.get("retry-after"));
      const worst = Math.max(0, ...this.rulesFor(policy).map((r) => r.penalty));
      this.block(retry > 0 ? retry : Math.max(worst, DEFAULT_BLOCK_S));
    }
    this.save(this.state);
  }

  /** No requests at all for this many seconds. */
  block(seconds: number): void {
    this.state.blockedUntil = Math.max(this.state.blockedUntil, this.now() + seconds * 1000 + MARGIN_MS);
    this.save(this.state);
  }

  private policy(kind: string): string {
    return this.state.policies[kind] ?? kind;
  }

  private rulesFor(policy: string): Rule[] {
    const rules = this.state.rules[policy];
    return rules?.length ? rules : FIRST_RULES;
  }

  /** The site named the policy for this kind: move what we counted so far over to that name. */
  private rename(kind: string, name: string): void {
    const old = this.policy(kind);
    if (old === name) return;
    this.state.policies[kind] = name;
    this.state.hits[name] = [...(this.state.hits[name] ?? []), ...(this.state.hits[old] ?? [])].sort((a, b) => a - b);
    delete this.state.hits[old];
  }

  private add(policy: string, count: number, at = this.now()): void {
    const now = this.now();
    const longest = Math.max(...[...this.rulesFor(policy), ...FIRST_RULES].map((r) => r.period)) * 1000 + MARGIN_MS;
    const hits = (this.state.hits[policy] ?? []).filter((t) => t > now - longest && t <= now);
    for (let i = 0; i < count; i++) hits.push(at);
    this.state.hits[policy] = hits.sort((a, b) => a - b);
  }
}
