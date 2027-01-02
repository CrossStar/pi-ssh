// The remote `bash` tool, `!` commands and the `ssh_job` tool.
import type { ExtensionAPI, ExtensionToolContext, BashOperations } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { formatBytes, parseMemory } from "../jobs/scripts.ts";
import { describeStatus, JobError, type JobOutcome, type Jobs } from "../jobs/jobs.ts";
import type { Runtime } from "../runtime.ts";
import { formatMs } from "../transport/time.ts";

export interface BashSettings {
  /** Default per-command memory limit, e.g. "2G". */
  memory: string;
}

/** Map a job outcome onto the bash tool's contract (errors carry the message the model sees). */
function outcomeToExit(o: JobOutcome, timeout?: number): { exitCode: number | null } {
  switch (o.kind) {
    case "exited": return { exitCode: o.exitCode };
    case "aborted": throw new Error("aborted");
    case "timeout": throw new Error(`timeout:${timeout}`);
    case "detached": throw new JobError(`Lost the connection while the command was running; it is still running on the remote host as job ${o.id}. ${o.reason} Use ssh_job with action "wait" and id "${o.id}" to collect the rest of its output and its exit code once the connection is back.`);
    case "lost": throw new JobError(`Remote job ${o.id}: ${o.reason}. The output above is what was received.`);
  }
}

/** BashOperations backed by a detached remote job. */
export function remoteBashOperations(rt: Runtime, jobs: Jobs, memoryBytes: () => number): BashOperations {
  return {
    async exec(command, _cwd, options) {
      // pi-ssh owns the cwd: the local session cwd means nothing on the remote host.
      const cwd = rt.cwd;
      if (!cwd) throw new Error(rt.session.describeDown());
      const limit = memoryBytes();
      const outcome = await jobs.run({
        command,
        cwd,
        memoryBytes: limit,
        onData: options.onData,
        signal: options.signal,
        timeoutSeconds: options.timeout,
      });
      // SIGKILL under a memory cap is almost always the cap; say so instead of a bare 137.
      if (outcome.kind === "exited" && outcome.exitCode === 137) {
        options.onData(Buffer.from(`\n[pi-ssh] The command was killed (SIGKILL). It most likely exceeded its ${formatBytes(limit)} memory limit; pass \`memory\` (e.g. "8G") to raise it if the work genuinely needs more.\n`));
      }
      return outcomeToExit(outcome, options.timeout);
    },
  };
}

const bashExtra = Type.Object({
  command: Type.String({ description: "Bash command to execute" }),
  timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
  memory: Type.Optional(Type.String({ description: "Memory limit for this command on the remote host, e.g. \"8G\". Default 2G. Raise it only when the command genuinely needs more; the remote host has little memory to spare." })),
});

export function registerBash(pi: ExtensionAPI, rt: Runtime, jobs: Jobs, settings: BashSettings): void {
  const defaultBytes = parseMemory(settings.memory);
  // A fresh built-in definition per call keeps the local behaviour exact when not connected.
  const local = (cwd: string) => createBashToolDefinition(cwd);
  const base = local(process.cwd());

  pi.registerTool({
    ...base,
    parameters: bashExtra,
    description: `${base.description} When an SSH host is connected (see the remote_host section of the system prompt), the command runs there in the remote working directory, survives brief disconnects, and is limited to ${settings.memory} of memory unless \`memory\` says otherwise.`,
    async execute(toolCallId, params: Static<typeof bashExtra>, signal, onUpdate, ctx) {
      const { memory, ...rest } = params;
      if (!rt.endpoint) return local(ctx.cwd).execute(toolCallId, rest, signal, onUpdate, ctx);
      const bytes = memory ? parseMemory(memory) : defaultBytes;
      const def = createBashToolDefinition(rt.cwd ?? "/", {
        operations: remoteBashOperations(rt, jobs, () => bytes),
        // PI_* variables describe the local session; they would mislead on the remote host.
        exposeSessionEnvironment: false,
      });
      // The built-in reads ctx.cwd first; hand it the remote one.
      return def.execute(toolCallId, rest, signal, onUpdate, withCwd(ctx, rt.cwd ?? ctx.cwd));
    },
  });

  pi.on("user_bash", () => {
    if (!rt.endpoint) return undefined;
    return { operations: remoteBashOperations(rt, jobs, () => defaultBytes) };
  });
}

const jobSchema = Type.Object({
  action: Type.Union([Type.Literal("status"), Type.Literal("wait"), Type.Literal("output"), Type.Literal("kill"), Type.Literal("list")], { description: "status | wait (until it ends, or timeout) | output (read a byte range) | kill | list (recent jobs)" }),
  id: Type.Optional(Type.String({ description: "Job id from a bash result (required except for list)" })),
  offset: Type.Optional(Type.Number({ description: "output: byte offset to start from (default: last 50KB)" })),
  timeout: Type.Optional(Type.Number({ description: "wait: seconds to wait before returning (default 600)" })),
});

