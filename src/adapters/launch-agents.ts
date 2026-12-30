import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchAgentsDir } from "./paths";

export const WARDEN_LABEL = "dev.quietlink.warden";
export const LOGIN_LABEL = "dev.quietlink.login";

const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function plist(label: string, args: string[], extra: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join("")}</array>
${extra}</dict></plist>
`;
}

/** The version makes the file differ after an update, so the app reloads the warden instead of leaving the old binary running. */
export function wardenPlist(helperPath: string, version: string): string {
  return plist(WARDEN_LABEL, [helperPath, "--warden"], `  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>ThrottleInterval</key><integer>5</integer>
  <!-- Quietlink ${xml(version)} -->
`);
}

export function loginPlist(appPath: string): string {
  return plist(LOGIN_LABEL, ["/usr/bin/open", "-a", appPath], `  <key>RunAtLoad</key><true/>
`);
}

const uid = () => process.getuid!();
const plistPath = (label: string) => join(launchAgentsDir, `${label}.plist`);

async function launchctl(...args: string[]) {
  const p = Bun.spawn(["/bin/launchctl", ...args], { stdout: "ignore", stderr: "pipe" });
  const code = await p.exited;
  return { code, err: await new Response(p.stderr).text() };
}

/** Writes the plist and (re)loads it in the user's GUI domain. */
export async function installAgent(label: string, content: string, run = launchctl, dir = launchAgentsDir, retryMs = 200): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${label}.plist`);
  await run("bootout", `gui/${uid()}/${label}`);
  writeFileSync(path, content, { mode: 0o644 });
  // bootout returns before the old process is gone; until then bootstrap fails (37, in progress).
  let r = await run("bootstrap", `gui/${uid()}`, path);
  for (let i = 0; r.code !== 0 && i < 50; i++) {
    await Bun.sleep(retryMs);
    r = await run("bootstrap", `gui/${uid()}`, path);
  }
  if (r.code !== 0) throw new Error(`launchctl bootstrap ${label}: ${r.err.trim()}`);
}

/** Reloads the agent only if its plist changed (app moved or updated) or launchd does not have it. */
export async function ensureAgent(label: string, content: string, dir = launchAgentsDir): Promise<void> {
  const path = join(dir, `${label}.plist`);
  const current = existsSync(path) && readFileSync(path, "utf8") === content;
  if (!current || (await launchctl("print", `gui/${uid()}/${label}`)).code !== 0) await installAgent(label, content, launchctl, dir);
}

export async function removeAgent(label: string): Promise<void> {
  await launchctl("bootout", `gui/${uid()}/${label}`);
  if (existsSync(plistPath(label))) rmSync(plistPath(label));
}
