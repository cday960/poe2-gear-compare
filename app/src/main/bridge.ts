// Keeps one headless Path of Building process alive and talks to it over JSON lines.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import type { BridgeStatus, CharacterInfo, CompareResult, DefenceInfo, PobConfig, PriceItem, PricePart, PriceTrait, SkillInfo, UpgradeChoice, UpgradeOptions, UpgradePlan, UpgradeRequest, WeaponSetMode } from "../shared/types";
import { paths } from "./paths";

interface Pending {
  resolve: (msg: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const REQUEST_TIMEOUT_MS = 30_000;
const RESTART_DELAY_MS = 2_000;

export class PobBridge extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private stderrTail = "";
  private stopping = false;
  private restartTimer?: NodeJS.Timeout;
  private readyWaiters: Array<() => void> = [];
  status: BridgeStatus = "stopped";
  lastError?: string;

  start(): void {
    this.stopping = false;
    this.setStatus("starting");

    // A system-wide Lua install's search paths must not leak into PoB.
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^LUA_(C?PATH|INIT)/i.test(k)) delete env[k];

    const child = spawn(paths.luajit, [paths.bridgeScript], {
      cwd: paths.pobDir,
      env,
      windowsHide: true,
    });
    this.child = child;

    child.stderr.on("data", (d) => {
      this.stderrTail = (this.stderrTail + d).slice(-4000);
    });
    createInterface({ input: child.stdout }).on("line", (line) => this.onLine(line));
    child.on("error", (err) => this.fail(`Could not start PoB: ${err.message}`));
    child.on("exit", (code) => {
      this.child = undefined;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error("PoB process exited"));
      }
      this.pending.clear();
      if (this.stopping) {
        this.setStatus("stopped");
        return;
      }
      this.fail(`PoB exited (code ${code}). ${this.lastLogLine()}`);
      this.restartTimer = setTimeout(() => this.start(), RESTART_DELAY_MS);
    });
  }

  stop(): void {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    this.child?.stdin.end();
    this.child?.kill();
  }

  /** Stop and wait until the process is gone, so its files can be replaced. */
  async stopAndWait(): Promise<void> {
    const child = this.child;
    const gone = child && new Promise<void>((res) => child.once("exit", () => res()));
    this.stop();
    await gone;
  }

  /** Resolves once the PoB process has booted. */
  whenReady(): Promise<void> {
    if (this.status === "ready" || this.status === "loading") return Promise.resolve();
    if (this.status === "error") return Promise.reject(new Error(this.lastError ?? "PoB is not running"));
    return new Promise((res) => this.readyWaiters.push(res));
  }

  async loadCharacter(
    path: string,
    config: PobConfig,
  ): Promise<{ character: CharacterInfo; skills: SkillInfo[]; defence: DefenceInfo }> {
    await this.whenReady();
    this.setStatus("loading");
    try {
      return await this.call("load", { path, config });
    } finally {
      if (this.child) this.setStatus("ready");
    }
  }

  /** Change config on the loaded character; returns refreshed skills and defences. */
  async setConfig(config: PobConfig): Promise<{ skills: SkillInfo[]; defence: DefenceInfo }> {
    await this.whenReady();
    return this.call("config", { config });
  }

  /** autoSkills: the user picked none, so each weapon set shows its own top skills. */
  async compare(itemText: string, skills: string[], autoSkills: boolean, weaponSets: WeaponSetMode): Promise<CompareResult> {
    await this.whenReady();
    return this.call("compare", { itemText, skills, autoSkills, weaponSets });
  }

  // --- upgrade finder (upgrades.lua)
  async upgradeOptions(): Promise<UpgradeOptions> {
    await this.whenReady();
    return this.call("upgradeSlots", {});
  }

  async upgradePlan(req: UpgradeRequest, skills: string[]): Promise<UpgradePlan> {
    await this.whenReady();
    return this.call("upgradePlan", { slot: req.slot, itemType: req.itemType, base: req.base, grants: req.grants, defences: req.defences, rarity: req.rarity, unique: req.unique, skills, mustHave: req.mustHave, goal: req.goal, resists: req.resists, attributes: req.attributes });
  }

  /** Starts on the search for another choice of affixes from the last plan. Then upgradeStep. */
  async upgradeRefine(choice: UpgradeChoice): Promise<void> {
    await this.whenReady();
    await this.call("upgradeRefine", { set: choice.set + 1, off: choice.off.map((i) => i + 1) });
  }

  /** Works on the plan for a moment. Call until it's done; other requests are answered in between. */
  upgradeStep(): Promise<any> {
    return this.call("upgradeStep", {});
  }

  async rateListings(req: Pick<UpgradeRequest, "slot" | "goal" | "resists" | "attributes" | "defences">, skills: string[], listings: unknown[]): Promise<any[]> {
    return (await this.call("rateListings", { slot: req.slot, goal: req.goal, resists: req.resists, attributes: req.attributes, defences: req.defences, skills, listings })).results;
  }

  // --- price check (pricing.lua)
  async priceItem(itemText: string): Promise<PriceItem> {
    await this.whenReady();
    return this.call("priceItem", { itemText });
  }

  async priceListings(listings: unknown[]): Promise<Array<{ traits?: PriceTrait[]; parts?: PricePart[]; error?: string }>> {
    return (await this.call("priceListings", { listings })).results;
  }

  async priceStats(): Promise<Array<[string, string]>> {
    await this.whenReady();
    return (await this.call("priceStats", {})).stats;
  }

  private call(cmd: string, args: Record<string, unknown>): Promise<any> {
    const child = this.child;
    if (!child) return Promise.reject(new Error("PoB is not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`PoB did not answer "${cmd}" within ${REQUEST_TIMEOUT_MS / 1000}s`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        timer,
        reject,
        resolve: (msg) => (msg.ok ? resolve(msg) : reject(new Error(msg.error ?? "PoB error"))),
      });
      child.stdin.write(JSON.stringify({ id, cmd, ...args }) + "\n");
    });
  }

  private onLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // not protocol output
    }
    if (msg.event === "ready") {
      this.setStatus("ready");
      this.readyWaiters.splice(0).forEach((w) => w());
      return;
    }
    if (msg.event === "fatal") {
      this.fail(String(msg.error ?? "PoB failed to start").split("\n").filter(Boolean).slice(0, 2).join(" "));
      return;
    }
    const p = this.pending.get(msg.id);
    if (p) {
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      p.resolve(msg);
    }
  }

  private fail(message: string): void {
    this.lastError = message;
    this.setStatus("error");
  }

  private setStatus(status: BridgeStatus): void {
    this.status = status;
    if (status !== "error") this.lastError = undefined;
    this.emit("status", status);
  }

  private lastLogLine(): string {
    return this.stderrTail.trim().split("\n").pop() ?? "";
  }
}
