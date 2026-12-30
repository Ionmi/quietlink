import Electrobun, { Utils } from "electrobun/main";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { Controller } from "../app/controller";
import { buildReport } from "../app/export";
import { safeUninstall } from "../app/uninstall";
import { checkForUpdate } from "../adapters/update-check";
import { prepareUpdate, swapScript } from "../app/updater";
import { findLocalIdentity, signApp } from "../adapters/local-identity";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { startCliServer } from "../app/cli-server";
import { HelperClient } from "../adapters/helper-client";
import { WardenClient, wardenPid } from "../adapters/warden-client";
import { SettingsStore } from "../adapters/settings-store";
import { TelemetryStore } from "../adapters/telemetry-store";
import { acquireInstanceLock } from "../adapters/instance-lock";
import { LogStream } from "../adapters/log-stream";
import * as privilege from "../adapters/privilege";
import { WARDEN_LABEL, LOGIN_LABEL, ensureAgent, installAgent, loginPlist, removeAgent, wardenPlist } from "../adapters/launch-agents";
import { appSupport, cliSock, dbPath, ensureAppSupport, helperBinary, instanceLockPath, keyPath, settingsPath } from "../adapters/paths";
import { configureWindows, broadcast, hidePopover, onPopoverVisibility, popoverState, setPopoverHeight, setQuitting, showSettings, togglePopover } from "./windows";
import { containsCocoaPoint } from "./geometry";
import { trayState } from "./tray-state";
import { trayImageSpec } from "../domain/menubar";
import { dispatch, type Api } from "./rpc-api";
import pkg from "../../package.json";

Utils.setDockIconVisible(false);
// Belt and braces for App Nap on the Bun process (it reads the app's defaults domain).
Bun.spawnSync(["/usr/bin/defaults", "write", "dev.quietlink.app", "NSAppSleepDisabled", "-bool", "YES"]);
ensureAppSupport();

const lock = acquireInstanceLock(instanceLockPath);
if (!lock) {
  console.log("Quietlink is already running");
  Utils.quit(0);
}

const appBundle = resolve(import.meta.dir, "../../../..");
const helperPath = helperBinary();
const macos = Bun.spawnSync(["/usr/bin/sw_vers", "-productVersion"]).stdout.toString().trim();
const lang = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase().startsWith("es") ? "es" : "en";

function gatewayKey(): Uint8Array {
  if (existsSync(keyPath)) return new Uint8Array(readFileSync(keyPath));
  const key = crypto.getRandomValues(new Uint8Array(32));
  writeFileSync(keyPath, key, { mode: 0o600 });
  return key;
}

const settings = new SettingsStore(settingsPath, lang);
const telemetry = new TelemetryStore(dbPath, { autoFlushMs: 5000 });
const helper = new HelperClient({ argv: [helperPath, "--sensor"] });
const warden = new WardenClient();
const key = gatewayKey();

const controller = new Controller({
  helper, warden, settings, telemetry,
  notify: (title, body) => Utils.showNotification({ title, body }),
  gatewayKey: key,
  wardenPid: () => wardenPid(WARDEN_LABEL),
  ruleInstalled: () => privilege.hasPrivilege(),
  macosMajor: Number(macos.split(".")[0]) || 0,
  version: pkg.version,
  installLoginAgent: (on) => (on ? installAgent(LOGIN_LABEL, loginPlist(appBundle)) : removeAgent(LOGIN_LABEL)),
  startLogStream: (onEvent) => {
    const s = new LogStream(Number(macos.split(".")[0]) || 0);
    s.start(onEvent);
    return s;
  },
});

/** Keeps the warden LaunchAgent on this app's helper and version whenever the rule is installed. */
async function ensureWarden() {
  if (!(await privilege.hasPrivilege())) return false;
  await ensureAgent(WARDEN_LABEL, wardenPlist(helperPath, pkg.version));
  return true;
}

async function installCli() {
  try {
    const dir = join(homedir(), ".local/bin");
    mkdirSync(dir, { recursive: true });
    const target = join(dir, "quietlink");
    const bun = join(appBundle, "Contents/MacOS/bun");
    const script = join(import.meta.dir, "..", "bin", "quietlink");
    writeFileSync(target, `#!/bin/sh\nexec "${bun}" "${script}" "$@"\n`);
    chmodSync(target, 0o755);
    return { ok: true, path: target };
  } catch (e) {
    return { ok: false, error: String((e as Error).message) };
  }
}

