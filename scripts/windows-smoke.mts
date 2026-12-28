// Windows smoke test: run pi-ssh's file tools from a real Windows Node against a POSIX host.
// Pi's built-ins resolve paths with win32 rules there, which Linux tests cannot reproduce.
//   node --experimental-strip-types scripts/windows-smoke.mts <dir with .ssh\\moon_ed25519 and .ssh\\known_hosts>
// Adjust the Host block below for your server. Exit code 0 = every call behaved.
import { Runtime } from "../src/runtime.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { registerFsTools } from "../src/tools/fs.ts";
const log = (m: string) => console.log(`${new Date().toTimeString().slice(0, 8)} [win-repro] ${m}`);
const home = process.argv[2];
const cfg = `Host moon\n  HostName 10.14.101.139\n  Port 31417\n  User wuzhixin\n  IdentityFile ${home}\\.ssh\\moon_ed25519\n  IdentitiesOnly yes\n`;
const fsx = await import("node:fs");
const rt = new Runtime(home + "\\agent", { source: { read: (p) => (p.endsWith("config") ? cfg : (() => { try { return fsx.readFileSync(p, "utf8"); } catch { return undefined; } })()), list: () => undefined, home, localUser: "x" } });
log(`platform=${process.platform}`);
await rt.connect("moon", "Workspace/Projects/watermark");
log(`connected cwd=${rt.cwd}`);
const tools = new Map<string, any>();
const jobs = new Jobs(rt.session, { quickMs: 15000, detachAfterMs: 120000 });
registerFsTools({ registerTool: (t: any) => tools.set(t.name, t) } as any, rt, jobs);
const ctx = { cwd: "C:\\Users\\Public" } as any;
const tmp = `/tmp/pi-ssh-win-${Date.now()}`;
const cases: Array<[string, any]> = [
  ["ls", {}], ["ls", { path: "scripts", limit: 2 }], ["ls", { path: "/etc", limit: 2 }], ["ls", { path: "~", limit: 2 }],
  ["read", { path: "README.md", limit: 1 }], ["read", { path: "/etc/hostname" }], ["read", { path: "~/.bashrc", limit: 1 }],
  ["write", { path: `${tmp}/a b.txt`, content: "one\ntwo\n" }],
  ["edit", { path: `${tmp}/a b.txt`, edits: [{ oldText: "two", newText: "TWO" }] }],
  ["read", { path: `${tmp}/a b.txt` }],
  ["grep", { pattern: "TWO", path: tmp }], ["find", { pattern: "*.txt", path: tmp }],
  ["read", { path: "no-such-file" }],
];
let bad = 0;
for (const [name, params] of cases) {
  try {
    const r = await tools.get(name).execute("id", params, undefined, undefined, ctx);
    const t = (r.content ?? []).map((c: any) => c.text ?? `[${c.type}]`).join("").replace(/\n/g, "⏎");
    log(`ok   ${name} ${JSON.stringify(params).slice(0, 60)} → ${t.slice(0, 90)}${r.details?.diff ? " (diff)" : ""}`);
  } catch (e) {
    const expected = params.path === "no-such-file";
    if (!expected || /C:|\\\\/.test((e as Error).message)) bad++;
    log(`${expected ? "err " : "FAIL"} ${name} ${JSON.stringify(params).slice(0, 60)} → ${(e as Error).message.slice(0, 120)}`);
  }
}
await rt.session.run(`rm -rf ${tmp}`, { deadlineMs: 15000 });
rt.disconnect();
log(`done: ${bad} unexpected failures`);
process.exit(bad ? 1 : 0);
