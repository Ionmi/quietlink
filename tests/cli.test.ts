import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCliServer } from "../src/app/cli-server";

async function ask(path: string, cmd: object) {
  let buf = "";
  let resolve!: (v: any) => void;
  const done = new Promise((r) => (resolve = r));
  const s = await Bun.connect({ unix: path, socket: { data(_s, d) { buf += d.toString(); if (buf.includes("\n")) resolve(JSON.parse(buf)); } } });
  s.write(JSON.stringify(cmd) + "\n");
  const r = await done;
  s.end();
  return r;
}

test("cli server calls any api method by name, awaiting results", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  chmodSync(dir, 0o700);
  const calls: string[] = [];
  const sock = join(dir, "cli.sock");
  const srv = startCliServer(sock, {
    view: () => ({ phase: "inactive", because: [] }),
    manual: (on: boolean, ms?: number) => void calls.push(`manual:${on}:${ms ?? ""}`),
    history: async (since: number) => [{ ts: since, kind: "interruption", data: {} }],
    boom: () => { throw new Error("nope"); },
  });
  expect(statSync(sock).mode & 0o777).toBe(0o600);
  expect(await ask(sock, { method: "view" })).toMatchObject({ ok: true, result: { phase: "inactive" } });
  expect(await ask(sock, { method: "manual", args: [true, 1_800_000] })).toEqual({ ok: true });
  expect(await ask(sock, { method: "history", args: [5] })).toMatchObject({ ok: true, result: [{ ts: 5 }] });
  expect(await ask(sock, { method: "boom" })).toEqual({ ok: false, error: "nope" });
  expect(await ask(sock, { method: "methods" })).toEqual({ ok: true, result: ["view", "manual", "history", "boom"] });
  expect(await ask(sock, { method: "rm -rf" })).toMatchObject({ ok: false, error: "unknown command" });
  expect(await ask(sock, { method: "toString" })).toMatchObject({ ok: false, error: "unknown command" });
  expect(await ask(sock, { method: "manual", args: "x" })).toMatchObject({ ok: false, error: "unknown command" });
  expect(calls).toEqual(["manual:true:1800000"]);
  srv.stop();
});

test("cli server refuses a directory with wrong mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  chmodSync(dir, 0o755);
  expect(() => startCliServer(join(dir, "cli.sock"), {} as any)).toThrow("0700");
});

test("large status replies are delivered completely", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  chmodSync(dir, 0o700);
  const big = { phase: "inactive", blob: "x".repeat(2_000_000) };
  const srv = startCliServer(join(dir, "cli.sock"), { view: () => big });
  const r = (await ask(join(dir, "cli.sock"), { method: "view" })) as any;
  expect(r.result.blob.length).toBe(2_000_000);
  srv.stop();
});

test("requests split across reads, or malformed, still get one answer each", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  chmodSync(dir, 0o700);
  const sock = join(dir, "cli.sock");
  const srv = startCliServer(sock, { echo: (x: string) => x });
  const answers: any[] = [];
  let buf = "";
  const s = await Bun.connect({ unix: sock, socket: { data(_s, d) { buf += d.toString(); } } });
  const req = JSON.stringify({ method: "echo", args: ["héllo"] }) + "\n";
  const bytes = new TextEncoder().encode(req);
  const cut = req.indexOf("é") + 1; // inside the two-byte character
  s.write(bytes.subarray(0, cut));
  await Bun.sleep(20);
  s.write(bytes.subarray(cut));
  s.write('null\n{"method":{"toString":null}}\n');
  while (buf.split("\n").length < 4) await Bun.sleep(5);
  answers.push(...buf.trim().split("\n").map((l) => JSON.parse(l)));
  s.end();
  // Calls are async, so the error replies may come first.
  expect(answers.map((a) => JSON.stringify(a)).sort()).toEqual([
    { ok: false, error: "unknown command" },
    { ok: false, error: "unknown command" },
    { ok: true, result: "héllo" },
  ].map((a) => JSON.stringify(a)).sort());
  srv.stop();
});
