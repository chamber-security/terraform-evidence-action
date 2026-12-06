import { type ChildProcess, spawn } from "node:child_process";
import { devNull } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";

import { LIMITS } from "./constants";
import { SafeError } from "./errors";
import { absoluteSearchPath, type ResolvedTool, TOOL_NAMES } from "./tool";
import type { TerraformTool } from "./types";

// A step records its outputs, environment, path, state and job summary by
// appending to the files these variables name. A Terraform or OpenTofu wrapper,
// such as the ones hashicorp/setup-terraform and opentofu/setup-opentofu install
// by default, saves what the tool prints as step outputs through them, and for
// state that is every secret in plaintext.
// Commands the Action starts get the null device instead, so a wrapper that uses
// these variables writes nowhere. Setting them, rather than removing them, keeps
// such a wrapper from falling back to workflow commands on the stdout the Action
// streams. On Windows, @actions/core may not accept the null device as a file;
// a wrapper built on it then fails, and so does the capture, without leaking.
const GITHUB_FILE_COMMANDS = [
  "GITHUB_ENV",
  "GITHUB_OUTPUT",
  "GITHUB_PATH",
  "GITHUB_STATE",
  "GITHUB_STEP_SUMMARY",
] as const;

// The runner gives JavaScript actions, but not run steps, these credentials for
// the cache, artifact and results services. Terraform, OpenTofu and the
// providers they start don't need them.
const ACTIONS_RUNTIME_VARIABLES = [
  "ACTIONS_CACHE_URL",
  "ACTIONS_RESULTS_URL",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_RUNTIME_URL",
] as const;

// TF_LOG, TF_LOG_PATH, TF_LOG_CORE, TF_LOG_PROVIDER and the plugin SDK's
// TF_LOG_SDK_* (whose TF_LOG_SDK_PROTO_DATA_DIR writes every provider message
// to disk) would have show trace provider calls and state, secrets included,
// to the job log or a file. The capture never writes those traces.
const TERRAFORM_LOG_PREFIX = "TF_LOG";

// Names on Windows are case-insensitive, so a variable set as Github_Output
// is the same variable as GITHUB_OUTPUT.
function keyMatcher(platform: NodeJS.Platform): (name: string) => string {
  return platform === "win32" ? (name) => name.toUpperCase() : (name) => name;
}

// An empty PATH means the working directory to the C library's program
// lookup, so a PATH with no absolute entry is left out instead.
function setSearchPath(
  child: NodeJS.ProcessEnv,
  name: string,
  value: string,
  platform: NodeJS.Platform,
): void {
  const searchPath = absoluteSearchPath(value, platform);
  if (searchPath !== "") child[name] = searchPath;
}

export function commandEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const key = keyMatcher(platform);
  const replaced = new Set<string>([
    ...GITHUB_FILE_COMMANDS,
    ...ACTIONS_RUNTIME_VARIABLES,
  ]);
  const child: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const normalized = key(name);
    if (replaced.has(normalized) || normalized.startsWith(TERRAFORM_LOG_PREFIX))
      continue;
    if (normalized === "PATH") setSearchPath(child, name, value, platform);
    else child[name] = value;
  }
  for (const name of GITHUB_FILE_COMMANDS) child[name] = devNull;
  return child;
}

// git rev-parse reads only the repository and Git's own configuration, such
// as the safe.directory entry actions/checkout writes for a container job, so
// it gets those and nothing else: no OIDC request token, cloud credentials or
// Terraform variables.
const GIT_VARIABLES = [
  "PATH",
  "HOME",
  "USER",
  "XDG_CONFIG_HOME",
  "SYSTEMROOT",
  "COMSPEC",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
] as const;

export function gitEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const key = keyMatcher(platform);
  const kept = new Set<string>(GIT_VARIABLES);
  const child: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const normalized = key(name);
    if (normalized === "PATH") setSearchPath(child, name, value, platform);
    else if (kept.has(normalized) || normalized.startsWith("GIT_"))
      child[name] = value;
  }
  return child;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderrBytes: number;
  stderrTruncated: boolean;
}

export interface CommandOptions {
  cwd: string;
  timeoutMs?: number;
  stdoutLimit?: number;
  stderrLimit?: number;
  // The environment the command gets; the parent's, through
  // commandEnvironment, when omitted.
  env?: NodeJS.ProcessEnv;
  // Stops the command when the job is cancelled.
  signal?: AbortSignal;
  // The command's name in diagnostic codes, such as git_unavailable; the
  // executable's file name when omitted.
  name?: string;
}

export type CommandRunner = (
  executable: string,
  args: readonly string[],
  options: CommandOptions,
) => Promise<CommandResult>;

// A Terraform or OpenTofu wrapper starts the real binary as its own child, and
// the binary starts provider plugins. On POSIX each command runs as the leader
// of its own process group, and a signal goes to the whole group, so stopping
// the command stops all of them rather than only the wrapper.
const PROCESS_GROUPS = process.platform !== "win32";

function signalCommand(child: ChildProcess, signal: NodeJS.Signals): void {
  if (PROCESS_GROUPS && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // The group has gone (ESRCH) or can't be signalled; signal the child.
    }
  }
  child.kill(signal);
}

// How long a stopped command has to exit after SIGTERM before SIGKILL.
export const FORCE_KILL_DELAY_MS = 1000;

export interface CommandStopper {
  // SIGTERM to the command and everything it started, then SIGKILL.
  stop(): void;
}

