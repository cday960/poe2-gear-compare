// Local connection for the browser addon (off by default, switched on in Settings).
//
// Any web page can try to talk to a port on this PC, so:
//  - it listens on 127.0.0.1 only and checks the Host header (DNS rebinding)
//  - it only answers a browser extension's Origin, which web pages can't fake
//  - an extension must be paired once with a short-lived code shown in Settings; it then
//    holds a random token that only works from that same extension
//  - no CORS headers are ever sent
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import type { AddonCompareResponse, AddonState } from "../shared/types";
import { log } from "./log";
import { paths } from "./paths";

export const ADDON_PORT = 47821;
const MAX_BODY = 32 * 1024;
const MAX_ITEM_TEXT = 8 * 1024;
const CODE_TTL_MS = 2 * 60 * 1000;
const CODE_ATTEMPTS = 5;
/** Firefox, or Chrome and browsers built on it. */
const EXTENSION_ORIGIN = /^(moz-extension:\/\/[0-9a-f-]{36}|chrome-extension:\/\/[a-p]{32})$/i;

interface Pairing {
  origin: string;
  tokenHash: string;
}

/** An error whose message is meant for the addon's user. */
export class AddonError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));

/** Emits "change" when the state shown in Settings changes. */
export class AddonServer extends EventEmitter {
  private server?: Server;
  private error?: string;
  private pairings: Pairing[] = [];
  private code?: { value: string; expiresAt: number; attemptsLeft: number };
  private codeTimer?: NodeJS.Timeout;

  constructor(
    private compare: (itemText: string) => Promise<AddonCompareResponse>,
    private port = ADDON_PORT,
  ) {
    super();
  }

  load(): void {
    try {
      const saved = JSON.parse(readFileSync(paths.addonPairingsFile, "utf8"));
      if (Array.isArray(saved)) {
        this.pairings = saved.filter((p) => typeof p?.origin === "string" && typeof p?.tokenHash === "string");
      }
    } catch {
      /* never paired */
    }
  }

  setEnabled(on: boolean): void {
    if (on === !!this.server) return;
    this.error = undefined;
    if (!on) {
      this.server?.close();
      this.server?.closeAllConnections();
      this.server = undefined;
      this.clearCode();
      log("addon: connection off");
      return;
    }
    const server = createServer((req, res) => void this.handle(req, res));
    this.server = server;
    server.requestTimeout = 10_000;
    server.on("error", (err: NodeJS.ErrnoException) => {
      if (this.server === server) this.server = undefined;
      this.error = err.code === "EADDRINUSE" ? `Port ${this.port} is already used by another program.` : err.message;
      log("addon: server error", this.error);
      this.emit("change");
    });
    server.listen(this.port, "127.0.0.1", () => {
      log("addon: listening on", `127.0.0.1:${this.port}`);
      this.emit("change");
    });
  }

  state(): AddonState {
    return {
      listening: !!this.server?.listening,
      error: this.error,
      paired: this.pairings.length,
      code: this.code?.value,
      codeExpiresAt: this.code?.expiresAt,
    };
  }

  /** Show a fresh one-time pairing code. */
  startPairing(): void {
    if (!this.server) return;
    this.clearCode();
    this.code = {
      value: String(randomInt(0, 1_000_000)).padStart(6, "0"),
      expiresAt: Date.now() + CODE_TTL_MS,
      attemptsLeft: CODE_ATTEMPTS,
    };
    this.codeTimer = setTimeout(() => this.clearCode(), CODE_TTL_MS);
    this.emit("change");
  }

  unpairAll(): void {
    this.pairings = [];
    this.save();
    log("addon: all pairings removed");
    this.emit("change");
  }

  private clearCode(): void {
    clearTimeout(this.codeTimer);
    this.code = undefined;
    this.emit("change");
  }

  private save(): void {
    mkdirSync(dirname(paths.addonPairingsFile), { recursive: true });
    writeFileSync(paths.addonPairingsFile, JSON.stringify(this.pairings, null, 2));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown) => {
      if (res.destroyed) return;
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(JSON.stringify(body));
    };
    try {
      const origin = req.headers.origin ?? "";
      if (req.headers.host !== `127.0.0.1:${this.port}` || !EXTENSION_ORIGIN.test(origin)) {
        throw new AddonError(403, "forbidden", "Only the PoE2 Gear Compare addon can connect.");
      }
      if (req.method !== "POST" || !/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
        throw new AddonError(400, "bad-request", "Expected a JSON POST.");
      }
      const body = await readJson(req);
      if (req.url === "/pair") return send(200, { ok: true, token: this.pair(origin, body.code) });

      this.authorise(origin, req.headers.authorization);
      if (req.url === "/status") return send(200, { ok: true });
      if (req.url === "/compare") {
        const text = body.itemText;
        if (typeof text !== "string" || !text.trim() || text.length > MAX_ITEM_TEXT) {
          throw new AddonError(400, "bad-request", "That listing couldn't be read as an item.");
        }
        return send(200, { ok: true, ...(await this.compare(text)) });
      }
      throw new AddonError(404, "not-found", "Unknown request.");
    } catch (err) {
      const known = err instanceof AddonError;
      if (!known) log("addon: request failed", (err as Error).message);
      send(known ? err.status : 500, {
        ok: false,
        code: known ? err.code : "error",
        error: (err as Error).message,
      });
    }
  }

  private pair(origin: string, typed: unknown): string {
    const c = this.code;
    if (!c || Date.now() > c.expiresAt) {
      throw new AddonError(403, "no-code", "No pairing code is active. Click “Pair addon” in the app's Settings first.");
    }
    if (typeof typed !== "string" || !same(typed.trim(), c.value)) {
      if (--c.attemptsLeft <= 0) this.clearCode();
      throw new AddonError(403, "wrong-code", this.code ? "That code doesn't match." : "Too many wrong codes. Get a new one from the app.");
    }
    const token = randomBytes(32).toString("base64url");
    this.pairings = [...this.pairings.filter((p) => p.origin !== origin), { origin, tokenHash: sha256(token) }];
    this.save();
    log("addon: paired");
    this.clearCode();
    return token;
  }

  private authorise(origin: string, header: string | undefined): void {
    const token = /^Bearer (.+)$/.exec(header ?? "")?.[1];
    const pairing = this.pairings.find((p) => p.origin === origin);
    if (!token || !pairing || !same(sha256(token), pairing.tokenHash)) {
      throw new AddonError(401, "not-paired", "This browser isn't paired with the app.");
    }
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new AddonError(413, "too-large", "Request too large.");
    chunks.push(chunk);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (v && typeof v === "object") return v;
  } catch {
    /* fall through */
  }
  throw new AddonError(400, "bad-request", "Invalid JSON.");
}