const api: Api = {
  view: () => controller.view(),
  manual: (on, durationMs) => controller.manual(on, durationMs),
  emergency: () => controller.emergency(),
  stopNow: () => controller.stopNow(),
  reenable: () => controller.reenable(),
  airdropBreak: (ms) => controller.airdropBreak(ms),
  pause: () => controller.pause(),
  resume: () => controller.resume(),
  startQuietTest: () => controller.startQuietTest(),
  cancelQuietTest: () => controller.cancelQuietTest(),
  cancelAutoReconnect: () => controller.cancelAutoReconnect(),
  reconnectWifi: () => controller.reconnectWifi(),
  getSettings: () => settings.get(),
  updateSettings: (p) => controller.updateSettings(p),
  installPrivilege: async () => {
    const r = await privilege.install();
    if (r.ok) await ensureWarden();
    return r;
  },
  restartWarden: async () => {
    try {
      await installAgent(WARDEN_LABEL, wardenPlist(helperPath, pkg.version));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e as Error).message) };
    }
  },
  uninstallPrivilege: () =>
    safeUninstall({
      suppress: () => controller.emergency(),
      reenable: () => controller.reenable(),
      restoreNow: async () => { await warden.request({ op: "restore-now" }); },
      status: async () => {
        const r = await warden.request({ op: "status" });
        return r.ok && r.status ? r.status : null;
      },
      removeAgent: () => removeAgent(WARDEN_LABEL),
      uninstallRule: () => privilege.uninstall(),
    }),
  privilegeStatus: async () => ({ installed: await privilege.hasPrivilege(), wardenRunning: (await wardenPid(WARDEN_LABEL)) !== null }),
  listRunningApps: async () => controller.runningApps(),
  exportDiagnostics: async (includeIdentifiers) => {
    const v = controller.view();
    const md = buildReport(v, telemetry.seconds("gw", Date.now() - 24 * 3_600_000), {
      username: userInfo().username, home: homedir(), macos, version: pkg.version,
      gatewayIds: [],
    }, includeIdentifiers, telemetry.events(Date.now() - 24 * 3_600_000));
    const file = join(homedir(), "Downloads", `quietlink-diagnostics-${new Date().toISOString().slice(0, 19).replaceAll(":", "")}.md`);
    writeFileSync(file, md);
    Utils.showItemInFolder(file);
    return file;
  },
  history: (sinceMs) => telemetry.events(sinceMs),
  probes: (target, sinceMs) => { telemetry.flush(); return telemetry.seconds(target, sinceMs); },
  sessions: (limit) => telemetry.sessions(limit),
  clearData: () => controller.clearData(),
  installCli,
  openSettings: () => showSettings(),
  closePopover: () => hidePopover(),
  popoverHeight: (px) => setPopoverHeight(px),
  quit: () => void finish(),
  checkUpdates: () => runUpdateCheck(true),
  openLocalNetworkSettings: () => void Utils.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork"),
  installUpdate: async () => {
    const u = controller.view().update.available;
    if (!u) return { ok: false, error: "none" };
    controller.setUpdate({ install: "downloading", installError: undefined });
    const workDir = mkdtempSync(join(tmpdir(), "quietlink-update-"));
    const r = await prepareUpdate(u, {
      fetch,
      workDir,
      exec: async (argv) => {
        const p = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore" });
        return { code: await p.exited, out: await new Response(p.stdout).text() };
      },
      readBundle: async (app) => {
        const plist = join(app, "Contents/Info.plist");
        const get = (k: string) => Bun.spawnSync(["/usr/bin/plutil", "-extract", k, "raw", plist]).stdout.toString().trim();
        return { id: get("CFBundleIdentifier"), version: get("CFBundleVersion") };
      },
      sign: async (app) => {
        const id = findLocalIdentity();
        return id ? signApp(app, id) : true;
      },
    });
    if (!r.ok) {
      controller.setUpdate({ install: "error", installError: r.error });
      return { ok: false, error: r.error };
    }
    const trashed = join(homedir(), ".Trash", `Quietlink ${pkg.version}-${Date.now()}.app`);
    const script = join(workDir, "swap.sh");
    writeFileSync(script, swapScript(process.pid, appBundle, r.staged, trashed));
    // New session so the swap survives this process (and its launcher) quitting.
    Bun.spawn(["/usr/bin/perl", "-MPOSIX", "-e", "POSIX::setsid(); exec '/bin/bash', $ARGV[0]", script], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
    controller.setUpdate({ install: "restarting" });
    setTimeout(() => void finish(), 500);
    return { ok: true };
  },
  openUpdate: (kind) => {
    const u = controller.view().update.available;
    const url = kind === "download" ? u?.download ?? u?.page : u?.page;
    // Only ever opens this project's GitHub release pages.
    if (url && url.startsWith("https://github.com/Ionmi/quietlink/")) Utils.openExternal(url);
  },
};
configureWindows((method, args) => dispatch(api, method, args));