// terraform show ignores SIGTERM, but a wrapper exits on it, and the tool it
// started then outlives it in the wrapper's process group. So once a stop has
// been asked for, the group gets SIGKILL when the command itself exits, or
// after FORCE_KILL_DELAY_MS if it hasn't. A stop asked for after the command
// has exited, while something it started still holds its output open, kills
// the group at once. A group's ID isn't reused while any process is left in
// it, and the command has only just exited or its output is still held, so
// the signal can't reach anything else. Once the output has closed, a stop
// does nothing.
export function commandStopper(child: ChildProcess): CommandStopper {
  let stopping = false;
  let exited = false;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  const forceKill = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    signalCommand(child, "SIGKILL");
  };
  child.once("exit", () => {
    exited = true;
    if (!stopping) return;
    if (PROCESS_GROUPS) forceKill();
    else if (timer !== undefined) clearTimeout(timer);
  });
  child.once("close", () => {
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
  });
  return {
    stop(): void {
      if (stopping || closed) return;
      stopping = true;
      if (exited) {
        if (PROCESS_GROUPS) forceKill();
        return;
      }
      signalCommand(child, "SIGTERM");
      timer = setTimeout(forceKill, FORCE_KILL_DELAY_MS);
      timer.unref();
    },
  };
}

function cancelled(): SafeError {
  return new SafeError(
    "action_cancelled",
    "Terraform evidence capture was cancelled.",
  );
}

export async function runBoundedCommand(
  executable: string,
  args: readonly string[],
  options: CommandOptions,
): Promise<CommandResult> {
  const name = options.name ?? path.parse(executable).name;
  const stdoutLimit = options.stdoutLimit ?? LIMITS.commandOutputBytes;
  const stderrLimit = options.stderrLimit ?? LIMITS.stderrBytes;
  if (options.signal?.aborted === true) throw cancelled();
  const child = spawn(executable, [...args], {
    cwd: options.cwd,
    env: options.env ?? commandEnvironment(),
    shell: false,
    windowsHide: true,
    detached: PROCESS_GROUPS,
    stdio: ["ignore", "pipe", "pipe"],
  });

  return await new Promise<CommandResult>((resolve, reject) => {
    let stdout = Buffer.alloc(0);
    let stderrBytes = 0;
    let stderrTruncated = false;
    let settled = false;
    let timedOut = false;
    const stopper = commandStopper(child);
    const terminate = (): void => {
      stopper.stop();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs ?? LIMITS.commandTimeoutMs);
    timer.unref();
    const onAbort = (): void => {
      terminate();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(cancelled());
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout.on("data", (value: Buffer | string) => {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      if (stdout.length + chunk.length > stdoutLimit) {
        if (!settled) {
          settled = true;
          finish();
          terminate();
          reject(
            new SafeError(
              "command_output_limit_exceeded",
              "A required command returned more metadata than the Action accepts.",
            ),
          );
        }
        return;
      }
      stdout = Buffer.concat([stdout, chunk]);
    });
    child.stderr.on("data", (value: Buffer | string) => {
      const chunkLength = Buffer.isBuffer(value)
        ? value.length
        : Buffer.byteLength(value);
      const remaining = Math.max(0, stderrLimit - stderrBytes);
      stderrBytes += Math.min(chunkLength, remaining);
      if (chunkLength > remaining) {
        stderrTruncated = true;
      }
    });
    child.once("error", () => {
      if (settled) return;
      settled = true;
      finish();
      reject(
        new SafeError(
          `${name}_unavailable`,
          `The required ${name} executable is unavailable.`,
        ),
      );
    });
    child.once("close", (exitCode) => {
      if (settled) return;
      settled = true;
      finish();
      if (timedOut) {
        reject(
          new SafeError(
            "command_timeout",
            `The required ${name} command exceeded its deadline.`,
          ),
        );
        return;
      }
      resolve({
        exitCode: exitCode ?? -1,
        stdout: stdout.toString("utf8").trim(),
        stderrBytes,
        stderrTruncated,
      });
    });
  });
}

export interface ShowCompletion {
  exitCode: number;
  signal: NodeJS.Signals | null;
}

export interface ShowProcess {
  stdout: Readable;
  stderr: Readable;
  completion: Promise<ShowCompletion>;
  kill(signal?: NodeJS.Signals): void;
}

export type ShowSpawner = (args: readonly string[], cwd: string) => ShowProcess;

function toolUnavailable(tool: TerraformTool): SafeError {
  // Chamber's diagnostic codes name Terraform for either tool.
  return new SafeError(
    "terraform_unavailable",
    `${TOOL_NAMES[tool]} is required in PATH but could not be started.`,
  );
}

export function spawnToolShow(
  tool: ResolvedTool,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = commandEnvironment(),
): ShowProcess {
  // The Action never starts a tool by name, which would search PATH again,
  // relative entries included.
  if (tool.path === undefined) throw toolUnavailable(tool.tool);
  const child = spawn(tool.path, [...args], {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    detached: PROCESS_GROUPS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stopper = commandStopper(child);
  const completion = new Promise<ShowCompletion>((resolve, reject) => {
    child.once("error", () => {
      reject(toolUnavailable(tool.tool));
    });
    child.once("close", (exitCode, signal) => {
      resolve({ exitCode: exitCode ?? -1, signal });
    });
  });
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    completion,
    // SIGTERM stops the tool and its process group, SIGKILL included; the
    // capture's own SIGKILL is for a tool that hasn't exited by then.
    kill: (signal = "SIGTERM") => {
      if (signal === "SIGTERM") stopper.stop();
      else signalCommand(child, signal);
    },
  };
}
