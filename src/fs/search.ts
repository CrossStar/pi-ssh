// Remote grep/find: run rg/fd (or grep/find) on the host and shape the output like Pi's built-ins.
import { posix } from "node:path";
import { createInterface } from "node:readline";
import { DEFAULT_MAX_BYTES, formatSize, truncateHead, truncateLine, type GrepToolDetails, type FindToolDetails } from "@earendil-works/pi-coding-agent";
import type { Session } from "../transport/session.ts";
import { sh } from "../transport/quote.ts";

const GREP_MAX_LINE_LENGTH = 500;
/** Remote searches get killed after this long; the tool reports it instead of hanging on a slow filesystem. */
const SEARCH_SECONDS = 120;

type Text = { content: Array<{ type: "text"; text: string }>; details: any };
const text = (t: string, details?: unknown): Text => ({ content: [{ type: "text", text: t }], details });

/**
 * Run a command and feed stdout lines to `onLine` until it returns false (then the
 * channel is closed). Resolves with the exit code and stderr.
 */
export async function streamLines(session: Session, command: string, onLine: (line: string) => boolean | void, opts: { quickMs: number; signal?: AbortSignal }): Promise<{ code: number | null; stderr: string; stopped: boolean }> {
  const channel = await session.exec(command, opts.quickMs, opts.signal);
  return new Promise((resolve, reject) => {
    let stderr = "";
    let stopped = false;
    let done = false;
    const rl = createInterface({ input: channel });
    const onAbort = () => { stopped = true; try { channel.close(); } catch { /* ignore */ } };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    rl.on("line", (line) => {
      if (stopped) return;
      if (onLine(line) === false) { stopped = true; try { channel.close(); } catch { /* ignore */ } }
    });
    channel.stderr.on("data", (d: Buffer) => { if (stderr.length < 64 * 1024) stderr += d.toString("utf8"); });
    channel.on("error", (e: Error) => { if (!done) { done = true; reject(e); } });
    channel.on("close", (code?: number | null) => {
      opts.signal?.removeEventListener("abort", onAbort);
      rl.close();
      if (done) return;
      done = true;
      if (opts.signal?.aborted) return reject(new Error("Operation aborted"));
      resolve({ code: typeof code === "number" ? code : null, stderr, stopped });
    });
    channel.end();
  });
}

const decodeRg = (d: { text?: string; bytes?: string } | undefined) =>
  typeof d?.text === "string" ? d.text : typeof d?.bytes === "string" ? Buffer.from(d.bytes, "base64").toString("utf8") : "";

export interface GrepParams { pattern: string; path?: string; glob?: string; ignoreCase?: boolean; literal?: boolean; context?: number; limit?: number }

/**
 * Same output and details as Pi's grep. `searchPath` is absolute on the remote,
 * `isDirectory` already known. Uses rg when present, else GNU grep.
 */
