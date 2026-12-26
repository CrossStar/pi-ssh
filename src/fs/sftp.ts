// SFTP-backed file operations with deadlines. See DESIGN §6.
import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { SFTPWrapper, Stats } from "ssh2";
import { OfflineError, type Session } from "../transport/session.ts";
import { DeadlineError, sleep, withDeadline } from "../transport/time.ts";

const CHUNK = 64 * 1024;

/** SFTP status codes → Node-style errors, so Pi's path helpers recognise absence. */
export function mapSftpError(error: unknown, path: string, op: string): Error {
  const e = error as { code?: unknown; message?: string };
  if (typeof e?.code !== "number") return error as Error;
  const map: Record<number, string> = { 2: "ENOENT", 3: "EACCES", 4: "EIO" };
  const code = map[e.code] ?? "EIO";
  const text = code === "ENOENT" ? "no such file or directory" : code === "EACCES" ? "permission denied" : e.message ?? "failure";
  return Object.assign(new Error(`${code}: ${text}, ${op} '${path}'`), { code, path, sftpCode: e.code });
}

/**
 * True when the error is about the link, not the file, so a mutation's outcome is
 * unknown. File-system answers carry `sftpCode` (or a local errno we raised);
 * aborts are the user's choice. Everything else is the transport.
 */
export function isTransportError(error: unknown): boolean {
  if (error instanceof OfflineError || error instanceof DeadlineError) return true;
  const e = error as { sftpCode?: unknown; code?: unknown; name?: string; message?: string };
  if (e?.sftpCode !== undefined) return false;
  if (e?.name === "AbortError" || e?.message === "Operation aborted") return false;
  if (e?.code === "ENOTDIR") return false;
  return true;
}

export const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

export interface RemoteFsOptions {
  quickMs: number;
  /** How long a mutation interrupted by a drop waits for the link before giving up on verification. */
  verifyWaitMs: number;
}

export class RemoteFs {
  private session: Session;
  private opts: RemoteFsOptions;
  /** attrs from the last readdir, so ls doesn't stat every entry over the wire. */
  private dirCache = new Map<string, { at: number; attrs: Stats }>();

  constructor(session: Session, opts: RemoteFsOptions) {
    this.session = session;
    this.opts = opts;
  }

  private async call<T>(what: string, path: string, fn: (sftp: SFTPWrapper, cb: (err: Error | undefined | null, v?: T) => void) => void, signal?: AbortSignal): Promise<T> {
    const sftp = await this.session.sftp(this.opts.quickMs);
    const work = new Promise<T>((resolve, reject) => {
      fn(sftp, (err, v) => (err ? reject(mapSftpError(err, path, what)) : resolve(v as T)));
    });
    return withDeadline(`${what} ${path}`, this.opts.quickMs, work, undefined, signal);
  }

  stat(path: string): Promise<Stats> {
    const cached = this.dirCache.get(path);
    if (cached && Date.now() - cached.at < 2000 && !cached.attrs.isSymbolicLink()) return Promise.resolve(cached.attrs);
    return this.call<Stats>("stat", path, (s, cb) => s.stat(path, cb));
  }

  lstat(path: string): Promise<Stats> {
    return this.call<Stats>("lstat", path, (s, cb) => s.lstat(path, cb));
  }

  async exists(path: string): Promise<boolean> {
    try { await this.stat(path); return true; } catch (e) { if ((e as { code?: string }).code === "ENOENT") return false; throw e; }
  }

  async readdir(path: string): Promise<string[]> {
    const list = await this.call<Array<{ filename: string; attrs: Stats }>>("readdir", path, (s, cb) => s.readdir(path, cb as never));
    const now = Date.now();
    for (const e of list) this.dirCache.set(posix.join(path, e.filename), { at: now, attrs: e.attrs });
    return list.map((e) => e.filename).filter((n) => n !== "." && n !== "..");
  }

  realpath(path: string): Promise<string> {
    return this.call<string>("realpath", path, (s, cb) => s.realpath(path, cb));
  }

  /** Stream a file in chunks; each chunk has its own deadline, so big files are fine on a slow link. */
  async *chunks(path: string, opts: { signal?: AbortSignal; limit?: number } = {}): AsyncGenerator<Buffer> {
    const handle = await this.call<Buffer>("open", path, (s, cb) => s.open(path, "r", cb));
    let pos = 0;
    try {
      for (;;) {
        if (opts.signal?.aborted) return;
        const want = opts.limit === undefined ? CHUNK : Math.min(CHUNK, opts.limit - pos);
        if (want <= 0) return;
        const buf = Buffer.alloc(want);
        const n = await this.call<number>("read", path, (s, cb) => s.read(handle, buf, 0, want, pos, (err, bytes) => cb(err, bytes)), opts.signal);
        if (!n) return;
        pos += n;
        yield n === want ? buf : buf.subarray(0, n);
      }
    } finally {
      this.call("close", path, (s, cb) => s.close(handle, cb)).catch(() => {});
    }
  }

