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

/** `⇄ label` centered in `width` with plain spaces; never wider than `width`. */
export function centerLine(label: string, width: number): { pad: string; text: string } {
  const text = truncateToWidth(`⇄ ${label}`, Math.max(0, width));
  return { pad: " ".repeat(Math.floor(Math.max(0, width - visibleWidth(text)) / 2)), text };
}

/** Show or clear the banner. Called whenever pi-ssh's state may have changed. */
/**
 * The banner widget, registered once per session.
 *
 * Pi keeps widgets in insertion order and every setWidget() call re-inserts its
 * key at the end, so calling it on each state change would make the banner swap
 * places with other extensions' widgets. Instead the component is mounted once,
 * reads the live state when it renders, and later changes only request a render.
 * It is unmounted only when tools go back to running locally.
 *
 * It sits below the editor: widgets above the editor (job progress and the like)
 * grow and shrink often, and anything between them and the editor moves with them.
 * Below the editor the line stays anchored to the bottom of the screen.
 */
export function createBanner(rt: Runtime) {
  let mounted: { ctx: ExtensionContext; tui?: { requestRender(): void } } | undefined;
  return {
    update(ctx: ExtensionContext): void {
      const visible = !!bannerText(rt);
      if (mounted && mounted.ctx !== ctx) mounted = undefined; // new session: its widgets were cleared
      if (!visible) {
        if (mounted) { mounted = undefined; ctx.ui.setWidget(WIDGET_KEY, undefined); }
        return;
      }
      if (mounted) { mounted.tui?.requestRender(); return; }
      const m: { ctx: ExtensionContext; tui?: { requestRender(): void } } = { ctx };
      mounted = m;
      ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
        m.tui = tui;
        return {
          invalidate() {},
          render(width: number) {
            const b = bannerText(rt);
            if (!b) return [];
            const { pad, text } = centerLine(b.text, width);
            return [pad + theme.fg(b.level, text)];
          },
        };
      }, { placement: "belowEditor" });
    },
    reset(): void { mounted = undefined; },
  };
}
