import type { Controller } from "../app/controller";
import type { Settings } from "../adapters/settings-store";
import type { EventRow, SecondRow } from "../adapters/telemetry-store";
import type { SessionSummary } from "../domain/session";

/** Only these methods are reachable from the views and the `quietlink` CLI. */
export type Api = {
  view(): unknown;
  manual(on: boolean, durationMs?: number): void;
  emergency(): void;
  stopNow(): void;
  reenable(): void;
  airdropBreak(ms?: number): void;
  pause(): Promise<void>;
  resume(): Promise<void>;
  startQuietTest(): void;
  cancelQuietTest(): void;
  cancelAutoReconnect(): void;
  reconnectWifi(): Promise<{ ok: boolean; band?: string | null; error?: string }>;
  getSettings(): Settings;
  updateSettings(p: Partial<Settings>): Promise<Settings>;
  installPrivilege(): Promise<{ ok: boolean; error?: string }>;
  uninstallPrivilege(): Promise<{ ok: boolean; error?: string }>;
  /** Reloads the background service (the panel offers it when the rule is installed but the warden is not answering). */
  restartWarden(): Promise<{ ok: boolean; error?: string }>;
  privilegeStatus(): Promise<{ installed: boolean; wardenRunning: boolean }>;
  listRunningApps(): Promise<{ name: string; path: string; bundle: string }[]>;
  exportDiagnostics(includeIdentifiers: boolean): Promise<string>;
  /** Telemetry kept on disk: events and probe seconds for 24 h, sessions for 30 days. */
  history(sinceMs: number): EventRow[];
  probes(target: string, sinceMs: number): SecondRow[];
  sessions(limit: number): SessionSummary[];
  clearData(): void;
  installCli(): Promise<{ ok: boolean; path?: string; error?: string }>;
  openSettings(): void;
  closePopover(): void;
  popoverHeight(px: number): void;
  quit(): void;
  checkUpdates(): Promise<void>;
  openUpdate(kind: "page" | "download"): void;
  installUpdate(): Promise<{ ok: boolean; error?: string }>;
  openLocalNetworkSettings(): void;
};

export function dispatch(api: Api, method: string, args: unknown[]) {
  if (!Object.hasOwn(api, method)) throw new Error(`unknown method ${method}`);
  return (api as any)[method](...args);
}

export type { Controller };
