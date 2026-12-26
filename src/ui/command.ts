// /ssh command, footer status and session persistence.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Prompter } from "../transport/dial.ts";
import { formatMs } from "../transport/time.ts";
import type { Runtime, Saved } from "../runtime.ts";
import { showBanner } from "./badge.ts";
import { askSecret } from "./secret.ts";

export const ENTRY_TYPE = "pi-ssh";
const STATUS_KEY = "pi-ssh";
const SUBCOMMANDS = ["cd", "status", "reconnect", "off"] as const;

export function makePrompter(ctx: ExtensionContext): Prompter | undefined {
  if (!ctx.hasUI) return undefined;
  return {
    secret: (label) => askSecret(ctx, label),
    confirmHostKey: (host, v) => ctx.ui.confirm(
      `Trust SSH host ${host}?`,
      `The server offered a ${v.keyType} key that is not in known_hosts:\n\n  ${v.fingerprint}\n\nCompare it with the fingerprint from your administrator or \`ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub\` on the server.`,
    ),
  };
}

export function statusText(rt: Runtime, now = Date.now()): string | undefined {
  const s = rt.state;
  const name = s.label ?? rt.endpoint?.args.destination;
  if (s.state === "idle" || !name) return undefined;
  const where = rt.displayCwd() ? `${name}:${rt.displayCwd()}` : name;
  const age = s.downSince ? ` ${formatMs(Math.max(0, now - s.downSince))}` : "";
  switch (s.state) {
    case "connected": return `ssh ${where}`;
    case "connecting": return `ssh ${name} connecting…`;
    case "reconnecting": return `ssh ${where} reconnecting${age}`;
    case "offline": return `ssh ${where} offline${age}`;
    case "failed": return `ssh ${name} failed · /ssh reconnect`;
  }
}

/** Latest saved state on the current branch. */
export function readSaved(ctx: ExtensionContext): Saved | undefined {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i] as { type: string; customType?: string; data?: unknown };
    if (e.type === "custom" && e.customType === ENTRY_TYPE && e.data && typeof e.data === "object") return e.data as Saved;
  }
  return undefined;
}

function hostAliases(): string[] {
  try {
    const text = readFileSync(join(homedir(), ".ssh", "config"), "utf8");
    const out = new Set<string>();
    for (const m of text.matchAll(/^\s*Host\s+(.+)$/gim)) for (const h of m[1].split(/\s+/)) if (h && !/[*?!]/.test(h)) out.add(h);
    return [...out];
  } catch { return []; }
}

