// pi-ssh: run Pi's tools on a remote host over SSH while the agent stays local.
// Milestone 1: connection layer, /ssh command and footer status. Tools come next.
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Runtime } from "./src/runtime.ts";
import { registerUi } from "./src/ui/command.ts";
import type { CredentialCache } from "./src/transport/dial.ts";

// Passwords and passphrases live only in process memory, but should survive /reload.
const CREDENTIALS = Symbol.for("pi-ssh.credentials");

export default function piSsh(pi: ExtensionAPI) {
  const rt = new Runtime(getAgentDir());
  const g = globalThis as unknown as Record<symbol, CredentialCache | undefined>;
  if (g[CREDENTIALS]) Object.assign(rt.credentials, g[CREDENTIALS]);
  else g[CREDENTIALS] = rt.credentials;
  registerUi(pi, rt);
}