  async readFile(path: string, signal?: AbortSignal, limit?: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const c of this.chunks(path, { signal, limit })) parts.push(c);
    return Buffer.concat(parts);
  }

  async mkdirp(dir: string): Promise<void> {
    const missing: string[] = [];
    for (let d = dir; ; d = posix.dirname(d)) {
      try {
        const st = await this.stat(d);
        if (!st.isDirectory()) throw Object.assign(new Error(`ENOTDIR: not a directory, mkdir '${d}'`), { code: "ENOTDIR" });
        break;
      } catch (e) {
        if ((e as { code?: string }).code !== "ENOENT" || d === "/") throw e;
        missing.push(d);
      }
    }
    for (const d of missing.reverse()) {
      try { await this.call("mkdir", d, (s, cb) => s.mkdir(d, cb)); }
      catch (e) { if (!(await this.exists(d))) throw e; }
    }
  }

  /**
   * Atomic replace: write a temp file next to the target, copy the old mode, rename over it.
   * A symlink target is followed so the link stays a link. If the link drops mid-way the
   * outcome is checked by hash after reconnecting; we never retry blindly.
   */
  async writeFile(path: string, content: string | Buffer, signal?: AbortSignal): Promise<void> {
    const data = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    let target = path;
    let mode: number | undefined;
    try {
      const l = await this.lstat(path);
      if (l.isSymbolicLink()) target = await this.realpath(path);
      mode = (await this.stat(target)).mode & 0o7777;
    } catch (e) {
      if ((e as { code?: string }).code !== "ENOENT") throw e;
    }
    const tmp = posix.join(posix.dirname(target), `.${posix.basename(target)}.pi-ssh-${randomBytes(4).toString("hex")}.tmp`);
    try {
      await this.writeRaw(tmp, data, mode ?? 0o644, signal);
      await this.rename(tmp, target);
      this.dirCache.delete(target);
    } catch (error) {
      if (!isTransportError(error)) {
        this.call("unlink", tmp, (s, cb) => s.unlink(tmp, cb)).catch(() => {});
        throw error;
      }
      await this.verifyAfterDrop(target, tmp, data, error as Error);
    }
  }

  private async verifyAfterDrop(target: string, tmp: string, data: Buffer, cause: Error): Promise<void> {
    const unknown = (why: string) => new Error(`Connection lost while writing ${target} (${cause.message}); ${why} The write was not retried. Read the file to see its current content before changing it again.`);
    // The session may not have noticed the drop yet, so ready() can return the dying
    // transport. Keep trying until a read-back succeeds or the wait runs out.
    const end = Date.now() + this.opts.verifyWaitMs;
    let now: Buffer | undefined;
    while (!now) {
      const left = end - Date.now();
      if (left <= 0) throw unknown("could not reconnect to check the result.");
      try {
        await this.session.ready(left);
        now = await this.readFile(target);
      } catch (e) {
        if (!isTransportError(e)) throw unknown("the file could not be read back.");
        await sleep(Math.min(300, Math.max(0, end - Date.now())));
      }
    }
    this.call("unlink", tmp, (s, cb) => s.unlink(tmp, cb)).catch(() => {});
    if (sha256(now) !== sha256(data)) throw unknown("the file does not hold the new content.");
  }

  private async writeRaw(path: string, data: Buffer, mode: number, signal?: AbortSignal): Promise<void> {
    const handle = await this.call<Buffer>("open", path, (s, cb) => s.open(path, "wx", { mode }, cb));
    try {
      for (let pos = 0; pos < data.length; pos += CHUNK) {
        if (signal?.aborted) throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
        const end = Math.min(pos + CHUNK, data.length);
        await this.call("write", path, (s, cb) => s.write(handle, data, pos, end - pos, pos, (err) => cb(err)), signal);
      }
      // umask may have narrowed the mode at create time.
      await this.call("chmod", path, (s, cb) => s.fchmod(handle, mode, cb));
    } finally {
      await this.call("close", path, (s, cb) => s.close(handle, cb)).catch(() => {});
    }
  }

  /** @internal exposed for fault-injection tests */
  async rename(from: string, to: string): Promise<void> {
    // posix-rename replaces the target atomically; plain SFTP rename refuses to overwrite.
    await this.call("rename", to, (s, cb) => {
      if (typeof (s as unknown as { ext_openssh_rename?: unknown }).ext_openssh_rename === "function") {
        try { s.ext_openssh_rename(from, to, cb); return; } catch { /* extension not offered */ }
      }
      s.rename(from, to, cb);
    });
  }
}