const OUTPUT_LIMIT = 50 * 1024;

export function registerJobTool(pi: ExtensionAPI, rt: Runtime, jobs: Jobs): void {
  pi.registerTool({
    name: "ssh_job",
    label: "ssh job",
    description: "Follow up on a bash command that is still running on the SSH host after the connection dropped: check status, wait for it, read its output, kill it, or list recent ones. Only for commands started by bash over SSH; use your environment's job manager for long training or evaluation jobs.",
    promptSnippet: "Check, wait for, read or kill a remote bash command that outlived a dropped SSH connection",
    parameters: jobSchema,
    async execute(_id, params: Static<typeof jobSchema>, signal, onUpdate) {
      const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], details: undefined, ...(isError ? { isError: true } : {}) });
      if (!rt.endpoint) return text("Not connected to an SSH host.", true);
      try {
        // The user or model is asking now: try at once instead of waiting out the backoff.
        await rt.session.ready(rt.settings.quickMs, signal, { patient: true });
        if (params.action === "list") {
          const list = await jobs.list(20);
          if (!list.length) return text("No remote jobs.");
          return text(list.map((j) => `${j.id}  ${describeStatus(j)}\n    ${j.command}`).join("\n"));
        }
        if (!params.id) return text(`ssh_job ${params.action} needs an id`, true);
        const id = params.id;
        if (params.action === "status") return text(`${id}: ${describeStatus(await jobs.status(id))}`);
        if (params.action === "kill") {
          await jobs.killSoon(id);
          return text(`Sent SIGTERM to job ${id} (SIGKILL follows after 5s).`);
        }
        if (params.action === "output") {
          const st = await jobs.status(id);
          const offset = params.offset ?? Math.max(0, st.size - OUTPUT_LIMIT);
          const data = await jobs.read(id, offset, OUTPUT_LIMIT);
          const end = offset + data.length;
          const more = end < st.size ? ` More output follows; call again with offset ${end}.` : "";
          return text(`${data.toString("utf8")}\n\n[bytes ${offset}-${end} of ${st.size}; ${describeStatus(st)}.${more}]`);
        }
        // wait: stream new output from the current end, then report.
        const st = await jobs.status(id);
        if (st.state === "gone") return text(`${id}: ${describeStatus(st)}`, true);
        const tail = await jobs.read(id, Math.max(0, st.size - OUTPUT_LIMIT), OUTPUT_LIMIT);
        let collected = tail.toString("utf8");
        const started = Date.now();
        const outcome = st.state === "running"
          ? await jobs.follow(id, st.size, {
              signal,
              timeoutSeconds: params.timeout ?? 600,
              killOnTimeout: false,
              onData: (d) => { collected += d.toString("utf8"); onUpdate?.({ content: [{ type: "text", text: collected.slice(-OUTPUT_LIMIT) }], details: undefined }); },
            }, true)
          : undefined;
        const body = collected.slice(-OUTPUT_LIMIT) || "(no output)";
        if (outcome?.kind === "timeout") return text(`${body}\n\n[${id} still running after waiting ${formatMs(Date.now() - started)}; call wait again or kill it]`);
        if (outcome?.kind === "detached") return text(`${body}\n\n[connection lost again: ${outcome.reason} Job ${id} keeps running.]`, true);
        const final = await jobs.status(id);
        return text(`${body}\n\n[${id}: ${describeStatus(final)}]`, final.state === "exited" ? final.exitCode !== 0 : true);
      } catch (error) {
        return text(`ssh_job: ${(error as Error).message}`, true);
      }
    },
  });
}

export function remoteSection(rt: Runtime, memory: string): string | undefined {
  if (!rt.endpoint) return undefined;
  const s = rt.state;
  const status = s.state === "connected" ? "connected" : rt.session.describeDown();
  return [
    `Tools run on the SSH host \`${rt.endpoint.args.destination}\` (${rt.endpoint.route.target.user}@${rt.endpoint.route.target.host}), not on this machine. Status: ${status}`,
    `Remote working directory: ${rt.cwd ?? "(unknown)"}. Relative paths and bash commands resolve there; the local working directory shown elsewhere is only where Pi itself runs.`,
    `Each bash command runs detached with a ${memory} memory limit (pass \`memory\` to change it for one command). If the connection drops mid-command it keeps running and bash returns a job id; use ssh_job to follow it.`,
    "bash is for commands that finish within minutes. Start training, evaluation or anything long through your environment's job manager instead.",
    "Skill files listed in the system prompt are on this machine; read still reads them here.",
    "Use the ssh tool to change the remote directory (action \"cd\"), switch hosts (\"connect\") or work locally again (\"disconnect\").",
  ].join("\n");
}

/**
 * The same tool context with a different cwd. A prototype-linked view, not a
 * spread copy, so getters and methods on the host's context keep working.
 */
export function withCwd<T extends { cwd: string }>(ctx: T, cwd: string): T {
  return Object.create(ctx, { cwd: { value: cwd, enumerable: true } }) as T;
}
