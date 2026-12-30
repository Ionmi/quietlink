import type { Band } from "../shared/protocol";

export type BandHistory = Record<string, { bands: Band[]; lastSeen: number }>;
export type Advice = { kind: "none" } | { kind: "previously-6"; current: "2.4" | "5" } | { kind: "info"; current: Band };

/** Provisional gateway identifier: keyed hash of the router MAC, never the MAC itself. */
export function gatewayId(mac: string | null, key: Uint8Array): string | null {
  if (!mac) return null;
  const h = new Bun.CryptoHasher("sha256", key);
  h.update(mac.toLowerCase());
  return h.digest("hex");
}

export function recordBand(h: BandHistory, id: string | null, band: Band | null, now: number): BandHistory {
  if (!id || !band) return h;
  const prev = h[id]?.bands ?? [];
  return { ...h, [id]: { bands: prev.includes(band) ? prev : [...prev, band], lastSeen: now } };
}

/** Only claims what this Mac has actually seen before; never that 6 GHz is available. */
export function advise(h: BandHistory, id: string | null, band: Band | null): Advice {
  if (!band || band === "6") return { kind: "none" };
  if (id && h[id]?.bands.includes("6")) return { kind: "previously-6", current: band };
  return { kind: "info", current: band };
}

export type ReconnectMode = "off" | "idle" | "always";

/** One attempt per gateway until 6 GHz returns. A power cycle temporarily
 * removes both the gateway and the band, which must not rearm the attempt. */
export class BandReconnect {
  private handled = new Set<string>();
  private pending: { id: string; due: number } | null = null;
  private nextAttempt = 0;

  resetCountdown() { this.pending = null; }

  cancel() {
    if (this.pending) this.handled.add(this.pending.id);
    this.resetCountdown();
  }

  attempted(id: string | null, now: number) {
    if (id) this.handled.add(id);
    this.nextAttempt = now + 15 * 60_000;
    this.resetCountdown();
  }

  remaining(now: number) {
    return this.pending ? Math.max(0, Math.ceil((this.pending.due - now) / 1000)) : null;
  }

  tick(id: string | null, band: Band | null, eligible: boolean, now: number): "warn" | "reconnect" | null {
    if (id && band === "6") this.handled.delete(id);
    if (!id || band !== "5" || !eligible || this.handled.has(id) || now < this.nextAttempt) {
      this.resetCountdown();
      return null;
    }
    if (this.pending?.id !== id) {
      this.pending = { id, due: now + 30_000 };
      return "warn";
    }
    if (now < this.pending.due) return null;
    this.attempted(id, now);
    return "reconnect";
  }
}
