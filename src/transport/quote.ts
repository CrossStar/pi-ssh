// Shell quoting for commands sent to the remote POSIX shell.

/** Quote one argument for /bin/sh. */
export function sh(arg: string): string {
  if (arg === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return "'" + arg.replace(/'/g, `'"'"'`) + "'";
}

/** Quote a path, keeping a leading `~/` expandable by the remote shell. */
export function shPath(path: string): string {
  if (path === "~") return '"$HOME"';
  if (path.startsWith("~/")) return '"$HOME"/' + sh(path.slice(2));
  return sh(path);
}
