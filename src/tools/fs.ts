// Remote read/write/edit/grep/find/ls. Built-in definitions do the work wherever their
// operations hooks reach (read, write, edit, ls); grep and find run on the host.
import { posix } from "node:path";
import {
  createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition,
  createReadToolDefinition, createWriteToolDefinition, generateUnifiedPatch, withFileMutationQueue,
  type EditOperations, type ExtensionAPI, type LsOperations, type ReadOperations,
} from "@earendil-works/pi-coding-agent";
import type { Jobs } from "../jobs/jobs.ts";
import { RemoteFs, sha256 } from "../fs/sftp.ts";
import { remoteFind, remoteGrep, type FindParams, type GrepParams } from "../fs/search.ts";
import type { Runtime } from "../runtime.ts";
import { withCwd } from "./bash.ts";
import { detectSupportedImageMimeType } from "./mime.ts";
import { codecFor, identityCodec, type PathCodec } from "../fs/winpath.ts";

const IMAGE_SNIFF_BYTES = 4100;
/** Old content up to this size is read to build write's patch. */
const PATCH_MAX_BYTES = 1024 * 1024;

/** Pi expands `~` with the local home; map it to the remote one first. */
export function remotePath(p: string, home: string | undefined): string {
  if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\")) throw new Error(`${p} is a Windows path; the SSH host uses POSIX paths`);
  if (home && (p === "~" || p.startsWith("~/"))) return home + p.slice(1);
  return p;
}

export function readOperations(fs: RemoteFs, c: PathCodec = identityCodec): ReadOperations {
  return {
    readFile: (p) => fs.readFile(c.decode(p)),
    access: async (p) => { await fs.stat(c.decode(p)); },
    detectImageMimeType: async (p) => detectSupportedImageMimeType(await fs.readFile(c.decode(p), undefined, IMAGE_SNIFF_BYTES)),
    createReadStream: (p, o) => fs.chunks(c.decode(p), { signal: o.signal }),
  };
}

/** Edit ops that refuse to write when the file changed since edit read it. */
export function editOperations(fs: RemoteFs, c: PathCodec = identityCodec): EditOperations {
  const seen = new Map<string, string>();
  return {
    readFile: async (e) => { const p = c.decode(e); const b = await fs.readFile(p); seen.set(p, sha256(b)); return b; },
    access: async (p) => { await fs.stat(c.decode(p)); },
    writeFile: async (e, content) => {
      const p = c.decode(e);
      const before = seen.get(p);
      if (before !== undefined && sha256(await fs.readFile(p)) !== before) {
        throw new Error(`${p} changed on the remote host while it was being edited; nothing was written. Read it again and redo the edit.`);
      }
      await fs.writeFile(p, content);
    },
  };
}

export function lsOperations(fs: RemoteFs, c: PathCodec = identityCodec): LsOperations {
  return { exists: (p) => fs.exists(c.decode(p)), stat: (p) => fs.stat(c.decode(p)), readdir: (p) => fs.readdir(c.decode(p)) };
}

/** Every string inside `v` passed through `f`; for results and errors of built-ins fed encoded paths. */
function mapStrings<T>(v: T, f: (s: string) => string): T {
  if (typeof v === "string") return f(v) as T;
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f)) as T;
  if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)])) as T;
  }
  return v;
}

/**
 * Skill files live on this machine: the system prompt lists them with local absolute paths.
 * A read of a path inside a loaded skill's directory stays local even while connected.
 */
export function isLocalSkillPath(p: string, skillDirs: readonly string[]): boolean {
  if (!posix.isAbsolute(p)) return false;
  const norm = posix.normalize(p);
  return skillDirs.some((d) => norm === d || norm.startsWith(d.endsWith("/") ? d : `${d}/`));
}

