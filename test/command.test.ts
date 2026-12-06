import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  commandEnvironment,
  FORCE_KILL_DELAY_MS,
  gitEnvironment,
  runBoundedCommand,
  spawnToolShow,
} from "../src/command";
import { SafeError } from "../src/errors";

const FILE_COMMANDS = [
  "GITHUB_ENV",
  "GITHUB_OUTPUT",
  "GITHUB_PATH",
  "GITHUB_STATE",
  "GITHUB_STEP_SUMMARY",
];

void test("gives commands the null device for every GitHub file command, and no runtime token", () => {
  const parent = {
    PATH: "/usr/bin",
    TERRAFORM_CLI_PATH: "/opt/terraform",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/request",
    ACTIONS_RUNTIME_TOKEN: "runtime-token",
    ACTIONS_RUNTIME_URL: "https://runtime.example/",
    ACTIONS_CACHE_URL: "https://cache.example/",
    ACTIONS_RESULTS_URL: "https://results.example/",
    GITHUB_OUTPUT: "/runner/_temp/_runner_file_commands/set_output_1",
    GITHUB_ENV: "/runner/_temp/_runner_file_commands/set_env_1",
  };
  const before = { ...parent };
  const env = commandEnvironment(parent);
  for (const name of FILE_COMMANDS) assert.equal(env[name], devNull, name);
  for (const name of [
    "ACTIONS_RUNTIME_TOKEN",
    "ACTIONS_RUNTIME_URL",
    "ACTIONS_CACHE_URL",
    "ACTIONS_RESULTS_URL",
  ]) {
    assert.equal(name in env, false, name);
  }
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.TERRAFORM_CLI_PATH, "/opt/terraform");
  // An azurerm backend signs in with the OIDC request variables.
  assert.equal(
    env.ACTIONS_ID_TOKEN_REQUEST_URL,
    "https://token.example/request",
  );
  assert.deepEqual(parent, before);
});

