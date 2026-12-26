// /ssh command, footer status and session persistence.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Prompter } from "../transport/dial.ts";
import { formatMs } from "../transport/time.ts";
import type { Runtime, Saved } from "../runtime.ts";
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
    try { ctx.ui.setStatus(STATUS_KEY, statusText(rt)); } catch { ctxRef = undefined; }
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
      const say = (msg: string, level: "info" | "warning" | "error" = "info") => ctx.ui.notify(msg, level);
      try {
        if (!args || head === "status") {
          const s = rt.state;
          if (s.state === "idle") return say(s.error ? `ssh: not connected (last error: ${s.error})` : "ssh: not connected. Usage: /ssh <host>");
          const lines = [
            `target   ${rt.endpoint?.label ?? s.label}`,
            `state    ${s.state}${s.state === "connected" ? "" : ` — ${rt.session.describeDown()}`}`,
            `cwd      ${rt.cwd ?? "(unknown)"}`,
          ];
          if (rt.endpoint?.route.ignored.length) lines.push(`ignored  ${rt.endpoint.route.ignored.join(", ")} (from ~/.ssh/config)`);
          return say(lines.join("\n"));
        }
        if (head === "off") {
          if (rt.state.state === "idle") return say("ssh: not connected");
          const name = rt.state.label;
          rt.disconnect();
          persist();
          render();
          return say(`ssh: disconnected from ${name}; tools run locally again`);
        }
        if (head === "reconnect") {
          if (!rt.endpoint) return say("ssh: nothing to reconnect; use /ssh <host>", "warning");
          await rt.session.reconnect(makePrompter(ctx));
          if (rt.cwd) rt.cwd = await rt.realpath(rt.cwd).catch(() => rt.cwd);
          render();
          return say(`ssh: connected to ${rt.endpoint.label}`);
        }
        if (head === "cd") {
          if (!tail) return say("Usage: /ssh cd <remote directory>", "warning");
          if (rt.state.state !== "connected") return say(`ssh: ${rt.session.describeDown()}`, "warning");
          rt.cwd = await rt.realpath(tail);
          persist();
          render();
          return say(`ssh: remote directory is now ${rt.cwd}`);
        }
        const prompter = makePrompter(ctx);
        const previousCwd = rt.endpoint && rt.endpoint.target === args ? rt.cwd : undefined;
        say(`ssh: connecting to ${args}…`);
        try {
          await rt.connect(args, previousCwd, prompter);
        } finally {
          render();
        }
        persist();
        const ignored = rt.endpoint?.route.ignored.length ? ` (ignored config: ${rt.endpoint.route.ignored.join(", ")})` : "";
        say(`ssh: connected to ${rt.endpoint?.label}; remote directory ${rt.cwd}${ignored}`);
      } catch (error) {
        render();
        say(`ssh: ${(error as Error).message}`, "error");
      }
    },
  });
}