export function registerFsTools(
  pi: ExtensionAPI, rt: Runtime, jobs: Jobs, platform: NodeJS.Platform = process.platform,
  skillDirs: () => readonly string[] = () => [],
): RemoteFs {
  const fs = new RemoteFs(rt.session, { quickMs: rt.settings.quickMs, verifyWaitMs: 120_000 });
  const here = process.cwd();
  const connected = () => (rt.endpoint && rt.cwd ? rt.cwd : undefined);
  const mapPath = <T extends { path?: string }>(params: T): T => (params.path === undefined ? params : { ...params, path: remotePath(params.path, rt.home) });
  // The built-ins resolve paths with local rules; on Windows they get encoded
  // absolute paths (see winpath.ts) and everything they say is decoded again.
  const codec = codecFor(platform);
  type Exec = (id: string, params: any, signal: AbortSignal | undefined, onUpdate: any, ctx: any) => Promise<any>;
  const viaBuiltin = async (execute: Exec, cwd: string, id: string, params: { path?: string }, signal: AbortSignal | undefined, onUpdate: any, ctx: any) => {
    if (codec === identityCodec) return execute(id, mapPath(params), signal, onUpdate, withCwd(ctx, cwd));
    const abs = posix.resolve(cwd, remotePath(params.path ?? ".", rt.home));
    const back = (s: string) => codec.decodeText(s);
    const up = onUpdate && ((u: unknown) => onUpdate(mapStrings(u, back)));
    try {
      return mapStrings(await execute(id, { ...params, path: codec.encode(abs) }, signal, up, withCwd(ctx, codec.encode(cwd))), back);
    } catch (error) {
      if (error instanceof Error) error.message = back(error.message);
      throw error;
    }
  };

  // read
  const read = createReadToolDefinition(here);
  pi.registerTool({
    ...read,
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = connected();
      if (!cwd) return createReadToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
      if (isLocalSkillPath(params.path, skillDirs())) {
        const r = await createReadToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
        return { ...r, details: { ...(r.details ?? {}), ranLocally: true } };
      }
      const def = createReadToolDefinition(codec.encode(cwd), { operations: readOperations(fs, codec) });
      return viaBuiltin(def.execute.bind(def), cwd, id, params, signal, onUpdate, ctx);
    },
  });

  // write: atomic replace, plus the host's `details.patch` convention when a file was replaced.
  const write = createWriteToolDefinition(here);
  pi.registerTool({
    ...write,
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = connected();
      if (!cwd) return createWriteToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
      const path = posix.resolve(cwd, remotePath(params.path, rt.home));
      return withFileMutationQueue(path, async () => {
        let before: string | undefined;
        try {
          const st = await fs.stat(path);
          if (st.isFile() && st.size <= PATCH_MAX_BYTES) before = (await fs.readFile(path, signal)).toString("utf8");
        } catch (e) { if ((e as { code?: string }).code !== "ENOENT") throw e; }
        if (signal?.aborted) throw new Error("Operation aborted");
        await fs.mkdirp(posix.dirname(path));
        await fs.writeFile(path, params.content, signal);
        const patch = before !== undefined && before !== params.content ? generateUnifiedPatch(params.path, before, params.content) : undefined;
        return { content: [{ type: "text" as const, text: `Successfully wrote to ${params.path}` }], details: patch ? { patch } : undefined } as never;
      });
    },
  });

  // edit
  const edit = createEditToolDefinition(here);
  pi.registerTool({
    ...edit,
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = connected();
      if (!cwd) return createEditToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
      const def = createEditToolDefinition(codec.encode(cwd), { operations: editOperations(fs, codec) });
      return viaBuiltin(def.execute.bind(def), cwd, id, params, signal, onUpdate, ctx);
    },
  });

  // ls
  const ls = createLsToolDefinition(here);
  pi.registerTool({
    ...ls,
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = connected();
      if (!cwd) return createLsToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
      const def = createLsToolDefinition(codec.encode(cwd), { operations: lsOperations(fs, codec) });
      return viaBuiltin(def.execute.bind(def), cwd, id, params, signal, onUpdate, ctx);
    },
  });

  const locate = async (cwd: string, p: string | undefined) => {
    const abs = posix.resolve(cwd, remotePath(p || ".", rt.home));
    try { return { abs, isDirectory: (await fs.stat(abs)).isDirectory() }; }
    catch (e) { if ((e as { code?: string }).code === "ENOENT") throw new Error(`Path not found: ${abs}`); throw e; }
  };

  // grep
  const grep = createGrepToolDefinition(here);
  pi.registerTool({
    ...grep,
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = connected();
      if (!cwd) return createGrepToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
      const [{ abs, isDirectory }, probe] = await Promise.all([locate(cwd, params.path), jobs.probe()]);
      return remoteGrep(rt.session, params as GrepParams, abs, isDirectory, probe.tools.has("rg"), { quickMs: rt.settings.quickMs, signal });
    },
  });

  // find
  const find = createFindToolDefinition(here);
  pi.registerTool({
    ...find,
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = connected();
      if (!cwd) return createFindToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
      const [{ abs, isDirectory }, probe] = await Promise.all([locate(cwd, params.path), jobs.probe()]);
      if (!isDirectory) throw new Error(`Not a directory: ${abs}`);
      return remoteFind(rt.session, params as FindParams, abs, probe.tools.has("fd"), { quickMs: rt.settings.quickMs, signal });
    },
  });

  return fs;
}
