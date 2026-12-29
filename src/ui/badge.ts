// Make "this ran on the remote host" hard to miss: a banner above the editor
// while connected, and a host badge on every tool row that ran remotely.
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Runtime } from "../runtime.ts";
import { formatMs } from "../transport/time.ts";

const WIDGET_KEY = "pi-ssh";
/** Tools pi-ssh overrides; only their rows get a badge. */
export const REMOTE_TOOLS = new Set(["bash", "read", "write", "edit", "ls", "grep", "find"]);

/** Where a call ran, stored in the result so resumed sessions show it too. */
export interface RemoteMark { sshHost?: string }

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

/** Banner text, or undefined when tools run locally. The only place pi-ssh shows its state. */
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

/** One centered line: `───── ⇄ text ─────`, the label never wider than `width`. */
export function centerLine(label: string, width: number): { left: string; text: string; right: string } {
  const text = truncateToWidth(` ⇄ ${label} `, Math.max(0, width - 4));
  const rest = Math.max(0, width - visibleWidth(text));
  const l = Math.floor(rest / 2);
  return { left: "─".repeat(l), text, right: "─".repeat(rest - l) };
}

/** Show or clear the banner. Called whenever pi-ssh's state may have changed. */
export function showBanner(ctx: ExtensionContext, rt: Runtime): void {
  if (!bannerText(rt)) return ctx.ui.setWidget(WIDGET_KEY, undefined);
  ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => ({
    invalidate() {},
    render(width: number) {
      const b = bannerText(rt);
      if (!b) return [];
      const { left, text, right } = centerLine(b.text, width);
      return [theme.fg("dim", left) + theme.fg(b.level, text) + theme.fg("dim", right)];
    },
  }));
}
