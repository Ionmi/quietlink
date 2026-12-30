// App update against the real launchd: the old warden, slow to quit, must be replaced by the
// helper now at the same path. Temporary label and folders, dry run: the installed app is not
// touched. Run: bun tests/integration/warden-upgrade.ts
import { chmodSync, cpSync, existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WARDEN_LABEL, ensureAgent, wardenPlist } from "../../src/adapters/launch-agents";

const dir = mkdtempSync("/private/tmp/qlu-"); // short: unix socket paths are limited to 104 bytes
const label = `dev.quietlink.test-${process.pid}`;
const target = `gui/${process.getuid!()}/${label}`;
const helper = join(dir, "quietlink-helper");
const sock = join(dir, "warden.sock");
const plist = (version: string) => {
  const p = wardenPlist(helper, version).replace(WARDEN_LABEL, label).replace("</dict></plist>", `<key>EnvironmentVariables</key><dict>
  <key>QUIETLINK_DRY_RUN</key><string>1</string><key>QUIETLINK_SUPPORT_DIR</key><string>${dir}</string></dict></dict></plist>`);
  if (p.includes(WARDEN_LABEL) || !p.includes("QUIETLINK_DRY_RUN")) throw new Error("test agent is not isolated");
  return p;
};
const pid = () => /\bpid = (\d+)/.exec(Bun.spawnSync(["/bin/launchctl", "print", target]).stdout.toString())?.[1];
let failed = false;
const check = (ok: boolean, name: string) => { console.log(`${ok ? "ok" : "FAIL"} ${name}`); if (!ok) failed = true; };
async function until(cond: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await Bun.sleep(100); }
  return cond();
}

try {
  writeFileSync(helper, `#!/bin/bash\ntrap 'sleep 1; exit 0' TERM\ntouch "${dir}/old-ready"\nwhile :; do sleep 0.1; done\n`);
  chmodSync(helper, 0o755);
  await ensureAgent(label, plist("1.0.0"), dir);
  check(await until(() => existsSync(join(dir, "old-ready")), 10_000), "old version runs");
  const old = pid();
  await ensureAgent(label, plist("1.0.0"), dir);
  check(!!old && pid() === old, "same version is left running");

  renameSync(helper, join(dir, "trashed"));
  cpSync(join(import.meta.dir, "../../build/helper/quietlink-helper"), helper);
  await ensureAgent(label, plist("1.0.1"), dir).catch((e) => console.log(String(e)));
  check((await until(() => existsSync(sock), 10_000)) && !!pid() && pid() !== old, "update replaces the old warden with the new helper");

  Bun.spawnSync(["/bin/launchctl", "bootout", target]);
  await until(() => !pid(), 5000);
  await ensureAgent(label, plist("1.0.1"), dir).catch((e) => console.log(String(e)));
  check(await until(() => !!pid(), 10_000), "a missing warden is loaded again at launch");
} finally {
  Bun.spawnSync(["/bin/launchctl", "bootout", target]);
  await until(() => !pid(), 5000);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