export function registerUi(pi: ExtensionAPI, rt: Runtime): void {
  let ctxRef: ExtensionContext | undefined;
  let ticker: NodeJS.Timeout | undefined;

  const render = () => {
    const ctx = ctxRef;
    if (!ctx?.hasUI) return;
    try { ctx.ui.setStatus(STATUS_KEY, statusText(rt)); showBanner(ctx, rt); } catch { ctxRef = undefined; }
    const down = ["reconnecting", "offline"].includes(rt.state.state);
    if (down && !ticker) { ticker = setInterval(render, 1000); ticker.unref(); }
    if (!down && ticker) { clearInterval(ticker); ticker = undefined; }
  };
  let lastNotified = rt.state.state;
  rt.session.onChange((s) => {
    render();
    const ctx = ctxRef;
    if (ctx?.hasUI && s.state !== lastNotified) {
      if (s.state === "connected" && (lastNotified === "reconnecting" || lastNotified === "offline")) ctx.ui.notify(`ssh: reconnected to ${s.label}`, "info");
      if (s.state === "failed" && lastNotified !== "connecting") ctx.ui.notify(`ssh: ${rt.session.describeDown()}`, "error");
    }
    lastNotified = s.state;
  });

  const persist = () => pi.appendEntry(ENTRY_TYPE, rt.saved());

  pi.on("session_start", async (_event, ctx) => {
    ctxRef = ctx;
    const saved = readSaved(ctx);
    if (!saved?.connected || !saved.target) { render(); return; }
    // Restore in the background so an unreachable host never delays startup.
    // If credentials or a host key decision are needed, say how to continue.
    void rt.connect(saved.target, saved.cwd).then(render, (error: Error) => {
      render();
      if (ctxRef === ctx && ctx.hasUI) ctx.ui.notify(`ssh: could not restore ${saved.target}: ${error.message}. Run /ssh ${saved.target}`, "warning");
    });
    render();
  });

  pi.on("session_shutdown", async () => {
    if (ticker) clearInterval(ticker);
    ticker = undefined;
    rt.disconnect();
    ctxRef = undefined;
  });

  /** Shared by /ssh and the ssh tool, so both behave identically. Each returns a message or throws. */
  const actions = {
    status(): string {
      const s = rt.state;
      if (s.state === "idle") return s.error ? `not connected (last error: ${s.error})` : "not connected; tools run locally";
      const lines = [
        `target   ${rt.endpoint?.label ?? s.label}`,
        `state    ${s.state}${s.state === "connected" ? "" : ` — ${rt.session.describeDown()}`}`,
        `cwd      ${rt.cwd ?? "(unknown)"}`,
      ];
      if (rt.endpoint?.route.ignored.length) lines.push(`ignored  ${rt.endpoint.route.ignored.join(", ")} (from ~/.ssh/config)`);
      return lines.join("\n");
    },
    off(): string {
      if (rt.state.state === "idle") return "not connected";
      const name = rt.state.label;
      rt.disconnect();
      persist();
      render();
      return `disconnected from ${name}; tools run locally again`;
    },
    async reconnect(ctx: ExtensionContext): Promise<string> {
      if (!rt.endpoint) throw new Error("nothing to reconnect; connect to a host first");
      await rt.session.reconnect(makePrompter(ctx));
      if (rt.cwd) rt.cwd = await rt.realpath(rt.cwd).catch(() => rt.cwd);
      render();
      return `connected to ${rt.endpoint.label}; remote directory ${rt.cwd}`;
    },
    async cd(dir: string): Promise<string> {
      if (!rt.endpoint) throw new Error("not connected; connect to a host first");
      if (rt.state.state !== "connected") throw new Error(rt.session.describeDown());
      rt.cwd = await rt.realpath(dir);
      persist();
      render();
      return `remote directory is now ${rt.cwd}`;
    },
    /** `cwd` (optional) is applied after connecting; relative paths are under the remote home. */
    async connect(target: string, ctx: ExtensionContext, cwd?: string): Promise<string> {
      const previousCwd = cwd ?? (rt.endpoint && rt.endpoint.target === target ? rt.cwd : undefined);
      try {
        await rt.connect(target, previousCwd, makePrompter(ctx));
      } finally {
        persist();
        render();
      }
      const ignored = rt.endpoint?.route.ignored.length ? ` (ignored config: ${rt.endpoint.route.ignored.join(", ")})` : "";
      return `connected to ${rt.endpoint?.label}; remote directory ${rt.cwd}${ignored}`;
    },
  };

  pi.registerCommand("ssh", {
    description: "Run tools on a remote host: /ssh <host> | cd <dir> | status | reconnect | off",
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
      if (/\s/.test(prefix)) return null;
      const items = [...SUBCOMMANDS, ...hostAliases()].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v }));
      return items.length ? items : null;
    },
    handler: async (raw, ctx) => {
      ctxRef = ctx;
      const args = raw.trim();
      const [head, ...rest] = args.split(/\s+/);
      const tail = rest.join(" ");
      const say = (msg: string, level: "info" | "warning" | "error" = "info") => ctx.ui.notify(`ssh: ${msg}`, level);
      try {
        if (!args || head === "status") return say(actions.status());
        if (head === "off") return say(actions.off());
        if (head === "reconnect") return say(await actions.reconnect(ctx));
        if (head === "cd") return tail ? say(await actions.cd(tail)) : say("usage: /ssh cd <remote directory>", "warning");
        say(`connecting to ${args}…`);
        say(await actions.connect(args, ctx));
      } catch (error) {
        render();
        say((error as Error).message, "error");
      }
    },
  });

  // Read once at load; the model sees which hosts it can name.
  const aliases = hostAliases();
  const schema = Type.Object({
    action: Type.Union([Type.Literal("connect"), Type.Literal("cd"), Type.Literal("status"), Type.Literal("disconnect")], { description: "connect: start running tools on a host (optionally in `cwd`) | cd: change the remote working directory | status | disconnect: run tools locally again" }),
    target: Type.Optional(Type.String({ description: `connect: an alias from ~/.ssh/config or user@host[:port]; -p/-i/-l/-J flags are accepted.${aliases.length ? ` Configured hosts: ${aliases.join(", ")}.` : ""}` })),
    cwd: Type.Optional(Type.String({ description: "connect: remote directory to start in; cd: directory to change to. Relative paths resolve against the remote home (connect) or the current remote directory (cd); ~ is the remote home" })),
  });
  pi.registerTool({
    name: "ssh",
    label: "ssh",
    description: "Connect Pi's tools (bash, read, write, edit, grep, find, ls and ! commands) to a remote host over SSH, change the remote working directory, check the connection, or disconnect to work locally again. The agent itself keeps running on this machine.",
    promptSnippet: "Connect the file and shell tools to a remote SSH host, change the remote directory, or disconnect",
    promptGuidelines: [
      "Use ssh with action \"connect\" before working on a remote machine; after it succeeds, bash and the file tools run on that host until you call ssh with action \"disconnect\".",
      "Use ssh with action \"cd\" to change the remote working directory instead of prefixing every bash command with cd.",
    ],
    parameters: schema,
    // It changes where every other tool runs, so never run it alongside them.
    executionMode: "sequential",
    async execute(_id, params: Static<typeof schema>, _signal, _onUpdate, ctx) {
      ctxRef = ctx;
      const ok = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });
      try {
        switch (params.action) {
          case "status": return ok(actions.status());
          case "disconnect": return ok(actions.off());
          case "cd":
            if (!params.cwd) throw new Error("cd needs `cwd`");
            return ok(await actions.cd(params.cwd));
          case "connect": {
            if (!params.target) throw new Error("connect needs `target`");
            const msg = await actions.connect(params.target, ctx, params.cwd);
            return ok(`${msg}. From now on bash, read, write, edit, grep, find and ls run on this host.`);
          }
        }
      } catch (error) {
        render();
        throw new Error(`ssh ${params.action}: ${(error as Error).message}`);
      }
    },
  });
}