export async function remoteGrep(session: Session, p: GrepParams, searchPath: string, isDirectory: boolean, hasRg: boolean, opts: { quickMs: number; signal?: AbortSignal }): Promise<Text> {
  const contextValue = p.context && p.context > 0 ? Math.min(Math.floor(p.context), 1000) : 0;
  const effectiveLimit = Math.max(1, Math.floor(p.limit ?? 100));
  const glob = p.glob?.replace(/^(!?)(?:\.\/)+/, "$1");
  const where = isDirectory ? "." : searchPath;
  const cd = isDirectory ? `cd ${sh(searchPath)} && ` : "";
  let cmd: string;
  if (hasRg) {
    const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
    if (p.ignoreCase) args.push("--ignore-case");
    if (p.literal) args.push("--fixed-strings");
    if (glob) args.push("--glob", glob);
    if (contextValue) args.push("--context", String(contextValue));
    args.push("--", p.pattern, where);
    cmd = `${cd}exec timeout ${SEARCH_SECONDS} rg ${args.map(sh).join(" ")}`;
  } else {
    // -Z puts a NUL after the file name, so names with ':' parse unambiguously.
    const args = ["-rnIHZ", "--color=never", "--exclude-dir=.git"];
    if (p.ignoreCase) args.push("-i");
    args.push(p.literal ? "-F" : "-E");
    if (glob && !glob.startsWith("!")) args.push(`--include=${posix.basename(glob)}`);
    if (contextValue) args.push("-C", String(contextValue));
    args.push("-e", p.pattern, "--", where);
    cmd = `${cd}exec timeout ${SEARCH_SECONDS} grep ${args.map(sh).join(" ")}`;
  }

  const formatPath = (file: string) => {
    if (isDirectory) {
      const rel = posix.relative(searchPath, posix.resolve(searchPath, file));
      if (rel && !rel.startsWith("..")) return rel;
    }
    return posix.basename(file);
  };
  const outputLines: string[] = [];
  let outputBytes = 0;
  let outputLineCount = 0;
  let matchCount = 0;
  let matchLimitReached = false;
  let linesTruncated = false;
  let limitHit = false;
  let trailingEnd = 0;
  let lastFile: string | undefined;
  const push = (file: string, n: number, line: string, isMatch: boolean) => {
    lastFile = file;
    const { text: t, wasTruncated } = truncateLine(line.replace(/\r?\n?$/, ""), GREP_MAX_LINE_LENGTH);
    if (wasTruncated) linesTruncated = true;
    const rel = formatPath(file);
    const out = isMatch ? `${rel}:${n}: ${t}` : `${rel}-${n}- ${t}`;
    if (outputBytes - 1 <= DEFAULT_MAX_BYTES) outputLines.push(out);
    outputBytes += Buffer.byteLength(out, "utf8") + 1;
    outputLineCount++;
  };
  const onEvent = (file: string, n: number, line: string, isMatch: boolean): boolean => {
    if (!limitHit) {
      push(file, n, line, isMatch);
      if (!isMatch) return true;
      matchCount++;
      if (matchCount >= effectiveLimit) { limitHit = true; trailingEnd = n + contextValue; }
      return true;
    }
    const inWindow = file === lastFile && n <= trailingEnd;
    if (inWindow) push(file, n, line, false);
    if (isMatch) matchLimitReached = true;
    return !(matchLimitReached && !(inWindow && n < trailingEnd));
  };
  const parse = hasRg
    ? (line: string) => {
        if (!line.trim()) return true;
        let ev: any;
        try { ev = JSON.parse(line); } catch { return true; }
        const isMatch = ev.type === "match";
        if (!isMatch && ev.type !== "context") return true;
        const file = decodeRg(ev.data?.path);
        const n = ev.data?.line_number;
        if (!file || typeof n !== "number") return true;
        return onEvent(file, n, decodeRg(ev.data?.lines), isMatch);
      }
    : (line: string) => {
        const nul = line.indexOf("\0");
        if (nul < 0) return true; // "--" group separators
        const file = line.slice(0, nul);
        const m = /^(\d+)([:-])/.exec(line.slice(nul + 1));
        if (!m) return true;
        return onEvent(file, Number(m[1]), line.slice(nul + 1 + m[0].length), m[2] === ":");
      };

  const r = await streamLines(session, cmd, parse, opts);
  if (!r.stopped && r.code === 124) throw new Error(`Search took longer than ${SEARCH_SECONDS}s on the remote host and was stopped. Narrow the path or glob.`);
  if (!r.stopped && r.code !== 0 && r.code !== 1 && matchCount === 0) throw new Error(r.stderr.trim() || `${hasRg ? "rg" : "grep"} exited with code ${r.code}`);
  if (matchCount === 0) return text("No matches found");

  const truncation = truncateHead(outputLines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
  truncation.totalLines = outputLineCount;
  truncation.totalBytes = outputBytes - 1;
  let output = truncation.content;
  const details: GrepToolDetails = {};
  const notices: string[] = [];
  if (matchLimitReached) { notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`); details.matchLimitReached = effectiveLimit; }
  if (truncation.truncated) { notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`); details.truncation = truncation; }
  if (linesTruncated) { notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`); details.linesTruncated = true; }
  if (notices.length) output += `\n\n[${notices.join(". ")}]`;
  return text(output, Object.keys(details).length ? details : undefined);
}

export interface FindParams { pattern: string; path?: string; limit?: number }

/** Same output and details as Pi's find. Uses fd when present, else find(1). */
export async function remoteFind(session: Session, p: FindParams, searchPath: string, hasFd: boolean, opts: { quickMs: number; signal?: AbortSignal }): Promise<Text> {
  const effectiveLimit = Math.max(1, Math.floor(p.limit ?? 1000));
  let pattern = p.pattern.replace(/^(?:\.\/)+/, "");
  const isPathPattern = pattern.includes("/");
  let cmd: string;
  if (hasFd) {
    const ignoreCase = pattern === pattern.toLowerCase();
    const args = ["--color=never", "--hidden", "--glob", "--max-results", String(effectiveLimit + 1)];
    if (isPathPattern) args.push("--full-path");
    if (isPathPattern && !pattern.startsWith("/")) {
      pattern = `${searchPath.replace(/\/+$/, "").replace(/[\\*?[\]{}]/g, "\\$&")}/${pattern}`;
      if (ignoreCase) args.push("--ignore-case");
    }
    args.push("--", pattern, searchPath);
    // Like the built-in: outside a git repo, still honour .gitignore files.
    cmd = `d=${sh(searchPath)}; extra=--no-require-git; while :; do [ -e "$d/.git" ] && { extra=; break; }; [ "$d" = / ] && break; d=$(dirname "$d"); done; exec timeout ${SEARCH_SECONDS} fd $extra ${args.map(sh).join(" ")}`;
  } else {
    const test = isPathPattern ? `-path ${sh(pattern.startsWith("/") ? pattern : `${searchPath.replace(/\/+$/, "")}/${pattern}`)}` : `-name ${sh(pattern)}`;
    cmd = `exec timeout ${SEARCH_SECONDS} find ${sh(searchPath)} \\( -name .git -o -name node_modules \\) -prune -o ${test} -print 2>/dev/null | head -n ${effectiveLimit + 1}`;
  }
  const stored: string[] = [];
  let count = 0;
  let bytes = 0;
  let limitReached = false;
  const r = await streamLines(session, cmd, (raw) => {
    const line = raw.replace(/\r$/, "").trim();
    if (!line) return true;
    if (count === effectiveLimit) { limitReached = true; return false; }
    const rel = line.startsWith("/") ? posix.relative(searchPath, line) + (line.endsWith("/") ? "/" : "") : line;
    count++;
    if (bytes - 1 <= DEFAULT_MAX_BYTES) stored.push(rel);
    bytes += Buffer.byteLength(rel, "utf8") + 1;
    return true;
  }, opts);
  if (!r.stopped && r.code === 124) throw new Error(`Search took longer than ${SEARCH_SECONDS}s on the remote host and was stopped. Narrow the path or pattern.`);
  if (!r.stopped && r.code !== 0 && count === 0) throw new Error(r.stderr.trim() || `${hasFd ? "fd" : "find"} exited with code ${r.code}`);
  if (count === 0) return text("No files found matching pattern");
  const truncation = { ...truncateHead(stored.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER }), totalLines: count, totalBytes: bytes - 1 };
  let output = truncation.content;
  const details: FindToolDetails = {};
  const notices: string[] = [];
  if (limitReached) { notices.push(`${effectiveLimit} results limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`); details.resultLimitReached = effectiveLimit; }
  if (truncation.truncated) { notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`); details.truncation = truncation; }
  if (notices.length) output += `\n\n[${notices.join(". ")}]`;
  return text(output, Object.keys(details).length ? details : undefined);
}