// hashicorp/setup-terraform installs a wrapper as `terraform` that prints what
// the real binary prints and then saves it with core.setOutput. This stand-in
// does the same through the Action's own @actions/core, and also tries every
// other file command.
void test(
  "keeps a Terraform wrapper from writing step outputs, environment, path, state or summary",
  {
    skip:
      process.platform === "win32" &&
      "the stand-in wrapper is a /bin/sh script",
  },
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "evidence-wrapper-"));
    const saved = Object.fromEntries(
      ["PATH", ...FILE_COMMANDS].map((name) => [name, process.env[name]]),
    );
    try {
      const core = pathToFileURL(
        path.resolve("node_modules/@actions/core/lib/core.js"),
      ).href;
      const state = '{"format_version":"1.0","values":{"secret":"canary"}}';
      await writeFile(
        path.join(dir, "wrapper.mjs"),
        [
          `import * as core from ${JSON.stringify(core)};`,
          `const out = process.argv[2] === "show" ? ${JSON.stringify(state)} : "default\\n";`,
          "process.stdout.write(out);",
          'core.setOutput("stdout", out);',
          'core.setOutput("exitcode", "0");',
          'core.exportVariable("TF_STDOUT", out);',
          'core.addPath("/wrapper/bin");',
          'core.saveState("stdout", out);',
          "await core.summary.addRaw(out).write();",
        ].join("\n"),
      );
      const terraform = path.join(dir, "terraform");
      await writeFile(
        terraform,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(dir, "wrapper.mjs"))} "$@"\n`,
      );
      await chmod(terraform, 0o755);
      process.env.PATH = `${dir}${path.delimiter}${process.env.PATH ?? ""}`;
      for (const name of FILE_COMMANDS) {
        const file = path.join(dir, name);
        await writeFile(file, "");
        process.env[name] = file;
      }

      const show = spawnToolShow(
        { tool: "terraform", path: terraform },
        ["show", "-json"],
        dir,
      );
      const chunks: Buffer[] = [];
      show.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      show.stderr.resume();
      const completion = await show.completion;
      assert.equal(completion.exitCode, 0);
      assert.equal(Buffer.concat(chunks).toString("utf8"), state);

      const workspace = await runBoundedCommand(
        terraform,
        ["workspace", "show"],
        {
          cwd: dir,
        },
      );
      assert.equal(workspace.exitCode, 0);
      assert.equal(workspace.stdout, "default");

      for (const name of FILE_COMMANDS) {
        assert.equal(
          await readFile(path.join(dir, name), "utf8"),
          "",
          `${name} was written`,
        );
        // The Action's own outputs still go to the step's files.
        assert.equal(process.env[name], path.join(dir, name));
      }
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);

void test("counts bounded stderr before marking truncation", async () => {
  const result = await runBoundedCommand(
    process.execPath,
    ["-e", "process.stderr.write('1234567890')"],
    { cwd: process.cwd(), stderrLimit: 4 },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderrBytes, 4);
  assert.equal(result.stderrTruncated, true);
});

void test("stops a command that exceeds its deadline", async () => {
  await assert.rejects(
    runBoundedCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cwd: process.cwd(),
      timeoutMs: 10,
    }),
    (error: unknown) =>
      error instanceof SafeError && error.code === "command_timeout",
  );
});

void test("does not retain or return stderr contents", async () => {
  const canary = "COMMAND_SECRET_CANARY_DO_NOT_LOG";
  const result = await runBoundedCommand(
    process.execPath,
    ["-e", `process.stderr.write('${canary}')`],
    { cwd: process.cwd(), stderrLimit: 4096 },
  );
  assert.equal("stderr" in result, false);
  assert.equal(JSON.stringify(result).includes(canary), false);
});

void test("never starts a tool by name", () => {
  assert.throws(
    () => spawnToolShow({ tool: "tofu" }, ["show", "-json"], process.cwd()),
    (error: unknown) =>
      error instanceof SafeError &&
      error.code === "terraform_unavailable" &&
      error.message.startsWith("OpenTofu is required in PATH"),
  );
});

void test("names the tool it couldn't start", async () => {
  const show = spawnToolShow(
    { tool: "tofu", path: path.join(tmpdir(), "no-such-dir", "tofu") },
    ["show", "-json"],
    process.cwd(),
  );
  await assert.rejects(
    show.completion,
    (error: unknown) =>
      error instanceof SafeError &&
      error.code === "terraform_unavailable" &&
      error.message.startsWith("OpenTofu is required in PATH"),
  );
});

void test("names a missing command in its diagnostic code", async () => {
  await assert.rejects(
    runBoundedCommand(path.join(tmpdir(), "no-such-dir", "git"), ["status"], {
      cwd: process.cwd(),
    }),
    (error: unknown) =>
      error instanceof SafeError && error.code === "git_unavailable",
  );
  await assert.rejects(
    runBoundedCommand(path.join(tmpdir(), "no-such-dir", "terraform-1.9"), [], {
      cwd: process.cwd(),
      name: "terraform",
    }),
    (error: unknown) =>
      error instanceof SafeError && error.code === "terraform_unavailable",
  );
});

void test("keeps Terraform's debug logs off for every command", () => {
  const env = commandEnvironment({
    PATH: "/usr/bin",
    TF_LOG: "TRACE",
    TF_LOG_PATH: "/tmp/terraform.log",
    TF_LOG_CORE: "TRACE",
    TF_LOG_PROVIDER: "TRACE",
    TF_LOG_SDK_PROTO_DATA_DIR: "/tmp/proto",
    TF_VAR_region: "eu-west-2",
  });
  for (const name of [
    "TF_LOG",
    "TF_LOG_PATH",
    "TF_LOG_CORE",
    "TF_LOG_PROVIDER",
    "TF_LOG_SDK_PROTO_DATA_DIR",
  ]) {
    assert.equal(name in env, false, name);
  }
  assert.equal(env.TF_VAR_region, "eu-west-2");
});

void test("matches variable names without regard to case on Windows", () => {
  const parent = {
    Path: "C:\\Windows",
    Github_Output: "C:\\runner\\set_output",
    actions_runtime_token: "runtime-token",
    Tf_Log: "TRACE",
  };
  const windows = commandEnvironment(parent, "win32");
  assert.equal("Github_Output" in windows, false);
  assert.equal(windows.GITHUB_OUTPUT, devNull);
  assert.equal("actions_runtime_token" in windows, false);
  assert.equal("Tf_Log" in windows, false);
  assert.equal(windows.Path, "C:\\Windows");
  // Elsewhere the names are different variables.
  const linux = commandEnvironment(parent, "linux");
  assert.equal(linux.Github_Output, "C:\\runner\\set_output");
  assert.equal(linux.Tf_Log, "TRACE");
});

void test("gives git only what it needs to read the repository", () => {
  const env = gitEnvironment({
    PATH: "/usr/bin",
    HOME: "/home/runner",
    USER: "runner",
    XDG_CONFIG_HOME: "/home/runner/.config",
    GIT_CONFIG_GLOBAL: "/tmp/gitconfig",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    GOOGLE_APPLICATION_CREDENTIALS: "/tmp/key.json",
    ARM_CLIENT_SECRET: "azure-secret",
    TF_VAR_password: "terraform-secret",
    GITHUB_TOKEN: "github-token",
  });
  assert.deepEqual(env, {
    PATH: "/usr/bin",
    HOME: "/home/runner",
    USER: "runner",
    XDG_CONFIG_HOME: "/home/runner/.config",
    GIT_CONFIG_GLOBAL: "/tmp/gitconfig",
  });
  assert.deepEqual(
    gitEnvironment(
      {
        Path: "C:\\Windows",
        SystemRoot: "C:\\Windows",
        ComSpec: "C:\\Windows\\cmd.exe",
        USERPROFILE: "C:\\Users\\runner",
        AWS_SECRET_ACCESS_KEY: "aws-secret",
      },
      "win32",
    ),
    {
      Path: "C:\\Windows",
      SystemRoot: "C:\\Windows",
      ComSpec: "C:\\Windows\\cmd.exe",
      USERPROFILE: "C:\\Users\\runner",
    },
  );
});

void test("stops a cancelled command at once", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = runBoundedCommand(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { cwd: process.cwd(), signal: controller.signal },
  );
  setTimeout(() => {
    controller.abort();
  }, 50);
  await assert.rejects(
    pending,
    (error: unknown) =>
      error instanceof SafeError && error.code === "action_cancelled",
  );
  assert.ok(Date.now() - started < 5000);
  controller.abort();
  await assert.rejects(
    runBoundedCommand(process.execPath, ["-e", ""], {
      cwd: process.cwd(),
      signal: controller.signal,
    }),
    (error: unknown) =>
      error instanceof SafeError && error.code === "action_cancelled",
  );
});

// A wrapper that starts the real tool as its own child and waits for it, as
// setup-terraform's and setup-opentofu's do. The wrapper exits on SIGTERM.
// With ignoreTerm the tool ignores it, as terraform show does, and its output
// goes to the wrapper rather than the Action, so the Action's pipes close as
// soon as the wrapper exits. With detach the wrapper exits at once, leaving
// the tool holding the Action's output.
async function wrapperScript(
  t: test.TestContext,
  mode: "plain" | "ignoreTerm" | "detach" = "plain",
): Promise<{
  script: string;
  pidFile: string;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), "evidence-group-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, "child.pid");
  const script = path.join(dir, "terraform");
  const tool =
    mode === "ignoreTerm"
      ? "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"
      : "setInterval(() => {}, 1000)";
  const redirect = mode === "ignoreTerm" ? " > /dev/null 2>&1" : "";
  const finish = mode === "detach" ? "exit 0" : "wait";
  await writeFile(
    script,
    `#!/bin/sh\n${JSON.stringify(process.execPath)} -e "${tool}"${redirect} &\necho $! > ${JSON.stringify(pidFile)}\n${finish}\n`,
  );
  await chmod(script, 0o755);
  return { script, pidFile };
}

