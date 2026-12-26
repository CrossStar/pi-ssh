// Turn a ProxyCommand child process into the duplex stream ssh2 accepts as `sock`.
import { spawn, type ChildProcess } from "node:child_process";
import { Duplex } from "node:stream";

export interface ProxyStream extends Duplex {
  /** Kill the child: SIGTERM, then SIGKILL after graceMs. Idempotent. */
  kill(): void;
  /** Last stderr output (bounded), for error messages. */
  stderrTail(): string;
  readonly child: ChildProcess;
}

const STDERR_LIMIT = 4096;

export function spawnProxy(command: string, opts: { graceMs?: number; spawnImpl?: typeof spawn } = {}): ProxyStream {
  const isWindows = process.platform === "win32";
  const child = (opts.spawnImpl ?? spawn)(isWindows ? "cmd.exe" : "/bin/sh", isWindows ? ["/d", "/s", "/c", command] : ["-c", command], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    // Own process group so the whole pipeline (e.g. `ssh -W` or `nc`) is killed together.
    detached: !isWindows,
  });
  let stderr = "";
  let killed = false;
  let killTimer: NodeJS.Timeout | undefined;

  const stream = new Duplex({
    read() { child.stdout?.resume(); },
    write(chunk, _enc, cb) {
      if (!child.stdin || child.stdin.destroyed) return cb(new Error("ProxyCommand stdin closed"));
      child.stdin.write(chunk, cb);
    },
    final(cb) { child.stdin?.end(); cb(); },
    destroy(err, cb) { kill(); cb(err); },
  }) as ProxyStream;

  child.stdout?.on("data", (data: Buffer) => { if (!stream.push(data)) child.stdout?.pause(); });
  child.stdout?.on("end", () => stream.push(null));
  child.stderr?.on("data", (data: Buffer) => { stderr = (stderr + data.toString("utf8")).slice(-STDERR_LIMIT); });
  child.stdin?.on("error", () => { /* surfaced as exit */ });
  child.on("error", (err) => stream.destroy(new Error(`ProxyCommand failed to start: ${err.message}`)));
  child.on("exit", (code, signal) => {
    if (killTimer) clearTimeout(killTimer);
    if (!stream.destroyed) {
      const why = signal ? `signal ${signal}` : `exit code ${code}`;
      const tail = stderr.trim() ? `: ${stderr.trim().split("\n").slice(-3).join(" | ")}` : "";
      stream.destroy(new Error(`ProxyCommand ended (${why})${tail}`));
    }
  });

  function signalGroup(sig: NodeJS.Signals) {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
    try { isWindows ? child.kill(sig) : process.kill(-child.pid, sig); }
    catch { try { child.kill(sig); } catch { /* already gone */ } }
  }
  function kill() {
    if (killed) return;
    killed = true;
    signalGroup("SIGTERM");
    killTimer = setTimeout(() => signalGroup("SIGKILL"), opts.graceMs ?? 2000);
    killTimer.unref();
  }

  Object.defineProperty(stream, "child", { value: child });
  stream.kill = kill;
  stream.stderrTail = () => stderr;
  return stream;
}
