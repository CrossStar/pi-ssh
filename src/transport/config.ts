// Resolve an SSH target the way OpenSSH would for the subset pi-ssh supports.
// Pure functions only: the file reader is injected so tests need no real ~/.ssh.
import { homedir, userInfo } from "node:os";
import { posix, win32 } from "node:path";

export interface Hop {
  /** What the user typed for this hop (alias or user@host), used in messages. */
  label: string;
  host: string;
  port: number;
  user: string;
  /** Explicit identity files in order; empty means "try the defaults". */
  identityFiles: string[];
  /** True when identity files came from IdentityFile/-i rather than defaults. */
  explicitIdentity: boolean;
  identitiesOnly: boolean;
  connectTimeoutMs?: number;
}

export interface Route {
  /** Final destination. */
  target: Hop;
  /** Jump hosts in connection order (first is dialled directly or via proxyCommand). */
  jumps: Hop[];
  /** ProxyCommand for the first hop of the chain, already token-expanded. */
  proxyCommand?: string;
  /** Directives present in the config that pi-ssh ignores. */
  ignored: string[];
}

export interface ConfigSource {
  /** Returns file text, or undefined when the file does not exist. */
  read(path: string): string | undefined;
  /** Lists a directory (for Include globs); undefined when missing. */
  list(dir: string): string[] | undefined;
  home: string;
  localUser: string;
  /** Main config path, default ~/.ssh/config. */
  path?: string;
}

export function defaultSource(fs: { readFileSync: Function; readdirSync: Function }): ConfigSource {
  return {
    read: (p) => { try { return fs.readFileSync(p, "utf8"); } catch (e: any) { if (e?.code === "ENOENT") return undefined; throw e; } },
    list: (d) => { try { return fs.readdirSync(d); } catch (e: any) { if (e?.code === "ENOENT") return undefined; throw e; } },
    home: homedir(),
    localUser: userInfo().username,
  };
}

// Directives that change how we connect. Everything else is reported as ignored.
const USED = new Set(["host", "hostname", "user", "port", "identityfile", "identitiesonly", "proxyjump", "proxycommand", "connecttimeout", "include"]);
// Directives that only affect the OpenSSH client and are safe to ignore without comment.
const QUIET = new Set([
  "serveraliveinterval", "serveralivecountmax", "tcpkeepalive", "controlmaster", "controlpath", "controlpersist",
  "forwardagent", "forwardx11", "addkeystoagent", "usekeychain", "loglevel", "compression", "hashknownhosts",
  "stricthostkeychecking", "userknownhostsfile", "preferredauthentications", "pubkeyauthentication",
  "passwordauthentication", "kbdinteractiveauthentication", "requesttty", "sendenv", "setenv", "visualhostkey",
  "updatehostkeys", "checkhostip", "gssapiauthentication", "batchmode",
]);

interface Line { key: string; value: string; file: string; line: number }

function tokenize(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[1] ?? m[2]);
  return out;
}

function parseLines(source: ConfigSource, file: string, depth: number, seen: Set<string>): Line[] {
  if (depth > 8) throw new Error(`SSH config Include nesting too deep at ${file}`);
  const text = source.read(file);
  if (text === undefined) return [];
  const out: Line[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const m = /^([A-Za-z][A-Za-z0-9]*)\s*(?:=\s*|\s+)(.*)$/.exec(trimmed);
    if (!m) throw new Error(`Cannot parse SSH config line ${file}:${index + 1}: ${trimmed}`);
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === "match") throw new Error(`SSH config Match blocks are not supported (${file}:${index + 1})`);
    if (key === "include") {
      for (const pattern of tokenize(value)) {
        for (const included of expandInclude(source, pattern)) {
          if (seen.has(included)) continue;
          seen.add(included);
          out.push(...parseLines(source, included, depth + 1, seen));
        }
      }
      return;
    }
    out.push({ key, value, file, line: index + 1 });
  });
  return out;
}

function expandInclude(source: ConfigSource, pattern: string): string[] {
  let p = pattern.startsWith("~/") ? posix.join(source.home, pattern.slice(2)) : pattern;
  if (!posix.isAbsolute(p) && !win32.isAbsolute(p)) p = posix.join(source.home, ".ssh", p);
  const dir = posix.dirname(p);
  const base = posix.basename(p);
  if (/[*?]/.test(dir)) throw new Error(`SSH config Include with wildcards in directories is not supported: ${pattern}`);
  if (!/[*?]/.test(base)) return [p];
  const re = globToRegExp(base);
  return (source.list(dir) ?? []).filter((name) => re.test(name)).sort().map((name) => posix.join(dir, name));
}

function globToRegExp(glob: string): RegExp {
  return new RegExp("^" + glob.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === "*" ? ".*" : c === "?" ? "." : "\\" + c)) + "$", "i");
}