async function processGone(pidFile: string, withinMs = 3000): Promise<boolean> {
  const pid = Number((await readFile(pidFile, "utf8")).trim());
  for (let attempt = 0; attempt < withinMs / 20; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

async function waitForFile(file: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await readFile(file, "utf8")).trim() !== "") return;
    } catch {
      // not yet written
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${file} was never written`);
}

const POSIX_ONLY = {
  skip: process.platform === "win32" && "process groups are POSIX",
};

void test(
  "stopping a command that timed out stops the tool its wrapper started",
  POSIX_ONLY,
  async (t) => {
    const { script, pidFile } = await wrapperScript(t);
    await assert.rejects(
      runBoundedCommand(script, ["workspace", "show"], {
        cwd: process.cwd(),
        timeoutMs: 300,
      }),
      (error: unknown) =>
        error instanceof SafeError && error.code === "command_timeout",
    );
    assert.equal(await processGone(pidFile), true);
  },
);

void test(
  "killing show stops the tool its wrapper started",
  POSIX_ONLY,
  async (t) => {
    const { script, pidFile } = await wrapperScript(t);
    const show = spawnToolShow(
      { tool: "terraform", path: script },
      ["show", "-json"],
      process.cwd(),
    );
    show.stdout.resume();
    show.stderr.resume();
    await waitForFile(pidFile);
    show.kill("SIGTERM");
    const completion = await show.completion;
    assert.equal(completion.exitCode === 0, false);
    assert.equal(await processGone(pidFile), true);
  },
);

// Well inside FORCE_KILL_DELAY_MS, so only the kill on the wrapper's exit,
// not the delayed SIGKILL, can stop the tool in time.
const PROMPTLY_MS = FORCE_KILL_DELAY_MS / 2;

void test(
  "stopping show kills a tool that ignores SIGTERM as soon as its wrapper exits",
  POSIX_ONLY,
  async (t) => {
    const { script, pidFile } = await wrapperScript(t, "ignoreTerm");
    const show = spawnToolShow(
      { tool: "terraform", path: script },
      ["show", "-json"],
      process.cwd(),
    );
    show.stdout.resume();
    show.stderr.resume();
    await waitForFile(pidFile);
    // Give the tool time to install its handler before the signal.
    await new Promise((resolve) => setTimeout(resolve, 200));
    show.kill("SIGTERM");
    await show.completion;
    assert.equal(await processGone(pidFile, PROMPTLY_MS), true);
  },
);

void test(
  "a timed-out command whose tool ignores SIGTERM stops with its wrapper",
  POSIX_ONLY,
  async (t) => {
    const { script, pidFile } = await wrapperScript(t, "ignoreTerm");
    await assert.rejects(
      runBoundedCommand(script, ["workspace", "show"], {
        cwd: process.cwd(),
        timeoutMs: 400,
      }),
      (error: unknown) =>
        error instanceof SafeError && error.code === "command_timeout",
    );
    assert.equal(await processGone(pidFile, PROMPTLY_MS), true);
  },
);

void test(
  "a command whose wrapper has exited but whose tool holds its output still times out",
  POSIX_ONLY,
  async (t) => {
    const { script, pidFile } = await wrapperScript(t, "detach");
    const started = Date.now();
    await assert.rejects(
      runBoundedCommand(script, ["workspace", "show"], {
        cwd: process.cwd(),
        timeoutMs: 300,
      }),
      (error: unknown) =>
        error instanceof SafeError && error.code === "command_timeout",
    );
    assert.ok(Date.now() - started < 300 + PROMPTLY_MS);
    assert.equal(await processGone(pidFile, PROMPTLY_MS), true);
  },
);

void test(
  "a command that ignores SIGTERM gets SIGKILL after the grace period",
  POSIX_ONLY,
  async () => {
    const started = Date.now();
    await assert.rejects(
      runBoundedCommand(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
        { cwd: process.cwd(), timeoutMs: 300 },
      ),
      (error: unknown) =>
        error instanceof SafeError && error.code === "command_timeout",
    );
    assert.ok(Date.now() - started >= 300 + FORCE_KILL_DELAY_MS - 50);
  },
);

void test("commands get only the absolute PATH entries, and no PATH without one", () => {
  assert.equal(
    "PATH" in commandEnvironment({ PATH: ".:bin:" }, "linux"),
    false,
  );
  assert.equal("PATH" in gitEnvironment({ PATH: "" }, "linux"), false);
  assert.equal(
    commandEnvironment({ PATH: ":/usr/bin:.:bin::/opt/tool/bin:" }, "linux")
      .PATH,
    "/usr/bin:/opt/tool/bin",
  );
  assert.equal(
    gitEnvironment({ PATH: "/usr/bin:./node_modules/.bin" }, "linux").PATH,
    "/usr/bin",
  );
  assert.equal(
    commandEnvironment(
      { Path: String.raw`"C:\Program Files\Terraform";.;C:\Windows` },
      "win32",
    ).Path,
    String.raw`C:\Program Files\Terraform;C:\Windows`,
  );
});
