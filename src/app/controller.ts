import { advise, BandReconnect, gatewayId, recordBand, type Advice } from "../domain/band";
import { LeaseSet, type Lease } from "../domain/leases";
import { Histogram, jitter, percentile } from "../domain/metrics";
import { initialMode, reduce, type Effect, type ModeInput, type ModeState, type Phase } from "../domain/mode";
import { noteFor, type WifiLogEvent } from "../domain/notes";
import { NotifyPolicy } from "../domain/notify-policy";
import { ProbeLedger } from "../domain/probes";
import { initialQT, qtReduce, type QTEffect, type QTInput, type QTState } from "../domain/quiettest";
import { summarize, type SessionSummary } from "../domain/session";
import { matchRules } from "../domain/triggers";
import { TrafficMeter, type Traffic } from "../domain/menubar";
import type { Update } from "../domain/version";
import type { Settings, SettingsStore } from "../adapters/settings-store";
import type { TelemetryStore } from "../adapters/telemetry-store";
import type { HelperCommand, HelperEvent, ProcInfo, WardenResponse, WardenStatus, WifiEvent } from "../shared/protocol";
import { t, type Key } from "../shared/strings";

export type HelperLike = {
  on(fn: (e: HelperEvent) => void): unknown;
  onRestart(fn: () => void): unknown;
  send(c: HelperCommand): void;
  start(): void;
  stop(): void;
  checkHealth(): void;
};
export type WardenLike = {
  request(req: any, timeoutMs?: number): Promise<WardenResponse>;
  superviseTick(getPid: () => Promise<number | null>, timeoutMs?: number): Promise<"ok" | "killed" | "unreachable">;
  lastStatus: WardenStatus | null;
  close(): void;
};

export type ViewEvent = { ts: number; kind: "interruption" | "restored" | "stall" | "info"; text: string; durationMs?: number; resolutionMs?: number; note?: string };

export type AppView = {
  phase: Phase;
  because: string[];
  paused: boolean;
  suppressed: boolean;
  lastError: string | null;
  privilege: boolean;
  wardenHealthy: boolean;
  /** The sudo rule is installed but the warden is not answering: restart it, no permission is missing. */
  wardenDown: boolean;
  recovering: boolean;
  wifi: WifiEvent | null;
  router: string | null;
  ping: { gw: number | null; ext: number | null };
  lossPct: number | null;
  jitter: number | null;
  late: number;
  provisional: boolean;
  interruptionsLastHour: number;
  /** Every router and external probe lost while Wi-Fi is up: likely a firewall (LuLu, Little Snitch) blocking the helper. */
  probesBlocked: boolean;
  /** macOS refuses to let the helper reach the router (Local Network privacy). */
  localNetworkBlocked: boolean;
  /** The warden still owes a restore (e.g. a failed `up` it keeps retrying). */
  restore: { pending: boolean; error: string | null };
  /** Bytes/s the Wi-Fi interface is moving right now (not link capacity). */
  traffic: Traffic | null;
  advice: Advice;
  reconnectIn: number | null;
  reconnecting: boolean;
  sparkline: { t: number; rtt: number | null }[];
  test: QTState;
  testSpikeMs: number;
  lastEvents: ViewEvent[];
  sessions: SessionSummary[];
  breakUntil: number | null;
  timedUntil: number | null;
  settings: Settings;
  version: string;
  update: {
    available: Update | null;
    status: "idle" | "checking" | "up-to-date" | "error";
    checkedAt: number | null;
    install: "idle" | "downloading" | "restarting" | "error";
    installError?: string;
  };
};

type Deps = {
  helper: HelperLike;
  warden: WardenLike;
  settings: SettingsStore;
  telemetry: TelemetryStore;
  notify: (title: string, body: string) => void;
  /** Wall clock (ms): telemetry, events, probe timestamps. */
  now?: () => number;
  /** Monotonic clock (ms): every deadline (leases, grace, freshness, rate limits). */
  mono?: () => number;
  gatewayKey: Uint8Array;
  wardenPid: () => Promise<number | null>;
  ruleInstalled: () => Promise<boolean>;
  macosMajor: number;
  installLoginAgent?: (on: boolean) => Promise<void>;
  version?: string;
  startLogStream?: (onEvent: (e: WifiLogEvent) => void) => { stop(): void };
};

const HOUR = 3_600_000;
const GW = "gw";
const QT_SPIKE_MS = 30;
const MONITOR_SPIKE_MS = 100;

type OpenSession = { start: number; triggers: Set<string>; hist: Histogram; max: number | null; spikes: number; sent: number; lost: number; interruptions: number; reenables0: number; notes: string[] };