// The menu-bar item is a native NSStatusItem owned by the helper (template image,
// tinted by macOS). The app only sends what to show and receives clicks.
let lastSpec = "";
let screens: { x: number; y: number; width: number; height: number }[] = [];
let lastTrayClick = 0;
helper.on((e) => {
  if (e.type === "tray-clicked") {
    if (Date.now() - lastTrayClick < 250) return; // ignore double-delivery
    lastTrayClick = Date.now();
    screens = e.screens;
    togglePopover({ x: e.x, y: e.y, width: e.width, height: e.height }, e.screens);
  } else if (e.type === "mouse-down") {
    // Outside click closes the popover (it may never receive a blur).
    const { visible, frame } = popoverState();
    if (visible && frame && screens.length && !containsCocoaPoint(frame, e, screens)) hidePopover();
  }
});
onPopoverVisibility((open) => helper.send({ v: 1, cmd: "watch-clicks", on: open }));
helper.onRestart(() => {
  lastSpec = "";
  renderTray(controller.view());
});
function renderTray(v: ReturnType<typeof controller.view>) {
  const spec = trayImageSpec(trayState(v, v.because.length > 0), v.ping.gw, v.traffic, { ping: v.settings.showPingInMenuBar, traffic: v.settings.showTrafficInMenuBar });
  const key = JSON.stringify(spec);
  if (key === lastSpec) return;
  lastSpec = key;
  helper.send({ v: 1, cmd: "render-tray", ...spec });
}

let pushTimer: ReturnType<typeof setTimeout> | null = null;
controller.onChange((v) => {
  renderTray(v);
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    broadcast(controller.view());
  }, 250);
});

const cli = startCliServer(cliSock, api);

// Update check: at launch and daily, unless turned off in Settings. Only a notice;
// installing stays manual until releases are signed with a Developer ID.
let notifiedVersion = "";
async function runUpdateCheck(manual = false) {
  if (!manual && !settings.get().checkForUpdates) return;
  controller.setUpdate({ status: "checking" });
  try {
    const available = await checkForUpdate(pkg.version);
    controller.setUpdate({ available, status: available ? "idle" : "up-to-date", checkedAt: Date.now() });
    if (available && available.version !== notifiedVersion) {
      notifiedVersion = available.version;
      const es = settings.get().lang === "es";
      Utils.showNotification({ title: es ? `Quietlink ${available.version} disponible` : `Quietlink ${available.version} is available`, body: es ? "Ábrelo desde el panel para descargarlo." : "Open the panel to download it." });
    }
  } catch {
    controller.setUpdate({ status: "error", checkedAt: Date.now() });
  }
}
setTimeout(() => void runUpdateCheck(), 15_000);
setInterval(() => void runUpdateCheck(), 24 * 3_600_000);

await ensureWarden().catch((e) => console.error("warden:", e));
// Keep "Open at login" pointing at this copy of the app (it may have moved or been updated).
if (settings.get().launchAtLogin) {
  const loginPath = join(homedir(), "Library/LaunchAgents", `${LOGIN_LABEL}.plist`);
  const want = loginPlist(appBundle);
  if (!existsSync(loginPath) || readFileSync(loginPath, "utf8") !== want) await installAgent(LOGIN_LABEL, want).catch((e) => console.error("login agent:", e));
}
await controller.start();
console.log(`Quietlink ${pkg.version} running (support dir ${appSupport})`);

let quitting = false;
async function finish() {
  if (quitting) return;
  quitting = true;
  setQuitting();
  await controller.stop().catch(() => {});
  cli.stop();
  telemetry.close();
  lock?.release();
  Utils.quit(0);
}
Electrobun.events.on("before-quit", (event: any) => {
  if (!quitting) {
    event.response = { allow: false };
    void finish();
  }
});
