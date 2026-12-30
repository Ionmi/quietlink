import { expect, test } from "bun:test";
import { BandReconnect, advise, recordBand, gatewayId } from "../src/domain/band";

const key = new Uint8Array(32).fill(7);

test("advises only when 6 GHz was previously observed on this gateway", () => {
  const id = gatewayId("0a:1b:2c:3d:4e:5f", key)!;
  const h = recordBand({}, id, "6", 1);
  expect(advise(h, id, "5")).toEqual({ kind: "previously-6", current: "5" });
  expect(advise(h, id, "2.4")).toEqual({ kind: "previously-6", current: "2.4" });
  expect(advise(h, id, "6")).toEqual({ kind: "none" });
  expect(advise({}, id, "5")).toEqual({ kind: "info", current: "5" });
  expect(advise(h, null, "5")).toEqual({ kind: "info", current: "5" });
  expect(advise(h, id, null)).toEqual({ kind: "none" });
});

test("recordBand dedupes, ignores unknowns and does not mutate", () => {
  const id = "g";
  const a = recordBand({}, id, "5", 1);
  const b = recordBand(a, id, "5", 2);
  expect(b[id].bands).toEqual(["5"]);
  expect(b[id].lastSeen).toBe(2);
  expect(a[id].lastSeen).toBe(1);
  expect(recordBand(a, null, "6", 3)).toBe(a);
  expect(recordBand(a, id, null, 3)).toBe(a);
});

test("gateway id is stable, case-insensitive and does not contain the mac", () => {
  const a = gatewayId("0a:1b:2c:3d:4e:5f", key)!;
  expect(gatewayId("0A:1B:2C:3D:4E:5F", key)).toBe(a);
  expect(a).not.toContain("0a1b");
  expect(a).toHaveLength(64);
  expect(gatewayId(null, key)).toBeNull();
  expect(gatewayId("", key)).toBeNull();
});

test("one 5 GHz attempt, no power-cycle retry, and 15 min minimum between attempts", () => {
  const b = new BandReconnect();
  expect(b.tick("gw", "5", true, 0)).toBe("warn");
  expect(b.remaining(1000)).toBe(29);
  expect(b.tick("gw", "5", true, 29_999)).toBeNull();
  expect(b.tick("gw", "5", true, 30_000)).toBe("reconnect");
  b.tick(null, null, false, 31_000);
  expect(b.tick("gw", "5", true, 940_000)).toBeNull();
  b.tick("gw", "6", false, 941_000);
  expect(b.tick("gw", "5", true, 942_000)).toBe("warn");
  expect(b.tick("gw", "5", true, 972_000)).toBe("reconnect");
  b.tick("gw", "6", false, 973_000);
  expect(b.tick("gw", "5", true, 974_000)).toBeNull();
});

test("cancel sticks until 6 returns, gateway changes and blocked states reset the countdown", () => {
  const b = new BandReconnect();
  expect(b.tick("a", "2.4", true, 0)).toBeNull();
  expect(b.tick(null, "5", true, 0)).toBeNull();
  expect(b.tick("a", "5", true, 1)).toBe("warn");
  expect(b.tick("b", "5", true, 30_001)).toBe("warn");
  expect(b.tick("b", "5", false, 60_001)).toBeNull();
  expect(b.tick("b", "5", true, 60_002)).toBe("warn");
  b.cancel();
  expect(b.tick("b", "5", true, 100_000)).toBeNull();
  b.tick("b", "6", false, 100_001);
  expect(b.tick("b", "5", true, 100_002)).toBe("warn");
});