/** Wires sensors → pure domain → warden effects. Single source of app state. */
export class Controller {
  private leases = new LeaseSet();
  private mode: ModeState = initialMode;
  private qt: QTState = initialQT;
  private ledger = new ProbeLedger({ deadlineMs: 1000, windowMs: 10 * 60_000 });
  private procs: ProcInfo[] = [];
  private inputActive: boolean | null = null;
  private wifi: WifiEvent | null = null;
  private router: { iface: string | null; ipv4: string | null; mac: string | null } = { iface: null, ipv4: null, mac: null };
  private targets = new Map<string, { name: string; intervalMs: number }>();
  /** Trigger keys the user switched off for this run of the app/process (pid:start). */
  private ignored = new Set<string>();
  private lastProcsAt: number;
  private lastInputAt: number;
  private stopped = false;
  private sleepingSince: number | null = null;
  private listeners = new Set<(v: AppView) => void>();
  private ops = new Set<Promise<unknown>>();
  private policy = new NotifyPolicy();
  private events: ViewEvent[] = [];
  private seenRecoveries = new Set<number>();
  private wifiSamples: WifiEvent[] = [];
  private logEvents: WifiLogEvent[] = [];
  private logStream: { stop(): void } | null = null;
  private session: OpenSession | null = null;
  private secondAcc = new Map<string, { count: number; sum: number; min: number; max: number; lost: number; late: number }>();
  private lastRestored = 0;
  private lastTickMono: number | null = null;
  private lanRefused = false;
  private update: AppView["update"] = { available: null, status: "idle", checkedAt: null, install: "idle" };
  private trafficMeter = new TrafficMeter();
  private traffic: Traffic | null = null;
  private lastPrune = 0;
  private bandReconnect = new BandReconnect();
  private reconnecting = false;
  private lastAdviceKind = "none";
  private timer: ReturnType<typeof setInterval> | null = null;
  private wardenHealthy = true;
  private ruleInstalled = false;
  private ruleCheckedAt = -Infinity;
  private readonly now: () => number;
  private readonly mono: () => number;
  private pendingCollections: { run: number; block: number; cond: "A" | "B"; from: number; to: number; at: number }[] = [];

  constructor(private d: Deps) {
    this.now = d.now ?? (() => Date.now());
    this.mono = d.mono ?? d.now ?? (() => performance.now());
    this.lastProcsAt = this.lastInputAt = this.mono();
    d.helper.on((e) => { if (!this.stopped) this.onHelperEvent(e); });
    d.helper.onRestart(() => {
      this.ledger.onHelperRestart(this.now());
      this.resendProbes(true);
    });
    this.applyExplainCuts();
  }

  private get s(): Settings {
    return this.d.settings.get();
  }

  private tr(key: Key, vars?: Record<string, string | number>) {
    return t(this.s.lang, key, vars);
  }

  async start() {
    this.d.helper.start();
    this.timer = setInterval(() => void this.tick(), 1000);
  }

