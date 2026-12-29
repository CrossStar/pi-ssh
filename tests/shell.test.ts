// Hosts whose login shell is not sh-compatible (fish here). sshd runs every
// exec string as `<login shell> -c <string>`; pi-ssh must work regardless.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Route, Hop } from "../src/transport/config.ts";
import { createCredentialCache, dial } from "../src/transport/dial.ts";
import { HostKeyStore } from "../src/transport/hostkeys.ts";
import { REMOTE_SH, Session, wrapScript } from "../src/transport/session.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { remoteFind, remoteGrep } from "../src/fs/search.ts";
import { startServer } from "./helpers/fixtures.ts";

const FISH = (() => { try { return execFileSync("sh", ["-c", "command -v fish"]).toString().trim() || undefined; } catch { return undefined; } })();
const skip = FISH ? false : "fish is not installed";

const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-ssh-fish-")));
mkdirSync(join(home, "work/sub"), { recursive: true });
writeFileSync(join(home, "work/a.txt"), "needle here\n");
// fish reads config.fish for `fish -c` too: exported variables there reach bash.
mkdirSync(join(home, ".config/fish"), { recursive: true });
writeFileSync(join(home, ".config/fish/config.fish"), "set -gx PISSH_FROM_FISH yes\n");
const cleanups: Array<() => Promise<void> | void> = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

async function setup(loginShell: string) {
  const server = await startServer({ home, password: "pw", loginShell });
  cleanups.push(() => server.close());
  const store = new HostKeyStore({ read: () => undefined, write: () => {} }, [], "/x");
  store.check = () => ({ kind: "known", source: "test" });
  const credentials = createCredentialCache();
  credentials.passwords.set(`u@[127.0.0.1]:${server.port}`, "pw");
  const hop: Hop = { label: "t", host: "127.0.0.1", port: server.port, user: "u", identityFiles: [], explicitIdentity: false, identitiesOnly: true };
  const session = new Session({
    dial: (r) => dial(r, { hostKeys: store, credentials, readKey: () => undefined, hopTimeoutMs: 3000, keepaliveIntervalMs: 500, keepaliveCountMax: 3 }),
    offlineAfterMs: 60_000,
    backoffMs: () => 50,
  });
  await session.connect({ target: hop, jumps: [], ignored: [] } as Route, "t");
  cleanups.push(() => session.disconnect());
  return { session, jobs: new Jobs(session, { root: join(home, "jobroot"), quickMs: 5000, detachAfterMs: 5000 }) };
}

const collect = () => { const parts: Buffer[] = []; return { onData: (d: Buffer) => parts.push(d), text: () => Buffer.concat(parts).toString("utf8") }; };

test("the exec string itself is plain enough for any login shell", () => {
  assert.match(REMOTE_SH, /^[\w/ -]+$/);
  assert.equal(wrapScript("echo hi"), "{\necho hi\n}\n");
});

test("fish login shell: sh scripts, probe, jobs with bash syntax, exit codes", { skip }, async () => {
  const { session, jobs } = await setup(FISH!);
  // The very thing that broke: sh syntax fish cannot parse.
  const r = await session.run(`if [ -n "$HOME" ]; then echo "u=$(id -un)"; fi`, { deadlineMs: 5000 });
  assert.equal(r.code, 0, r.stderr.toString());
  assert.match(r.stdout.toString(), /^u=/);

  const probe = await jobs.probe();
  assert.ok(probe.setsid && probe.user, "probe parsed");

  // The user's command runs under real bash.
  const out = collect();
  const run = await jobs.run({
    command: `arr=(a b c); [[ \${#arr[@]} == 3 ]] && echo "bash \${BASH_VERSINFO[0]} \${arr[1]}"; echo "fishenv=$PISSH_FROM_FISH"; for i in 1 2; do printf "%s;" $i; done; echo; exit 4`,
    cwd: join(home, "work"), memoryBytes: 256 * 1024 ** 2, ...out,
  });
  assert.deepEqual(run.kind === "exited" && run.exitCode, 4);
  assert.match(out.text(), /^bash \d+ b\nfishenv=yes\n1;2;\n$/);
});

test("fish login shell: a command that reads stdin cannot eat the rest of the script", { skip }, async () => {
  const { session } = await setup(FISH!);
  const r = await session.run(`cat >/dev/null; echo after-cat; read x || echo read-eof`, { deadlineMs: 5000 });
  assert.equal(r.stdout.toString(), "after-cat\nread-eof\n");
});

test("fish login shell: grep, find and cd resolution work", { skip }, async () => {
  const { session } = await setup(FISH!);
  const lines: string[] = [];
  const g = await remoteGrep(session, { pattern: "needle" } as never, join(home, "work"), true, false, { quickMs: 5000 });
  lines.push(...g.content.map((c: { text: string }) => c.text));
  assert.match(lines.join(""), /a\.txt:1: needle here/);
  const f = await remoteFind(session, { pattern: "*.txt" } as never, join(home, "work"), false, { quickMs: 5000 });
  assert.match(f.content.map((c: { text: string }) => c.text).join(""), /a\.txt/);
  const pwd = await session.run(`cd ${join(home, "work/sub")} && pwd -P`, { deadlineMs: 5000 });
  assert.equal(pwd.stdout.toString().trim(), join(home, "work/sub"));
});

test("a host that cannot run the probe is reported as such, not as a missing setsid", async () => {
  // A login shell that ignores its arguments and prints junk, like a broken or restricted shell.
  const fake = join(home, "brokensh");
  writeFileSync(fake, "#!/bin/sh\necho 'restricted shell: no' >&2\nexit 127\n", { mode: 0o755 });
  const { jobs } = await setup(fake);
  await assert.rejects(jobs.probe(), (e: Error) => /could not run pi-ssh's \/bin\/sh probe \(exit 127\): restricted shell: no/.test(e.message) && !/setsid/.test(e.message));
});
