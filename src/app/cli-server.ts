import { chmodSync, existsSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

/** Any object of methods; the CLI can call every one of them by name. */
export type CliApi = Record<string, (...args: any[]) => unknown>;

/**
 * Local control socket. The directory must be 0700 and owned by this user, so only
 * the same user (and root) can connect; no peer check is needed on top of that.
 */
export function startCliServer(path: string, api: CliApi) {
  const dir = statSync(dirname(path));
  if ((dir.mode & 0o777) !== 0o700 || dir.uid !== process.getuid!()) throw new Error(`${dirname(path)} must be 0700 and owned by the current user`);
  if (existsSync(path)) unlinkSync(path);
  const reply = (o: object) => JSON.stringify(o) + "\n";
  // Bun's socket.write may accept only part of a large payload; the rest is queued
  // per socket and flushed on "drain".
  const pending = new Map<unknown, Uint8Array>();
  const closed = new WeakSet<object>(); // a slow call may finish after the CLI gave up
  const flush = (s: { write(b: Uint8Array): number }) => {
    const rest = pending.get(s);
    if (!rest) return;
    const n = s.write(rest);
    if (n >= rest.length) pending.delete(s);
    else pending.set(s, rest.subarray(Math.max(0, n)));
  };
  const input = new Map<unknown, { dec: TextDecoder; buf: string }>();
  const handle = (line: string, s: { write(text: string): void }) => {
    let msg: unknown;
    try { msg = JSON.parse(line); } catch { s.write(reply({ ok: false, error: "bad json" })); return; }
    const { method, args = [] } = (msg ?? {}) as { method?: unknown; args?: unknown };
    if (method === "methods") { s.write(reply({ ok: true, result: Object.keys(api) })); return; }
    if (typeof method !== "string" || !Object.hasOwn(api, method) || !Array.isArray(args)) { s.write(reply({ ok: false, error: "unknown command" })); return; }
    Promise.resolve()
      .then(() => api[method](...args))
      .then((result) => s.write(reply({ ok: true, result })), (e) => s.write(reply({ ok: false, error: String((e as Error)?.message ?? e) })));
  };
  const server = Bun.listen({
    unix: path,
    socket: {
      drain(s) {
        flush(s);
      },
      close(s) {
        closed.add(s);
        pending.delete(s);
        input.delete(s);
      },
      data(raw, d) {
        const s = { write: (text: string) => { if (closed.has(raw)) return; const prev = pending.get(raw); const bytes = new TextEncoder().encode(text); pending.set(raw, prev ? new Uint8Array([...prev, ...bytes]) : bytes); flush(raw); } };
        // Requests are newline-delimited and may arrive split across reads.
        const st = input.get(raw) ?? { dec: new TextDecoder(), buf: "" };
        input.set(raw, st);
        st.buf += st.dec.decode(d, { stream: true }); // a UTF-8 character may be split too
        if (st.buf.length > 8_000_000) { st.buf = ""; s.write(reply({ ok: false, error: "request too large" })); return; }
        let nl;
        while ((nl = st.buf.indexOf("\n")) >= 0) {
          const line = st.buf.slice(0, nl);
          st.buf = st.buf.slice(nl + 1);
          handle(line, s);
        }
      },
    },
  });
  chmodSync(path, 0o600);
  return { stop: () => { server.stop(true); if (existsSync(path)) unlinkSync(path); } };
}
