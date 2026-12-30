import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validUsername, sudoersContent, installScript, uninstallScript, appleScriptString } from "../src/adapters/privilege";
import { installAgent, wardenPlist, loginPlist } from "../src/adapters/launch-agents";

test("sudoers content is exactly two literal commands", () => {
  expect(sudoersContent("alex")).toBe("alex ALL=(root) NOPASSWD: /sbin/ifconfig awdl0 down, /sbin/ifconfig awdl0 up\n");
});

test("username validation", () => {
  expect(validUsername("alex")).toBe(true);
  expect(validUsername("_svc-1")).toBe(true);
  for (const bad of ["", "a b", "x;rm", "-x", "ALL", "all", "a\n", "$(id)", "root", "a".repeat(65)]) expect(validUsername(bad)).toBe(false);
});

test("install script is constant except username and validates before and after", () => {
  const s = installScript("alex");
  expect(s).toContain("/usr/sbin/visudo -cf");
  expect(s).toContain("/usr/sbin/visudo -c ");
  expect(s).toContain("/etc/sudoers.d/quietlink-alex");
  expect(s).toContain("chmod 0440");
  expect(s).toContain("[ -L");
  expect(s).toContain("includedir");
  expect(installScript("bob").replaceAll("bob", "alex")).toBe(s);
  expect(() => installScript("x;y")).toThrow();
});

test("uninstall removes only this user's file and validates", () => {
  const s = uninstallScript("alex");
  expect(s).toContain('rm -f "/etc/sudoers.d/quietlink-alex"');
  expect(s).toContain("/usr/sbin/visudo -c");
  expect(s).not.toContain("*");
  expect(() => uninstallScript("../x")).toThrow();
});

test("applescript string escapes backslashes and quotes", () => {
  expect(appleScriptString('a"b\\c')).toBe('"a\\"b\\\\c"');
});

test("warden plist keeps alive and runs --warden", () => {
  const p = wardenPlist("/Applications/Quietlink.app/Contents/Resources/app/helper/quietlink-helper", "0.1.9");
  expect(p).toContain("<string>dev.quietlink.warden</string>");
  expect(p).toContain("<string>--warden</string>");
  expect(p).toContain("<key>KeepAlive</key><true/>");
  expect(p).toContain("<key>ProcessType</key><string>Interactive</string>");
});

test("an update changes the warden plist, so the app reloads the warden", () => {
  expect(wardenPlist("/x/helper", "0.1.10")).not.toBe(wardenPlist("/x/helper", "0.1.9"));
  expect(wardenPlist("/x/helper", "0.1.10")).toBe(wardenPlist("/x/helper", "0.1.10"));
});

test("reload retries bootstrap while launchd is still removing the old agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qla-"));
  const calls: string[] = [];
  const run = async (...a: string[]) => {
    calls.push(a[0]!);
    return calls.length <= 3 && a[0] === "bootstrap" ? { code: 37, err: "Operation already in progress" } : { code: 0, err: "" };
  };
  await installAgent("test", "x", run, dir, 1);
  expect(calls).toEqual(["bootout", "bootstrap", "bootstrap", "bootstrap"]);
  await expect(installAgent("test", "x", async () => ({ code: 5, err: "nope" }), dir, 0)).rejects.toThrow("nope");
});

test("plist escapes xml in paths", () => {
  expect(loginPlist("/Apps/A&B <x>.app")).toContain("/Apps/A&amp;B &lt;x&gt;.app");
});
