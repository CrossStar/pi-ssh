// pi-ssh: run Pi's tools on a remote host over SSH while the agent stays local.
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Jobs } from "./src/jobs/jobs.ts";
import { Runtime } from "./src/runtime.ts";
import { registerBash, registerJobTool, remoteSection } from "./src/tools/bash.ts";
import { registerFsTools } from "./src/tools/fs.ts";
import { registerUi } from "./src/ui/command.ts";
import type { CredentialCache } from "./src/transport/dial.ts";

// Passwords and passphrases live only in process memory, but should survive /reload.
const CREDENTIALS = Symbol.for("pi-ssh.credentials");

/** Defaults; DESIGN §5. */
export const config = {
  memory: "2G",
  /** A running command waits this long for a dropped link before returning its job id. */
  detachAfterMs: 120_000,
};

export default function piSsh(pi: ExtensionAPI) {
  const rt = new Runtime(getAgentDir(), { settings: { offlineAfterMs: config.detachAfterMs } });
  const g = globalThis as unknown as Record<symbol, CredentialCache | undefined>;
  if (g[CREDENTIALS]) Object.assign(rt.credentials, g[CREDENTIALS]);
  else g[CREDENTIALS] = rt.credentials;

  const jobs = new Jobs(rt.session, { quickMs: rt.settings.quickMs, detachAfterMs: config.detachAfterMs });
  registerUi(pi, rt);
  registerBash(pi, rt, jobs, { memory: config.memory });
  registerJobTool(pi, rt, jobs);
  registerFsTools(pi, rt, jobs);

  pi.on("before_agent_start", (event) => {
    const sections = event.systemPromptOptions.sections ?? (event.systemPromptOptions.sections = {});
    const text = remoteSection(rt, config.memory);
    if (text) sections.remote_host = text;
    else delete sections.remote_host;
  });
}