  async stop() {
    this.stopped = true; // no more sensor or timer work; late hold tokens are released
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.mode.token !== null) await this.d.warden.request({ op: "release", token: this.mode.token }).catch(() => {});
    await this.idle();
    if (this.session) {
      this.checkInterruptions();
      this.closeSession();
    }
    this.logStream?.stop();
    this.d.helper.stop();
    this.d.telemetry.flush();
  }

  /** Resolves when all in-flight warden operations have settled (tests). */
  async idle() {
    while (this.ops.size) await Promise.allSettled([...this.ops]);
  }

  onChange(fn: (v: AppView) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed() {
    if (!this.listeners.size) return;
    const v = this.view();
    for (const fn of this.listeners) fn(v);
  }

  // ---------- leases ----------

  private reconcileLeases() {
    const now = this.mono();
    const desired = new Map<string, Lease>();
    if (!this.s.paused) {
      const matches = matchRules(this.s.rules, this.procs, this.inputActive);
      // Forget ignored triggers once their process is gone, so the next match counts again.
      for (const k of this.ignored) if (!matches.some((m) => m.key === k)) this.ignored.delete(k);
      for (const m of matches) if (!this.ignored.has(m.key))
        desired.set(m.key, { id: m.key, source: m.kind, label: m.label, since: now, sensorBound: true });
      if (this.s.inputTrigger && this.inputActive === true && !this.ignored.has("input"))
        desired.set("input", { id: "input", source: "input", label: this.tr("lease.input"), since: now, sensorBound: true });
    }
    let added = false;
    for (const l of this.leases.all()) if (l.sensorBound && !desired.has(l.id)) this.leases.remove(l.id);
    for (const [id, l] of desired) if (!this.leases.has(id)) { this.leases.add(l); added = true; }
    if (added && this.qtRunning()) this.qtInput({ kind: "trigger-started" });
    this.leasesChanged();
  }

  private leasesChanged(graceMs = this.s.graceMs) {
    const count = this.leases.active(this.mono()).length;
    if (count !== this.mode.leases) this.input({ kind: "leases-changed", activeCount: count, now: this.mono() }, graceMs);
  }

  // ---------- mode ----------

  private input(i: ModeInput, graceMs = this.s.graceMs) {
    const before = this.mode.phase;
    const { state, effects } = reduce(this.mode, i, { graceMs });
    this.mode = state;
    for (const e of effects) this.effect(e);
    if (before !== this.mode.phase) this.phaseChanged(before);
    this.changed();
  }

  private track<T>(p: Promise<T>) {
    this.ops.add(p);
    void p.finally(() => this.ops.delete(p));
    return p;
  }

  private effect(e: Effect) {
    const gen = this.mode.generation;
    switch (e.kind) {
      case "hold": {
        const qtRun = this.qtRunning() ? this.qt.run : null;
        this.track(
          this.d.warden.request({ op: "hold", ttlMs: 4000 }).then(
            (r) => {
              if (r.ok && r.token !== undefined) {
                if (this.stopped) {
                  this.track(this.d.warden.request({ op: "release", token: r.token }).catch(() => {}));
                  return;
                }
                this.input({ kind: "hold-ok", generation: e.generation, token: r.token });
                const accepted = this.mode.token === r.token && this.mode.generation === e.generation;
                if (accepted && qtRun !== null && this.qt.run === qtRun && this.leases.has("test")) this.qtInput({ kind: "hold-ack", run: qtRun, now: this.now() });
              } else {
                const err = r.ok ? "no-token" : r.error;
                this.input({ kind: "hold-failed", generation: e.generation, error: err, now: this.mono() });
                if (err === "no-privilege" && this.policy.allow("privilege", this.mono())) this.d.notify(this.tr("notify.privilege.title"), this.tr("notify.privilege.body"));
                if (this.qtRunning()) this.qtInput({ kind: "transition-failed", reason: err });
              }
            },
            (err) => {
              this.input({ kind: "hold-failed", generation: e.generation, error: String(err?.message ?? err), now: this.mono() });
              if (qtRun !== null && this.qt.run === qtRun && this.qtRunning()) this.qtInput({ kind: "transition-failed", reason: String(err?.message ?? err) });
            },
          ),
        );
        break;
      }
      case "renew":
        this.track(
          this.d.warden.request({ op: "renew", token: e.token }).then(
            (r) => { if (!r.ok && r.error === "lease-expired") this.input({ kind: "lease-expired", generation: gen }); },
            () => {},
          ),
        );
        break;
      case "release":
        if (e.token === null) break; // the late hold-ok will carry the token to release
        // The warden owns restoration: once it has dropped the lease it retries `up`
        // itself (status.lastError shows failures), and an unreachable warden lets the
        // dead-man lease expire. Either way this lease is over for the app.
        this.track(this.d.warden.request({ op: "release", token: e.token }).then(() => this.input({ kind: "released", generation: e.generation }), () => this.input({ kind: "released", generation: e.generation })));
        break;
      case "restore-now":
        this.track(this.d.warden.request({ op: "restore-now" }).catch(() => {}));
        break;
      case "rebuild-leases":
        for (const l of this.leases.all()) if (l.sensorBound) this.leases.remove(l.id);
        this.mode = { ...this.mode, leases: 0 };
        this.reconcileLeases(); // only fresh snapshots contribute (stale ones are cleared)
        break;
    }
  }

  private quietPhase(p = this.mode.phase) {
    return p === "activating" || p === "active" || p === "grace" || p === "airdrop-break";
  }

  private phaseChanged(before: Phase) {
    if (this.quietPhase() !== this.quietPhase(before)) this.resendProbes();
    this.reconcileSession();
  }

  /** A session exists exactly while quiet mode is held for a non-test reason. */
  private reconcileSession() {
    const owned = (this.mode.phase === "active" || this.mode.phase === "grace" || this.mode.phase === "airdrop-break") && this.leases.all().some((l) => l.source !== "test");
    if (owned && !this.session) {
      this.session = {
        start: this.now(), triggers: new Set(this.labels().filter((l) => l !== this.tr("lease.test"))), hist: new Histogram(), max: null, spikes: 0, sent: 0, lost: 0,
        interruptions: 0, reenables0: (this.d.warden.lastStatus as any)?.reenables ?? 0, notes: [],
      };
    } else if (owned && this.session) {
      for (const l of this.leases.all()) if (l.source !== "test") this.session.triggers.add(l.label);
    } else if (!owned && this.session) {
      this.checkInterruptions(); // finalize events before summarizing
      this.closeSession();
    }
  }

  private closeSession() {
    const s = this.session!;
    this.session = null;
    const reenables = ((this.d.warden.lastStatus as any)?.reenables ?? s.reenables0) - s.reenables0;
    const sum = summarize({ start: s.start, end: this.now(), triggers: [...s.triggers], hist: s.hist, max: s.max, spikes: s.spikes, interruptions: s.interruptions, sent: s.sent, lost: s.lost, awdlReenables: Math.max(0, reenables), notes: s.notes });
    this.d.telemetry.addSession(sum, s.hist.toJSON());
    if (s.interruptions > 0 && this.policy.allow("session", this.mono()))
      this.d.notify(this.tr("notify.session.title"), this.tr("notify.session.body", { count: s.interruptions, name: sum.triggers.join(", ") }));
  }

  private labels() {
    return this.leases.active(this.mono()).map((l) => l.label);
  }

  // ---------- public actions ----------

  manual(on: boolean, durationMs?: number) {
    this.leases.remove("manual");
    this.leases.remove("timed");
    if (on) {
      if (durationMs) this.leases.add({ id: "timed", source: "timed", label: this.tr("lease.timed", { min: Math.round(durationMs / 60_000) }), since: this.mono(), expiresAt: this.mono() + durationMs, sensorBound: false });
      else this.leases.add({ id: "manual", source: "manual", label: this.tr("lease.manual"), since: this.mono(), sensorBound: false });
      if (this.qtRunning()) this.qtInput({ kind: "trigger-started" });
      this.leasesChanged();
      return;
    }
    // Turning manual quiet off takes effect now: no grace period.
    this.leasesChanged(0);
    if (this.mode.phase === "grace") this.input({ kind: "tick", now: this.mono() }, 0);
  }

  /** The popover switch turned off: end quiet now and ignore currently running triggers until they end. */
  stopNow() {
    for (const l of this.leases.all()) if (l.sensorBound) this.ignored.add(l.id);
    for (const l of this.leases.all()) if (l.source !== "test") this.leases.remove(l.id);
    this.leasesChanged(0);
    if (this.mode.phase === "grace") this.input({ kind: "tick", now: this.mono() }, 0);
  }

  emergency() {
    // Restoring AirDrop cancels manual/timed quiet too; otherwise re-enabling would bring it right back.
    this.leases.remove("manual");
    this.leases.remove("timed");
    this.input({ kind: "emergency" });
  }

  reenable() {
    this.input({ kind: "reenable" });
  }

  airdropBreak(ms = 120_000) {
    this.input({ kind: "airdrop-break", now: this.mono(), ms });
  }

  async pause() {
    await this.updateSettings({ paused: true });
  }

  async resume() {
    await this.updateSettings({ paused: false });
  }

  async updateSettings(p: Partial<Settings>) {
    const before = this.s;
    const next = this.d.settings.update(p);
    if (p.launchAtLogin !== undefined && p.launchAtLogin !== before.launchAtLogin) await this.d.installLoginAgent?.(p.launchAtLogin);
    if (p.autoReconnect6 !== undefined || p.paused !== undefined) this.bandReconnect.resetCountdown();
    if (p.explainCuts !== undefined) this.applyExplainCuts();
    if (p.externalTarget !== undefined || p.extraTargets !== undefined) this.resendProbes();
    this.reconcileLeases();
    this.changed();
    return next;
  }

  cancelAutoReconnect() {
    this.bandReconnect.cancel();
    this.changed();
  }

  private autoEligible() {
    const mode = this.s.autoReconnect6;
    const w = this.wifi;
    const st = this.d.warden.lastStatus;
    if (mode === "off" || this.s.paused || this.sleepingSince !== null || this.reconnecting || this.qtRunning()
      || !this.wardenHealthy || !st || st.recovering || st.wifiPending
      || !w?.powerOn || !w.iface || w.iface !== this.router.iface || !this.router.ipv4
      || this.now() - w.ts > 8000 || w.band !== "5" || this.advice().kind !== "previously-6") return false;
    if (mode === "always") return this.mode.phase === "inactive" || this.mode.phase === "active";
    return mode === "idle" && this.mode.phase === "inactive" && this.inputActive === false
      && this.mono() - this.lastInputAt < 8000 && this.mono() - this.lastProcsAt < 5000
      && !matchRules(this.s.rules, this.procs, this.inputActive).length;
  }

  private checkReconnect() {
    const id = gatewayId(this.router.mac, this.d.gatewayKey);
    const action = this.bandReconnect.tick(id, this.wifi?.band ?? null, this.autoEligible(), this.mono());
    if (action === "warn") {
      this.d.notify(this.tr("notify.band.title", { band: "5" }), this.tr("ui.autoWarning", { seconds: 30 }));
    } else if (action === "reconnect") {
      void this.reconnectWifi({ automatic: true }).then((result) => {
        if (this.stopped) return;
        const text = result.ok ? this.tr("ui.reconnectedOn", { band: result.band ?? "—" })
          : result.error === "timeout" ? this.tr("ui.reconnectTimeout") : this.tr("set.failed", { error: result.error ?? "?" });
        this.d.notify(this.tr("s.auto6"), text);
      });
    }
  }

  async reconnectWifi(opts: { pollMs?: number; timeoutMs?: number; automatic?: boolean } = {}): Promise<{ ok: boolean; band?: string | null; error?: string }> {
    if (this.reconnecting) return { ok: false, error: "busy" };
    const token = opts.automatic && this.s.autoReconnect6 === "always" && this.mode.phase === "active" ? this.mode.token : null;
    if ((this.quietPhase() && token === null) || this.qtRunning()) return { ok: false, error: "quiet-active" };
    const before = this.wifi;
    const iface = before?.iface;
    if (!iface || !before.powerOn) return { ok: false, error: "no-wifi" };
    this.reconnecting = true;
    const started = this.now();
    this.bandReconnect.attempted(gatewayId(this.router.mac, this.d.gatewayKey), this.mono());
    const automatic = !!opts.automatic;
    let accepted = false;
    try {
      this.d.telemetry.addEvent({ ts: started, kind: "reconnect", data: { automatic, from: before.band } });
      const r = await this.track(this.d.warden.request({ op: "reconnect-wifi", iface, ...(token !== null && { token }) }).catch((e) => ({ ok: false as const, error: String(e?.message ?? e) })));
      if (!r.ok) return { ok: false, error: r.error };
      accepted = true;
      const end = performance.now() + (opts.timeoutMs ?? 20_000);
      // A cached pre-cycle association must never count as a successful reconnect.
      const stale = this.wifi;
      let requestedSnapshot = false;
      while (!this.stopped && performance.now() < end) {
        await Bun.sleep(opts.pollMs ?? 500);
        if (this.stopped) break;
        const st = await this.d.warden.request({ op: "status" }).then((x) => x.ok && x.status, () => null);
        if (!st || st.wifiPending) continue;
        if (this.wifi !== stale && this.wifi?.iface === iface && this.wifi.powerOn && this.wifi.band)
          return { ok: true, band: this.wifi.band };
        if (!requestedSnapshot) {
          this.d.helper.send({ v: 1, cmd: "snapshot" });
          requestedSnapshot = true;
        }
      }
      return { ok: false, error: "timeout" };
    } finally {
      if (accepted) this.ledger.onPause(started, this.now());
      this.reconnecting = false;
      if (!this.stopped) this.changed();
    }
  }

  /** Running app bundles, for the "add app" picker. */
  runningApps(): { name: string; path: string; bundle: string }[] {
    const seen = new Map<string, { name: string; path: string; bundle: string }>();
    for (const p of this.procs) {
      const i = p.path.indexOf(".app/");
      if (i < 0) continue;
      const bundle = p.path.slice(0, i + 4);
      if (seen.has(p.path)) continue;
      seen.set(p.path, { name: bundle.split("/").pop()!.replace(/\.app$/, ""), path: p.path, bundle });
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  setUpdate(u: Partial<AppView["update"]>) {
    this.update = { ...this.update, ...u };
    this.changed();
  }

  clearData() {
    this.d.telemetry.clearAll();
    this.events = [];
    this.ledger = new ProbeLedger({ deadlineMs: 1000, windowMs: 10 * 60_000 });
    this.seenRecoveries.clear();
    this.bandReconnect = new BandReconnect();
    this.wifiSamples = [];
    this.d.settings.update({ bandHistory: {} });
    this.changed();
  }

  startQuietTest() {
    this.qtInput({ kind: "start", now: this.now(), activeLeases: this.leases.active(this.mono()).length, inGrace: this.mode.phase === "grace", wifi: this.fingerprint() });
  }

  cancelQuietTest() {
    this.qtInput({ kind: "cancel" });
  }

  // ---------- quiet test ----------

  private qtRunning() {
    return ["arming-A", "A", "arming-B", "B"].includes(this.qt.phase);
  }

  private fingerprint() {
    return { band: this.wifi?.band ?? null, channel: this.wifi?.channel ?? null, router: this.router.ipv4 };
  }

  private qtInput(i: QTInput) {
    const { state, effects } = qtReduce(this.qt, i);
    this.qt = state;
    for (const e of effects) this.qtEffect(e);
    this.changed();
  }

  private qtEffect(e: QTEffect) {
    switch (e.kind) {
      case "set-probe-interval":
        this.resendProbes();
        break;
      case "test-hold":
        this.leases.add({ id: "test", source: "test", label: this.tr("lease.test"), since: this.mono(), sensorBound: false });
        this.leasesChanged();
        break;
      case "test-release":
        this.leases.remove("test");
        this.leasesChanged(0); // no grace between test blocks
        if (this.mode.phase === "grace") this.input({ kind: "tick", now: this.mono() }, 0);
        break;
      case "hand-over-release":
        this.leases.remove("test");
        this.leasesChanged();
        break;
      case "collect-block":
        // Probes sent near the boundary may still be awaiting their deadline;
        // statistics are taken once they have settled (or after a bounded wait).
        this.pendingCollections.push({ run: e.run, block: e.block, cond: e.cond, from: e.from, to: e.to, at: this.mono() });
        this.flushCollections();
        break;
    }
  }

  private flushCollections() {
    const gw = this.router.ipv4;
    const keep: typeof this.pendingCollections = [];
    for (const c of this.pendingCollections) {
      if (gw && this.ledger.pendingIn(gw, c.from, c.to) && this.mono() - c.at < 3000) { keep.push(c); continue; }
      const r = gw ? this.ledger.range(gw, c.from, c.to) : { sent: 0, lost: 0, replies: [] };
      const h = new Histogram();
      r.replies.forEach((x) => h.add(x));
      this.qtInput({
        kind: "block-stats", run: c.run, block: c.block,
        stats: { cond: c.cond, sent: r.sent, lost: r.lost, spikes: r.replies.filter((x) => x > QT_SPIKE_MS).length, p95: percentile(h, 0.95), max: r.replies.length ? Math.max(...r.replies) : null },
      });
    }
    this.pendingCollections = keep;
  }

  // ---------- probes ----------

  private intervalFor(name: string) {
    if (name === GW && this.qtRunning()) return 200;
    return this.quietPhase() ? 500 : 2000;
  }

  private desiredTargets() {
    const m = new Map<string, string>();
    if (!this.wifi?.iface || !this.router.ipv4) return m;
    m.set(this.router.ipv4, GW);
    if (this.s.externalTarget) m.set(this.s.externalTarget, "ext");
    for (const h of this.s.extraTargets) if (!m.has(h)) m.set(h, `hop:${h}`);
    return m;
  }

  private resendProbes(force = false) {
    const want = this.desiredTargets();
    const iface = this.wifi?.iface;
    for (const [target] of this.targets) if (!want.has(target)) {
      this.d.helper.send({ v: 1, cmd: "probe-stop", target });
      this.targets.delete(target);
    }
    for (const [target, name] of want) {
      const intervalMs = this.intervalFor(name);
      const cur = this.targets.get(target);
      if (!force && cur && cur.intervalMs === intervalMs) continue;
      this.targets.set(target, { name, intervalMs });
      this.d.helper.send({ v: 1, cmd: "probe-start", target, iface: iface!, intervalMs });
    }
  }

  // ---------- helper events ----------

  private onHelperEvent(e: HelperEvent) {
    switch (e.type) {
      case "procs":
        this.lastProcsAt = this.mono();
        this.procs = e.procs;
        this.reconcileLeases();
        return;
      case "proc-exit":
        this.procs = this.procs.filter((p) => !(p.pid === e.pid && p.start === e.start));
        this.reconcileLeases();
        return;
      case "proc-launch":
        if (!this.procs.some((p) => p.pid === e.pid)) this.procs = [...this.procs, { pid: e.pid, start: e.start, path: e.path, bundleId: e.bundleId }];
        this.reconcileLeases();
        return;
      case "input-active":
        this.lastInputAt = this.mono();
        this.inputActive = e.active;
        this.reconcileLeases();
        return;
      case "wifi": {
        const prev = this.wifi;
        this.wifi = e.iface ? e : null;
        this.wifiSamples.unshift(e);
        this.wifiSamples = this.wifiSamples.filter((w) => w.ts >= e.ts - 11 * 60_000);
        if (prev && prev.band !== e.band) {
          this.bandReconnect.resetCountdown();
          this.d.telemetry.addEvent({ ts: e.ts, kind: "band", data: { from: prev.band, to: e.band, channel: e.channel, rssi: e.rssi, reconnecting: this.reconnecting } });
        }
        if (this.wifi && this.wifi.iface === this.router.iface) {
          const id = gatewayId(this.router.mac, this.d.gatewayKey);
          const h = recordBand(this.s.bandHistory, id, this.wifi.band, this.now());
          if (h !== this.s.bandHistory && JSON.stringify(h[id!]?.bands) !== JSON.stringify(this.s.bandHistory[id!]?.bands)) this.d.settings.update({ bandHistory: h });
        }
        if (!this.wifi || prev?.iface !== this.wifi.iface) this.resendProbes(true);
        this.checkAdvice();
        this.changed();
        return;
      }
      case "router":
        if (this.router.mac !== e.mac || this.router.ipv4 !== e.ipv4) this.bandReconnect.resetCountdown();
        this.router = { iface: e.iface, ipv4: e.ipv4, mac: e.mac };
        this.resendProbes();
        this.changed();
        return;
      case "power":
        if (e.state === "will-sleep") {
          this.bandReconnect.resetCountdown();
          this.sleepingSince = this.now();
          this.input({ kind: "sleep" });
        } else {
          if (this.sleepingSince !== null) this.ledger.onPause(this.sleepingSince, this.now());
          this.sleepingSince = null;
          // Pre-sleep snapshots are stale: leases are rebuilt only from fresh sensor data.
          this.procs = [];
          this.inputActive = null;
          this.input({ kind: "wake", now: this.mono() });
        }
        return;
      case "net-change":
        return;
      case "traffic":
        this.traffic = this.trafficMeter.update(e.iface, e.rxBytes, e.txBytes, e.ts) ?? this.traffic;
        return;
      case "probe-sent":
      case "probe-result":
      case "probe-late":
      case "probe-send-failed":
        this.ledger.onEvent(e);
        if (e.target === this.router.ipv4) {
          // EHOSTUNREACH on send to a LAN address = Local Network permission denied.
          if (e.type === "probe-send-failed") this.lanRefused = e.error === "errno-65";
          else if (e.type === "probe-sent") this.lanRefused = false;
        }
        if (e.type === "probe-result") {
          this.accumulate(e);
          if (this.pendingCollections.length) this.flushCollections();
        }
        if (e.type === "probe-late") this.bucket(e.target).late++;
        return;
    }
  }

  private bucket(target: string) {
    let b = this.secondAcc.get(target);
    if (!b) this.secondAcc.set(target, (b = { count: 0, sum: 0, min: Infinity, max: 0, lost: 0, late: 0 }));
    return b;
  }

  private accumulate(e: Extract<HelperEvent, { type: "probe-result" }>) {
    const b = this.bucket(e.target);
    if (e.outcome === "reply" && e.rttMs !== undefined) {
      b.count++; b.sum += e.rttMs; b.min = Math.min(b.min, e.rttMs); b.max = Math.max(b.max, e.rttMs);
      if (this.session && e.target === this.router.ipv4) {
        this.session.sent++;
        this.session.hist.add(e.rttMs);
        this.session.max = Math.max(this.session.max ?? 0, e.rttMs);
        if (e.rttMs > MONITOR_SPIKE_MS) this.session.spikes++;
      }
    } else if (e.outcome === "lost") {
      b.lost++;
      if (this.session && e.target === this.router.ipv4) { this.session.sent++; this.session.lost++; }
    }
  }

  // ---------- tick ----------

  async tick() {
    if (this.stopped) return;
    const now = this.now();
    const mono = this.mono();
    // Ticks should arrive every second; a long gap means the app was throttled (App Nap)
    // and lease renewals were late. Recorded so it can be diagnosed after a match.
    if (this.lastTickMono !== null && mono - this.lastTickMono > 2500) {
      const gapMs = Math.round(mono - this.lastTickMono);
      this.events.unshift({ ts: now, kind: "stall", text: `${(gapMs / 1000).toFixed(1)} s` });
      this.d.telemetry.addEvent({ ts: now, kind: "stall", data: { gapMs } });
    }
    if (this.lastTickMono !== null && mono - this.lastTickMono > 5000) this.bandReconnect.resetCountdown();
    this.lastTickMono = mono;
    this.d.helper.checkHealth();
    // Sensor freshness is tracked per sensor: probe traffic never keeps triggers alive.
    let stale = false;
    if (mono - this.lastProcsAt > 30_000 && this.procs.length) { this.procs = []; stale = true; }
    if (mono - this.lastInputAt > 30_000 && this.inputActive !== null) { this.inputActive = null; stale = true; }
    if (stale) this.reconcileLeases();
    this.leasesChanged();
    this.checkInterruptions();
    this.input({ kind: "tick", now: mono });
    this.flushCollections();

    if (this.qtRunning()) {
      const awdlUp = this.d.warden.lastStatus?.awdlUp;
      if (awdlUp !== null && awdlUp !== undefined) this.qtInput({ kind: "awdl-observed", up: awdlUp, now });
      this.qtInput({ kind: "tick", now, wifi: this.fingerprint() });
    }

    const sup = this.d.warden.superviseTick(this.d.wardenPid).then(async (r) => {
      this.wardenHealthy = r === "ok";
      // Only the warden reports the privilege, so while it is down ask sudo (every 10 s).
      if (this.wardenHealthy) this.ruleCheckedAt = -Infinity;
      else if (this.mono() - this.ruleCheckedAt >= 10_000) {
        this.ruleCheckedAt = this.mono();
        this.ruleInstalled = await this.d.ruleInstalled();
      }
      const restored = this.d.warden.lastStatus?.restoredByWarden ?? 0;
      if (restored > this.lastRestored) {
        this.events.unshift({ ts: this.now(), kind: "restored", text: this.tr("notify.restored.body") });
        if (this.policy.allow("restored", this.mono())) this.d.notify(this.tr("notify.restored.title"), this.tr("notify.restored.body"));
      }
      this.lastRestored = restored;
    }, () => { this.wardenHealthy = false; });
    this.track(sup);
    this.checkReconnect();

    for (const [target, b] of this.secondAcc) {
      if (b.count || b.lost || b.late) this.d.telemetry.addSecond({ ts: now, target: this.targets.get(target)?.name ?? target, count: b.count, sum: b.sum, min: b.count ? b.min : 0, max: b.max, lost: b.lost, late: b.late });
    }
    this.secondAcc.clear();
    this.reconcileSession();
    if (now - this.lastPrune > HOUR) {
      this.d.telemetry.prune(now);
      this.lastPrune = now;
    }
    this.changed();
  }

  private checkInterruptions() {
    if (this.reconnecting) return;
    const gw = this.router.ipv4;
    if (!gw) return;
    const cutoff = this.now() - 11 * 60_000;
    for (const end of this.seenRecoveries) if (end < cutoff) this.seenRecoveries.delete(end);
    for (const it of this.ledger.interruptions(gw)) {
      // The leading probes age out one by one. Only the recovery reply
      // remains stable for the entire lifetime of this interruption.
      if (it.end === null || it.end < cutoff || this.seenRecoveries.has(it.end)) continue;
      this.seenRecoveries.add(it.end);
      const durationMs = it.end - it.start;
      const note = this.s.explainCuts ? noteFor({ start: it.start, end: it.end }, this.logEvents) : null;
      const logNote = note
        ? note.text === "none" ? this.tr("note.none")
          : note.text === "channel-change" ? this.tr("note.channel-change")
          : this.tr(`note.${note.text.replace("-before", "")}-${(note.deltaMs ?? 0) >= 0 ? "before" : "during"}` as Key, { ms: Math.round(Math.abs(note.deltaMs ?? 0)) })
        : undefined;
      const sample = this.wifiSamples.find((w) => w.ts <= it.start && it.start - w.ts <= 10_000);
      const band = sample?.band ?? null;
      const channel = sample?.channel ?? null;
      const ext = this.s.externalTarget ? this.ledger.range(this.s.externalTarget, it.start, it.end) : null;
      const external = ext ? { lost: ext.lost, sent: ext.sent } : null;
      const noteText = [
        band && [`${band} GHz`, channel && this.tr("ui.channel", { n: channel })].filter(Boolean).join(" · "),
        external && (external.sent ? this.tr("note.external", external) : this.tr("note.noExternal")),
        logNote,
      ].filter(Boolean).join(" · ");
      this.events.unshift({ ts: it.start, kind: "interruption", text: `≈${(durationMs / 1000).toFixed(1)} s`, durationMs, resolutionMs: it.resolutionMs, note: noteText });
      this.events = this.events.slice(0, 50);
      this.d.telemetry.addEvent({ ts: it.start, kind: "interruption", data: { durationMs, lostCount: it.lostCount, resolutionMs: it.resolutionMs, band, channel, rssi: sample?.rssi ?? null, external, note: note?.text ?? null } });
      if (this.session && it.start >= this.session.start) {
        this.session.interruptions++;
        if (noteText) this.session.notes.push(noteText);
        if (this.policy.allow("cut", this.mono()))
          this.d.notify(this.tr("notify.cut.title"), this.tr("notify.cut.body", { ms: Math.round(durationMs), name: [...this.session.triggers].join(", ") }));
      }
    }
  }

  private probesBlocked(now: number) {
    const dead = (target: string | null) => {
      if (!target) return true;
      const w = this.ledger.window(target, now);
      return w.sent >= 5 && w.replies.length === 0;
    };
    return !!this.wifi && !!this.router.ipv4 && dead(this.router.ipv4) && (!this.s.externalTarget || dead(this.s.externalTarget));
  }

  private checkAdvice() {
    const a = this.advice();
    if (a.kind === "previously-6" && !this.reconnecting && !this.autoEligible() && this.lastAdviceKind !== a.kind && this.policy.allow("band", this.mono()))
      this.d.notify(this.tr("notify.band.title", { band: a.current }), this.tr("notify.band.body"));
    this.lastAdviceKind = a.kind;
  }

  private advice(): Advice {
    return advise(this.s.bandHistory, gatewayId(this.router.mac, this.d.gatewayKey), this.wifi?.band ?? null);
  }

  private applyExplainCuts() {
    if (this.s.explainCuts && !this.logStream && this.d.startLogStream) {
      this.logStream = this.d.startLogStream((e) => {
        this.logEvents.push(e);
        const cutoff = this.now() - 10 * 60_000;
        this.logEvents = this.logEvents.filter((x) => x.ts >= cutoff);
      });
    } else if (!this.s.explainCuts && this.logStream) {
      this.logStream.stop();
      this.logStream = null;
      this.logEvents = [];
    }
  }

  // ---------- view ----------

  view(): AppView {
    const now = this.now();
    const gw = this.router.ipv4;
    const w = gw ? this.ledger.window(gw, now) : null;
    // Live reading = the most recent settled probe, and only if it answered recently.
    const lastRtt = (target: string | null) => {
      if (!target) return null;
      const last = this.ledger.series(target, now - 60_000, Number.MAX_SAFE_INTEGER).at(-1);
      return last && last.rtt !== null && now - last.t <= 6000 ? last.rtt : null;
    };
    const status = this.d.warden.lastStatus;
    const since = now - HOUR;
    const spark = gw ? downsample(this.ledger.series(gw, now - 5 * 60_000, now), 150) : [];
    return {
      phase: this.mode.phase,
      because: this.labels(),
      paused: this.s.paused,
      suppressed: this.mode.phase === "suppressed",
      lastError: this.mode.lastError ?? status?.lastError ?? null,
      privilege: status?.privilege ?? false,
      wardenHealthy: this.wardenHealthy,
      wardenDown: !this.wardenHealthy && this.ruleInstalled,
      recovering: status?.recovering ?? false,
      wifi: this.wifi,
      router: gw,
      ping: { gw: lastRtt(gw), ext: lastRtt(this.s.externalTarget) },
      lossPct: w && w.sent ? Math.round((w.lost / w.sent) * 1000) / 10 : null,
      jitter: w ? jitter(w.replies.slice(-60)) : null,
      late: w?.late ?? 0,
      provisional: w?.provisional ?? false,
      interruptionsLastHour: this.events.filter((e) => e.kind === "interruption" && e.ts >= since).length,
      probesBlocked: this.probesBlocked(now),
      localNetworkBlocked: this.lanRefused,
      restore: {
        pending: !!status && !status.holding && (status.tookDown || !!status.wifiPending),
        error: status && !status.holding && (status.tookDown || status.wifiPending) ? status.lastError : null,
      },
      traffic: this.wifi ? this.traffic : null,
      advice: this.advice(),
      reconnectIn: this.bandReconnect.remaining(this.mono()),
      reconnecting: this.reconnecting,
      sparkline: spark,
      test: this.qt,
      testSpikeMs: QT_SPIKE_MS,
      lastEvents: this.events.slice(0, 20),
      sessions: this.d.telemetry.sessions(10),
      breakUntil: this.mode.breakUntil,
      timedUntil: this.leases.all().find((l) => l.id === "timed")?.expiresAt ?? null,
      settings: this.s,
      version: this.d.version ?? "0.0.0",
      update: this.update,
    };
  }
}

/** Keeps the chart to ~n points over the whole window; each bucket keeps its worst sample (loss > max rtt). */
function downsample(points: { t: number; rtt: number | null }[], n: number) {
  if (points.length <= n) return points;
  const size = points.length / n;
  const out: { t: number; rtt: number | null }[] = [];
  for (let i = 0; i < n; i++) {
    const bucket = points.slice(Math.floor(i * size), Math.floor((i + 1) * size));
    const lost = bucket.find((p) => p.rtt === null);
    out.push(lost ?? bucket.reduce((a, b) => ((b.rtt ?? 0) > (a.rtt ?? 0) ? b : a)));
  }
  return out;
}
