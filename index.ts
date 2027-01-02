// pi-ssh: run Pi's tools on a remote host over SSH while the agent stays local.
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerRemoteEvents } from "./src/events.ts";
import { Jobs } from "./src/jobs/jobs.ts";
import { Runtime } from "./src/runtime.ts";
import { registerBash, registerJobTool, remoteSection } from "./src/tools/bash.ts";
import { registerFsTools } from "./src/tools/fs.ts";
import { registerUi } from "./src/ui/command.ts";
import { markRemote, registerBadges } from "./src/ui/badge.ts";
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
  // Neutral event protocol for other extensions (DESIGN §8.3). Bound to the session's
  // lifecycle: registered before the saved connection is restored, so that reconnect is broadcast.
  let offEvents: (() => void) | undefined;
  pi.on("session_start", () => { offEvents ??= registerRemoteEvents(pi.events, rt); });
  pi.on("session_shutdown", () => { offEvents?.(); offEvents = undefined; });
  registerUi(pi, rt);
  registerBadges(pi, rt);
  // Every overridden tool records where it ran (details.sshHost) for the row badge.
  const tools = Object.create(pi, { registerTool: { value: (def: Parameters<ExtensionAPI["registerTool"]>[0]) => pi.registerTool(markRemote(rt, def)) } }) as ExtensionAPI;
  registerBash(tools, rt, jobs, { memory: config.memory });
  registerJobTool(pi, rt, jobs);
  // Loaded skills' directories (local): reading their files stays local while connected.
  let skillDirs: string[] = [];
  registerFsTools(tools, rt, jobs, process.platform, () => skillDirs);

  pi.on("before_agent_start", (event) => {
    skillDirs = (event.systemPromptOptions.skills ?? []).map((s) => s.baseDir);
    const sections = event.systemPromptOptions.sections ?? (event.systemPromptOptions.sections = {});
    const text = remoteSection(rt, config.memory);
    if (text) sections.remote_host = text;
    else delete sections.remote_host;
  });
}
