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

const IMAGE_SNIFF_BYTES = 4100;
/** Old content up to this size is read to build write's patch. */
const PATCH_MAX_BYTES = 1024 * 1024;

/** Pi expands `~` with the local home; map it to the remote one first. */
export function remotePath(p: string, home: string | undefined): string {
  if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\")) throw new Error(`${p} is a Windows path; the SSH host uses POSIX paths`);
  if (home && (p === "~" || p.startsWith("~/"))) return home + p.slice(1);
  return p;
}

export function readOperations(fs: RemoteFs): ReadOperations {
  return {
    readFile: (p) => fs.readFile(p),
    access: async (p) => { await fs.stat(p); },
    detectImageMimeType: async (p) => detectSupportedImageMimeType(await fs.readFile(p, undefined, IMAGE_SNIFF_BYTES)),
    createReadStream: (p, o) => fs.chunks(p, { signal: o.signal }),
  };
}

/** Edit ops that refuse to write when the file changed since edit read it. */
export function editOperations(fs: RemoteFs): EditOperations {
  const seen = new Map<string, string>();
  return {
    readFile: async (p) => { const b = await fs.readFile(p); seen.set(p, sha256(b)); return b; },
    access: async (p) => { await fs.stat(p); },
    writeFile: async (p, content) => {
      const before = seen.get(p);
      if (before !== undefined && sha256(await fs.readFile(p)) !== before) {
        throw new Error(`${p} changed on the remote host while it was being edited; nothing was written. Read it again and redo the edit.`);
      }
      await fs.writeFile(p, content);
    },
  };
}

export function lsOperations(fs: RemoteFs): LsOperations {
  return { exists: (p) => fs.exists(p), stat: (p) => fs.stat(p), readdir: (p) => fs.readdir(p) };
}

export function registerFsTools(pi: ExtensionAPI, rt: Runtime, jobs: Jobs): RemoteFs {
  const fs = new RemoteFs(rt.session, { quickMs: rt.settings.quickMs, verifyWaitMs: 120_000 });
  const here = process.cwd();
  const connected = () => (rt.endpoint && rt.cwd ? rt.cwd : undefined);
  const mapPath = <T extends { path?: string }>(params: T): T => (params.path === undefined ? params : { ...params, path: remotePath(params.path, rt.home) });

  // read
  const read = createReadToolDefinition(here);
  pi.registerTool({
    ...read,
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = connected();
      if (!cwd) return createReadToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
      return createReadToolDefinition(cwd, { operations: readOperations(fs) }).execute(id, mapPath(params), signal, onUpdate, withCwd(ctx, cwd));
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
      return createEditToolDefinition(cwd, { operations: editOperations(fs) }).execute(id, mapPath(params), signal, onUpdate, withCwd(ctx, cwd));
    },
  });

  // ls
  const ls = createLsToolDefinition(here);
  pi.registerTool({
    ...ls,
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = connected();
      if (!cwd) return createLsToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
      return createLsToolDefinition(cwd, { operations: lsOperations(fs) }).execute(id, mapPath(params), signal, onUpdate, withCwd(ctx, cwd));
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
