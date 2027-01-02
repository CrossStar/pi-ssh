// Make "this ran on the remote host" hard to miss: a banner above the editor
// while connected, and a host badge on every tool row that ran remotely.
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Runtime } from "../runtime.ts";
import { formatMs } from "../transport/time.ts";

/** Tools pi-ssh overrides; only their rows get a badge. */
export const REMOTE_TOOLS = new Set(["bash", "read", "write", "edit", "ls", "grep", "find"]);

/** Where a call ran, stored in the result so resumed sessions show it too. */
export interface RemoteMark { sshHost?: string; /** the tool chose to run here although connected (skill files) */ ranLocally?: boolean }

const host = (rt: Runtime) => rt.endpoint?.args.destination;

/**
 * Wrap a tool so results of remote runs carry `details.sshHost`. Errors become
 * `isError` results instead of throws, so failed remote calls keep the mark.
 */
export function markRemote<T extends ToolDefinition<any, any>>(rt: Runtime, def: T): T {
  if (!REMOTE_TOOLS.has(def.name)) return def;
  return {
    ...def,
    async execute(id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown) {
      const h = host(rt);
      const run = (def.execute as Function).bind(def);
      if (!h) return run(id, params, signal, onUpdate, ctx);
      try {
        const r = await run(id, params, signal, onUpdate, ctx);
        if ((r?.details as RemoteMark | undefined)?.ranLocally) return r;
        return { ...r, details: { ...(r?.details ?? {}), sshHost: h } };
      } catch (error) {
        return { content: [{ type: "text", text: (error as Error).message }], isError: true, details: { sshHost: h } };
      }
    },
  } as T;
}

/** The host a row ran on: from its result once there is one, else the live connection. */
export function rowHost(rt: Runtime, result: { details?: unknown } | undefined): string | undefined {
  if (result) return (result.details as RemoteMark | undefined)?.sshHost;
  return host(rt);
}

/** `badge` + first line; other lines indented to match. Lines stay within `width`. */
export function prefixLines(lines: readonly string[], badge: string, width: number): string[] {
  const w = visibleWidth(badge);
  if (width <= w + 4) return [...lines];
  const pad = " ".repeat(w);
  return lines.map((l, i) => truncateToWidth((i === 0 ? badge : pad) + l, width));
}

export function registerBadges(pi: ExtensionAPI, rt: Runtime): void {
  pi.registerToolRenderer((name, next) => {
    const inner = next();
    if (!REMOTE_TOOLS.has(name) || !inner?.renderCall) return inner;
    const renderCall = inner.renderCall;
    return {
      ...inner,
      renderCall(args, theme, context) {
        const component = renderCall.call(inner, args, theme, context);
        const state = context.state as { sshResult?: { details?: unknown } };
        return {
          invalidate: () => component.invalidate(),
          render(width: number) {
            const h = rowHost(rt, state.sshResult);
            if (!h) return component.render(width);
            const badge = theme.fg("warning", `⇄ ${h}`) + theme.fg("dim", " │ ");
            return prefixLines(component.render(width - visibleWidth(badge)), badge, width);
          },
        };
      },
      renderResult: inner.renderResult && ((result, options, theme, context) => {
        (context.state as { sshResult?: unknown }).sshResult = result;
        return inner.renderResult!.call(inner, result, options, theme, context);
      }),
    };
  });
}

/** State text, or undefined when tools run locally. The only place pi-ssh shows its state (see statusLabel). */
export function bannerText(rt: Runtime, now = Date.now()): { text: string; level: "warning" | "error" | "muted" } | undefined {
  const s = rt.state;
  const h = s.label ?? host(rt);
  if (s.state === "idle" || !h) return undefined;
  const where = rt.displayCwd();
  const at = where ? ` · ${where}` : "";
  const age = s.downSince ? ` ${formatMs(Math.max(0, now - s.downSince))}` : "";
  switch (s.state) {
    case "connected": return { text: `remote · ${h}${at}`, level: "warning" };
    case "connecting": return { text: `remote · ${h} · connecting…`, level: "muted" };
    case "reconnecting": return { text: `remote · ${h} · reconnecting${age}${at}`, level: "error" };
    case "offline": return { text: `remote · ${h} · offline${age}${at}`, level: "error" };
    case "failed": return { text: `remote · ${h} · failed · /ssh reconnect`, level: "error" };
  }
}

/**
 * pi-ssh's footer status: `⇄ host · dir`, coloured by connection state.
 *
 * A footer status, not a widget: Pi sorts statuses by key on one fixed line, so
 * it never moves when other extensions' widgets above the editor grow, shrink or
 * re-register. Pi sanitises status text to a single line; we only colour it.
 */
export function statusLabel(rt: Runtime, theme: { fg(color: string, text: string): string }, now = Date.now()): string | undefined {
  const b = bannerText(rt, now);
  return b && theme.fg(b.level, `⇄ ${b.text.replace(/^remote · /, "")}`);
}