export function hostMatches(patterns: string[], name: string): boolean {
  let positive = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    const re = globToRegExp(negated ? pattern.slice(1) : pattern);
    if (re.test(name)) {
      if (negated) return false;
      positive = true;
    }
  }
  return positive;
}

/** Collected first-wins values for one host name, plus all IdentityFile lines. */
interface Settings {
  values: Map<string, string>;
  identityFiles: string[];
  /** Which of proxyjump/proxycommand appeared first (OpenSSH honours the first). */
  firstProxy?: "proxyjump" | "proxycommand";
  ignored: Set<string>;
}

function collect(lines: Line[], name: string): Settings {
  const s: Settings = { values: new Map(), identityFiles: [], ignored: new Set() };
  let active = true; // lines before any Host apply to every host
  for (const line of lines) {
    if (line.key === "host") { active = hostMatches(tokenize(line.value), name); continue; }
    if (!active) continue;
    if (line.key === "identityfile") { s.identityFiles.push(tokenize(line.value)[0] ?? line.value); continue; }
    if (!USED.has(line.key)) { if (!QUIET.has(line.key)) s.ignored.add(line.key); continue; }
    if (s.values.has(line.key)) continue;
    s.values.set(line.key, line.value);
    if ((line.key === "proxyjump" || line.key === "proxycommand") && !s.firstProxy) s.firstProxy = line.key;
  }
  return s;
}

export interface Spec { user?: string; host: string; port?: number }

/** Parse `[user@]host[:port]`, also accepting `[v6]:port`. */
export function parseSpec(text: string): Spec {
  const at = text.lastIndexOf("@");
  const user = at >= 0 ? text.slice(0, at) : undefined;
  let rest = at >= 0 ? text.slice(at + 1) : text;
  let port: number | undefined;
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest);
  if (bracket) { rest = bracket[1]; if (bracket[2]) port = Number(bracket[2]); }
  else {
    const m = /^([^:]+):(\d+)$/.exec(rest);
    if (m) { rest = m[1]; port = Number(m[2]); }
  }
  if (!rest || /\s/.test(rest)) throw new Error(`Invalid SSH host: ${text}`);
  if (port !== undefined && !(port > 0 && port < 65536)) throw new Error(`Invalid SSH port in ${text}`);
  return { user: user || undefined, host: rest, port };
}

function expandPath(p: string, source: ConfigSource, hop: { host: string; user: string; port: number }): string {
  const expanded = expandTokens(p, { ...hop, home: source.home, localUser: source.localUser });
  return expanded.startsWith("~/") || expanded === "~" ? posix.join(source.home, expanded.slice(1)) : expanded;
}

export function expandTokens(text: string, t: { host: string; port: number; user: string; home?: string; localUser?: string; alias?: string }): string {
  return text.replace(/%(.)/g, (whole, c: string) => {
    switch (c) {
      case "%": return "%";
      case "h": return t.host;
      case "p": return String(t.port);
      case "r": return t.user;
      case "n": return t.alias ?? t.host;
      case "d": if (t.home) return t.home; break;
      case "u": if (t.localUser) return t.localUser; break;
    }
    throw new Error(`Unsupported SSH config token ${whole} in: ${text}`);
  });
}

interface Overrides { user?: string; port?: number; identityFile?: string; jump?: string }

function resolveHop(lines: Line[], source: ConfigSource, spec: Spec, overrides: Overrides = {}) {
  const s = collect(lines, spec.host);
  const host = s.values.get("hostname") ? expandTokens(s.values.get("hostname")!, { host: spec.host, port: 22, user: "" }) : spec.host;
  const port = overrides.port ?? spec.port ?? (s.values.has("port") ? Number(s.values.get("port")) : 22);
  if (!(port > 0 && port < 65536)) throw new Error(`Invalid SSH port for ${spec.host}`);
  const user = overrides.user ?? spec.user ?? s.values.get("user") ?? source.localUser;
  const base = { host, port, user };
  const explicit = overrides.identityFile ? [overrides.identityFile] : s.identityFiles;
  const timeout = s.values.get("connecttimeout");
  const hop: Hop = {
    label: spec.user ? `${spec.user}@${spec.host}` : spec.host,
    host, port, user,
    identityFiles: explicit.map((f) => expandPath(f, source, base)),
    explicitIdentity: explicit.length > 0,
    identitiesOnly: overrides.identityFile !== undefined || /^yes$/i.test(s.values.get("identitiesonly") ?? ""),
    ...(timeout && Number(timeout) > 0 ? { connectTimeoutMs: Number(timeout) * 1000 } : {}),
  };
  if (!hop.explicitIdentity) hop.identityFiles = ["id_ed25519", "id_ecdsa", "id_rsa"].map((f) => posix.join(source.home, ".ssh", f));
  return { hop, settings: s, alias: spec.host };
}

export interface TargetArgs { destination: string; user?: string; port?: number; identityFile?: string; jump?: string }

