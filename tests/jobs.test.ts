import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { Route, Hop } from "../src/transport/config.ts";
import { createCredentialCache, dial } from "../src/transport/dial.ts";
import { HostKeyStore } from "../src/transport/hostkeys.ts";
import { Session } from "../src/transport/session.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { parseMemory, startScript, newJobId, ID_RE } from "../src/jobs/scripts.ts";
import { startChaos, startServer, until } from "./helpers/fixtures.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-ssh-jobs-")));
const root = join(home, "jobroot");
mkdirSync(join(home, "work"));
const cleanups: Array<() => Promise<void> | void> = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

async function setup(opts: { detachAfterMs?: number; offlineAfterMs?: number } = {}) {
  const server = await startServer({ home, password: "pw" });
  const chaos = await startChaos(server.port);
  cleanups.push(() => chaos.close(), () => server.close());
  const store = new HostKeyStore({ read: () => undefined, write: () => {} }, [], "/x");
  store.check = () => ({ kind: "known", source: "test" });
  const credentials = createCredentialCache();
  credentials.passwords.set(`u@[127.0.0.1]:${chaos.port}`, "pw");
  const hop: Hop = { label: "t", host: "127.0.0.1", port: chaos.port, user: "u", identityFiles: [], explicitIdentity: false, identitiesOnly: true };
  const session = new Session({
    dial: (r) => dial(r, { hostKeys: store, credentials, readKey: () => undefined, hopTimeoutMs: 2000, keepaliveIntervalMs: 200, keepaliveCountMax: 2 }),
    offlineAfterMs: opts.offlineAfterMs ?? 60_000,
    backoffMs: () => 50,
  });
  await session.connect({ target: hop, jumps: [], ignored: [] } as Route, "t");
  cleanups.push(() => session.disconnect());
  const jobs = new Jobs(session, { root, quickMs: 3000, detachAfterMs: opts.detachAfterMs ?? 5000 });
  return { session, chaos, jobs };
}

const collect = () => { const parts: Buffer[] = []; return { onData: (d: Buffer) => parts.push(d), text: () => Buffer.concat(parts).toString("utf8") }; };

test("pure helpers", () => {
  assert.equal(parseMemory("2G"), 2 * 1024 ** 3);
  assert.equal(parseMemory("512M"), 512 * 1024 ** 2);
  assert.throws(() => parseMemory("1M"), /too small/);
  assert.throws(() => parseMemory("lots"), /Invalid/);
  assert.match(newJobId(), ID_RE);
  assert.doesNotThrow(() => startScript({ id: newJobId(), command: "true", cwd: "/", mode: "none", memoryBytes: 0 }));
});

test("runs a command in cwd with exit code, stderr merged, quoting intact", async () => {
  const { jobs } = await setup();
  const out = collect();
  const r = await jobs.run({ command: `cd .; printf '%s|' "it's" "$((6*7))"; echo err >&2; pwd; exit 3`, cwd: join(home, "work"), memoryBytes: 256 * 1024 ** 2, ...out });
  assert.deepEqual(r.kind === "exited" && r.exitCode, 3);
  assert.equal(out.text(), `it's|42|err\n${join(home, "work")}\n`);
  // Bad cwd: reported, not silently run elsewhere.
  const bad = collect();
  const r2 = await jobs.run({ command: "pwd", cwd: join(home, "missing"), memoryBytes: 256 * 1024 ** 2, ...bad });
  assert.equal(r2.kind === "exited" && r2.exitCode, 97);
  assert.match(bad.text(), /missing/);
});

test("streams output while running and keeps every byte across a dropped link", async () => {
  const { jobs, chaos, session } = await setup();
  const out = collect();
  const seen: number[] = [];
  const p = jobs.run({ command: "for i in $(seq 1 30); do echo line$i; sleep 0.05; done", cwd: home, memoryBytes: 256 * 1024 ** 2, onData: (d) => { out.onData(d); seen.push(Date.now()); } });
  await until(() => out.text().includes("line5"), 5000, "first lines");
  const gen = session.state.generation;
  chaos.drop();
  const r = await p;
  assert.equal(r.kind, "exited");
  assert.ok(session.state.generation > gen, "a reconnect happened");
  const expected = Array.from({ length: 30 }, (_, i) => `line${i + 1}\n`).join("");
  assert.equal(out.text(), expected, "no lost or duplicated bytes");
});

