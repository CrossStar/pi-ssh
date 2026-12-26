// Masked input for passwords and key passphrases. Falls back to ctx.ui.input
// outside the TUI (RPC clients render their own dialogs).
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Key, matchesKey, truncateToWidth, type Component, type Focusable } from "@earendil-works/pi-tui";

class SecretInput implements Component, Focusable {
  focused = false;
  private value = "";
  private label: string;
  private done: (value: string | undefined) => void;
  private redraw: () => void;
  constructor(label: string, done: (value: string | undefined) => void, redraw: () => void) {
    this.label = label; this.done = done; this.redraw = redraw;
  }
  handleInput(data: string): void {
    if (matchesKey(data, Key.enter)) return this.done(this.value);
    if (matchesKey(data, Key.escape)) return this.done(undefined);
    if (matchesKey(data, Key.backspace)) this.value = [...this.value].slice(0, -1).join("");
    else if (matchesKey(data, Key.ctrl("u"))) this.value = "";
    else {
      const clean = data.replace(/\x1b\[20[01]~/g, "");
      if ([...clean].every((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127)) this.value += clean;
    }
    this.redraw();
  }
  render(width: number): string[] {
    const dots = "•".repeat([...this.value].length);
    return [
      truncateToWidth(`${this.label}: ${dots}${this.focused ? CURSOR_MARKER : ""}\x1b[7m \x1b[27m`, width, ""),
      truncateToWidth("\x1b[2mEnter to submit · Esc to cancel\x1b[22m", width, ""),
    ];
  }
  invalidate(): void {}
}

export async function askSecret(ctx: ExtensionContext, label: string): Promise<string | undefined> {
  if (!ctx.hasUI) return undefined;
  if (ctx.mode !== "tui") return ctx.ui.input(`${label}:`, "", { blockedKind: "question" });
  return ctx.ui.custom<string | undefined>((tui, _theme, _keys, done) => new SecretInput(label, done, () => tui.requestRender()));
}