/**
 * Parse `/ssh` arguments in OpenSSH form: `[ssh] [-p port] [-i key] [-J jumps] [-l user] destination`.
 * ProxyCommand is deliberately not accepted here; it is only honoured from ~/.ssh/config.
 */
export function parseTargetArgs(text: string): TargetArgs {
  const words = tokenize(text);
  if (words[0] === "ssh") words.shift();
  const args: Partial<TargetArgs> = {};
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const take = () => { const v = words[++i]; if (v === undefined) throw new Error(`Missing value for ${w}`); return v; };
    if (w === "-p") args.port = Number(take());
    else if (w === "-i") args.identityFile = take();
    else if (w === "-J") args.jump = take();
    else if (w === "-l") args.user = take();
    else if (w === "-o") throw new Error("ssh -o options are not supported; put them in ~/.ssh/config");
    else if (w.startsWith("-")) throw new Error(`Unsupported ssh option ${w}`);
    else if (args.destination) throw new Error(`Unexpected argument ${w}; remote commands are not accepted here`);
    else args.destination = w;
  }
  if (!args.destination) throw new Error("Missing SSH destination");
  if (args.port !== undefined && !(args.port > 0 && args.port < 65536)) throw new Error("Invalid -p port");
  return args as TargetArgs;
}

export function resolveRoute(args: TargetArgs, source: ConfigSource): Route {
  const lines = parseLines(source, source.path ?? posix.join(source.home, ".ssh", "config"), 0, new Set());
  const ignored = new Set<string>();
  const spec = parseSpec(args.destination);
  const identityFile = args.identityFile?.startsWith("~/") ? posix.join(source.home, args.identityFile.slice(2)) : args.identityFile;
  const { hop: target, settings, alias } = resolveHop(lines, source, spec, { user: args.user, port: args.port, identityFile });
  settings.ignored.forEach((k) => ignored.add(k));

  const visiting = [`${target.user}@${target.host}:${target.port}`];
  // A -J on the command line overrides config, like OpenSSH.
  let jumpSpec = args.jump ?? (settings.firstProxy === "proxyjump" ? settings.values.get("proxyjump") : undefined);
  let proxyCommand = !args.jump && settings.firstProxy === "proxycommand" ? settings.values.get("proxycommand") : undefined;
  if (jumpSpec === "none") jumpSpec = undefined;
  if (proxyCommand === "none") proxyCommand = undefined;
  if (proxyCommand) proxyCommand = expandTokens(proxyCommand, { ...target, alias });

  let jumps: Hop[] = [];
  if (jumpSpec) {
    const result = resolveJumps(lines, source, jumpSpec, visiting, ignored);
    jumps = result.jumps;
    proxyCommand = result.proxyCommand;
  }
  return { target, jumps, ...(proxyCommand ? { proxyCommand } : {}), ignored: [...ignored].sort() };
}

// Each jump host is itself resolved through the config, so its own ProxyJump or
// ProxyCommand applies to it (OpenSSH semantics: `ssh -J a,b c` dials a, then b via a).
function resolveJumps(lines: Line[], source: ConfigSource, spec: string, visiting: string[], ignored: Set<string>): { jumps: Hop[]; proxyCommand?: string } {
  const chain: Hop[] = [];
  let proxyCommand: string | undefined;
  spec.split(",").map((s) => s.trim()).filter(Boolean).forEach((part, index) => {
    const { hop, settings, alias } = resolveHop(lines, source, parseSpec(part));
    settings.ignored.forEach((k) => ignored.add(k));
    const id = `${hop.user}@${hop.host}:${hop.port}`;
    if (visiting.includes(id)) throw new Error(`Cyclic SSH ProxyJump: ${[...visiting, id].join(" -> ")}`);
    // Only the first jump's own proxy settings matter; later hops are reached through earlier ones.
    if (index === 0) {
      const nested = settings.firstProxy === "proxyjump" ? settings.values.get("proxyjump") : undefined;
      const command = settings.firstProxy === "proxycommand" ? settings.values.get("proxycommand") : undefined;
      if (nested && nested !== "none") {
        const inner = resolveJumps(lines, source, nested, [...visiting, id], ignored);
        chain.push(...inner.jumps);
        proxyCommand = inner.proxyCommand;
      } else if (command && command !== "none") {
        proxyCommand = expandTokens(command, { ...hop, alias });
      }
    }
    visiting = [...visiting, id];
    chain.push(hop);
  });
  return { jumps: chain, ...(proxyCommand ? { proxyCommand } : {}) };
}

/** Short human label for a route, e.g. `moon` or `alice@host:2222 via jump`. */
export function describeRoute(args: TargetArgs, route: Route): string {
  const via = route.jumps.length ? ` via ${route.jumps.map((j) => j.label).join(",")}` : route.proxyCommand ? " via ProxyCommand" : "";
  return `${args.destination}${via}`;
}