test("the command keeps running while offline; detached result carries the id; follow resumes", async () => {
  const { jobs, chaos } = await setup({ detachAfterMs: 600, offlineAfterMs: 400 });
  const marker = join(home, "ran-once");
  const out = collect();
  let id = "";
  const p = jobs.run({ command: `echo start; echo x >> ${marker}; sleep 1.5; echo end`, cwd: home, memoryBytes: 256 * 1024 ** 2, onStarted: (i) => { id = i; }, ...out });
  await until(() => out.text().includes("start"), 5000, "start");
  chaos.refuse(true);
  chaos.drop();
  const r = await p;
  assert.equal(r.kind, "detached");
  assert.equal(r.id, id);
  chaos.refuse(false);
  await until(() => jobs["session"].state.state === "connected", 5000, "reconnect");
  const rest = collect();
  const r2 = await jobs.follow(id, Buffer.byteLength(out.text()), rest);
  assert.equal(r2.kind === "exited" && r2.exitCode, 0);
  assert.equal(out.text() + rest.text(), "start\nend\n");
  assert.equal(readFileSync(marker, "utf8"), "x\n", "ran exactly once");
  const s = await jobs.status(id);
  assert.equal(s.state, "exited");
  assert.equal((await jobs.read(id, 0, 100)).toString(), "start\nend\n");
  const listed = await jobs.list();
  assert.ok(listed.some((j) => j.id === id && j.command.includes("echo start")));
});

test("start is idempotent: retrying the same id never runs twice", async () => {
  const { session } = await setup();
  const marker = join(home, "idem");
  const id = newJobId();
  const script = startScript({ id, command: `echo y >> ${marker}`, cwd: home, mode: "none", memoryBytes: 0, root });
  for (let i = 0; i < 3; i++) assert.match((await session.run(script, { deadlineMs: 3000 })).stdout.toString(), /PISSH_STARTED/);
  await until(() => existsSync(join(root, "jobs", id, "exit")), 3000, "exit file");
  assert.equal(readFileSync(marker, "utf8"), "y\n");
});

test("abort kills the whole process group; timeout too", async () => {
  const { jobs } = await setup();
  const controller = new AbortController();
  const out = collect();
  let id = "";
  const p = jobs.run({ command: "sleep 30 & sleep 30; echo never", cwd: home, memoryBytes: 256 * 1024 ** 2, signal: controller.signal, onStarted: (i) => { id = i; }, ...out });
  await until(() => id !== "", 5000, "started");
  await new Promise((r) => setTimeout(r, 200));
  const cpid = Number(readFileSync(join(root, "jobs", id, "cpid"), "utf8"));
  controller.abort();
  assert.equal((await p).kind, "aborted");
  await until(() => existsSync(join(root, "jobs", id, "exit")), 8000, "runner to record exit");
  const groupMembers = () => { try { return execFileSync("ps", ["-o", "pid=", "-s", String(cpid)], { encoding: "utf8" }).trim(); } catch { return ""; } };
  await until(() => groupMembers() === "", 3000, "process group to be empty");

  const t = await jobs.run({ command: "sleep 30", cwd: home, memoryBytes: 256 * 1024 ** 2, timeoutSeconds: 0.5, ...collect() });
  assert.equal(t.kind, "timeout");
});

test("job directory is private and refuses a symlinked root", async () => {
  const { jobs, session } = await setup();
  await jobs.run({ command: "true", cwd: home, memoryBytes: 256 * 1024 ** 2, ...collect() });
  const mode = execFileSync("stat", ["-c", "%a", root], { encoding: "utf8" }).trim();
  assert.equal(mode, "700");
  for (const id of readdirSync(join(root, "jobs"))) assert.equal(execFileSync("stat", ["-c", "%a", join(root, "jobs", id)], { encoding: "utf8" }).trim(), "700");
  const evil = join(home, "evil-root");
  execFileSync("ln", ["-s", "/tmp", evil]);
  const r = await session.run(startScript({ id: newJobId(), command: "true", cwd: home, mode: "none", memoryBytes: 0, root: evil }), { deadlineMs: 3000 });
  assert.equal(r.code, 90);
});
