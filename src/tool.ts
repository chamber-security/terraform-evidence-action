import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";

import { SafeError } from "./errors";
import type { TerraformTool } from "./types";

// The tool that ran the root decides how Chamber reads its plan and state, and
// both print the same JSON, so the Action reports which one it ran. The tool
// input names it; without one, the Action uses whichever of terraform and tofu
// is installed. With both installed it can't tell which ran the plan or apply
// and asks for the input rather than guess.
export interface ToolChoice {
  tool: TerraformTool;
  // Whether the Action knows the tool: from the input or the only one
  // installed. Chamber is told the tool only when it does.
  known: boolean;
  // The absolute path the Action runs, when the tool is installed.
  path?: string;
}

export type ResolvedTool = Pick<ToolChoice, "tool" | "path">;

export const TOOL_NAMES: Readonly<Record<TerraformTool, string>> =
  Object.freeze({
    terraform: "Terraform",
    tofu: "OpenTofu",
  });

function environmentValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") return env[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value !== undefined) return value;
  }
  return undefined;
}

function pathModule(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

// Only absolute PATH directories count. An empty or relative entry (such as
// "." or the empty segment in "a::b") names the working directory, which is
// the checked-out repository, so a terraform, tofu or git committed there
// would otherwise run in place of the real one.
function absoluteEntries(value: string, platform: NodeJS.Platform): string[] {
  const paths = pathModule(platform);
  return value
    .split(paths.delimiter)
    .map((directory) =>
      platform === "win32"
        ? directory.trim().replace(/^"(.*)"$/u, "$1")
        : directory,
    )
    .filter((directory) => directory !== "" && paths.isAbsolute(directory));
}

// The PATH the Action's commands get: the same rule, because a command looks
// programs up on PATH too, as a wrapper's #!/usr/bin/env node line does.
export function absoluteSearchPath(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return absoluteEntries(value, platform).join(pathModule(platform).delimiter);
}

function searchDirectories(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  return absoluteEntries(
    environmentValue(env, "PATH", platform) ?? "",
    platform,
  );
}

// Finds an executable the Action can start without a shell. On Windows that's
// an .exe: spawning a .cmd or .bat needs a shell, which the Action never uses.
export async function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const extension = platform === "win32" ? ".EXE" : "";
  for (const directory of searchDirectories(env, platform)) {
    // The file system is the host's, whatever PATH's syntax.
    const candidate = path.join(directory, name + extension);
    try {
      if (!(await stat(candidate)).isFile()) continue;
      if (platform !== "win32") await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

export async function resolveTool(
  requested: TerraformTool | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<ToolChoice> {
  if (requested !== undefined) {
    const found = await findExecutable(requested, env, platform);
    return {
      tool: requested,
      known: true,
      ...(found === undefined ? {} : { path: found }),
    };
  }
  const [terraform, tofu] = await Promise.all([
    findExecutable("terraform", env, platform),
    findExecutable("tofu", env, platform),
  ]);
  if (terraform !== undefined && tofu !== undefined) {
    throw new SafeError(
      "tool_ambiguous",
      "Both terraform and tofu are installed; set the tool input to the one that ran this root.",
    );
  }
  if (tofu !== undefined) return { tool: "tofu", known: true, path: tofu };
  if (terraform !== undefined) {
    return { tool: "terraform", known: true, path: terraform };
  }
  return { tool: "terraform", known: false };
}
