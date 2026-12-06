import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import test from "node:test";

import {
  discoverWorkspace,
  writeCapture,
  type WorkspaceSelection,
} from "../src/capture";
import type { CommandRunner } from "../src/command";
import { SafeError } from "../src/errors";
import type { StartV1 } from "../src/types";
import { MemoryDestination, liveShowProcess, showProcess } from "./helpers";

const start: StartV1 = {
  schema_version: 1,
  submission_id: "018f5f36-88df-7a95-9e42-2bc2f09da610",
  evidence_kind: "plan",
  working_directory: "terraform/prod",
  instance: "prod",
  terraform_workspace: "prod",
  checkout_sha: "0123456789abcdef0123456789abcdef01234567",
  github_sha: "89abcdef0123456789abcdef0123456789abcdef",
  pull_request_number: 42,
  pull_request_head_sha: "0123456789abcdef0123456789abcdef01234567",
  pull_request_base_sha: "fedcba9876543210fedcba9876543210fedcba98",
  github_job: "terraform-plan-prod",
  reported_plan_outcome: "success",
  action_version: "1.0.2",
  capture_started_at: "2026-08-12T10:11:12.000Z",
  capture_status: "pending",
};

function bodyParts(
  body: Buffer,
  boundary: string,
): {
  start: Record<string, unknown>;
  evidence?: Buffer;
  completion: Record<string, unknown>;
} {
  const extract = (name: string): Buffer | undefined => {
    const disposition = Buffer.from(
      `Content-Disposition: form-data; name="${name}"`,
    );
    const dispositionIndex = body.indexOf(disposition);
    if (dispositionIndex < 0) return undefined;
    const headerEnd = body.indexOf(Buffer.from("\r\n\r\n"), dispositionIndex);
    if (headerEnd < 0) return undefined;
    const valueStart = headerEnd + Buffer.byteLength("\r\n\r\n");
    const valueEnd = body.indexOf(Buffer.from(`\r\n--${boundary}`), valueStart);
    if (valueEnd < 0) return undefined;
    return body.subarray(valueStart, valueEnd);
  };
  const startPart = extract("start");
  const evidencePart = extract("evidence");
  const completionPart = extract("completion");
  if (startPart === undefined || completionPart === undefined) {
    throw new Error("multipart fixture missing terminal parts");
  }
  return {
    start: JSON.parse(startPart.toString("utf8")) as Record<string, unknown>,
    completion: JSON.parse(completionPart.toString("utf8")) as Record<
      string,
      unknown
    >,
    ...(evidencePart === undefined ? {} : { evidence: evidencePart }),
  };
}

const selected: WorkspaceSelection = {
  instance: "prod",
  terraformWorkspace: "prod",
  selector: "prod",
  captureAllowed: true,
};

function startWithSelectorShape(shape: "explicit" | "unknown"): StartV1 {
  const shaped = { ...start };
  delete shaped.terraform_workspace;
  if (shape === "unknown") delete shaped.instance;
  return shaped;
}

void test("streams ordered start, gzip evidence, and succeeded completion", async () => {
  const destination = new MemoryDestination();
  const controller = new AbortController();
  const timestamps = [new Date("2026-08-12T10:11:18Z")];
  const result = await writeCapture(
    destination,
    "fixture-boundary",
    controller.signal,
    {
      start,
      evidenceKind: "plan",
      workingDirectoryAbsolute: "/workspace/terraform/prod",
      planFile: "saved.tfplan",
      selection: selected,
      spawnShow: (args, cwd) => {
        assert.deepEqual(args, ["show", "-json", "--", "./saved.tfplan"]);
        assert.equal(cwd, "/workspace/terraform/prod");
        return showProcess(['{"format_version":"1.2"}']);
      },
      now: () => timestamps.shift() ?? new Date(0),
    },
  );
  destination.end();
  assert.equal(result.captureStatus, "succeeded");
  const parts = bodyParts(destination.body(), "fixture-boundary");
  assert.equal(parts.start.capture_status, "pending");
  assert.equal(parts.start.capture_started_at, "2026-08-12T10:11:12.000Z");
  assert.equal(parts.completion.capture_status, "succeeded");
  assert.equal(
    parts.completion.capture_completed_at,
    "2026-08-12T10:11:18.000Z",
  );
  assert.equal(
    gunzipSync(parts.evidence ?? Buffer.alloc(0)).toString("utf8"),
    '{"format_version":"1.2"}',
  );
});

void test("finishes a failed receipt after partial Terraform stdout", async () => {
  const destination = new MemoryDestination();
  const result = await writeCapture(
    destination,
    "failed-boundary",
    new AbortController().signal,
    {
      start,
      evidenceKind: "plan",
      workingDirectoryAbsolute: "/workspace/terraform/prod",
      planFile: "saved.tfplan",
      selection: selected,
      spawnShow: () => showProcess(["partial-secret-canary"], 1, "raw secret"),
      now: () => new Date("2026-08-12T10:11:12Z"),
    },
  );
  destination.end();
  assert.equal(result.captureStatus, "failed");
  assert.equal(result.diagnosticCode, "terraform_show_failed");
  const parts = bodyParts(destination.body(), "failed-boundary");
  assert.equal(parts.completion.capture_status, "failed");
  assert.equal(
    parts.completion.capture_diagnostic_code,
    "terraform_show_failed",
  );
  assert.ok(parts.evidence !== undefined);
  assert.equal(destination.body().includes(Buffer.from("raw secret")), false);
});

void test("finishes a start-plus-failed-completion when show cannot start", async () => {
  const destination = new MemoryDestination();
  const result = await writeCapture(
    destination,
    "spawn-failed-boundary",
    new AbortController().signal,
    {
      start,
      evidenceKind: "plan",
      workingDirectoryAbsolute: "/workspace/terraform/prod",
      planFile: "saved.tfplan",
      selection: selected,
      spawnShow: () => {
        throw new Error("spawn failed with secret canary");
      },
      now: () => new Date("2026-08-12T10:11:12Z"),
    },
  );
  destination.end();
  assert.equal(result.captureStatus, "failed");
  const parts = bodyParts(destination.body(), "spawn-failed-boundary");
  assert.equal(parts.evidence, undefined);
  assert.equal(parts.completion.capture_status, "failed");
  assert.equal(
    destination.body().includes(Buffer.from("secret canary")),
    false,
  );
});

void test("finishes a failed completion when the child emits an async start error", async () => {
  const destination = new MemoryDestination();
  const result = await writeCapture(
    destination,
    "async-spawn-failed-boundary",
    new AbortController().signal,
    {
      start,
      evidenceKind: "plan",
      workingDirectoryAbsolute: "/workspace/terraform/prod",
      planFile: "saved.tfplan",
      selection: selected,
      spawnShow: () => ({
        stdout: Readable.from([]),
        stderr: Readable.from([]),
        completion: Promise.reject(new Error("secret async spawn failure")),
        kill: () => undefined,
      }),
      now: () => new Date("2026-08-12T10:11:12Z"),
    },
  );
  destination.end();
  assert.equal(result.captureStatus, "failed");
  assert.equal(result.diagnosticCode, "terraform_show_failed");
  const parts = bodyParts(destination.body(), "async-spawn-failed-boundary");
  assert.equal(parts.completion.capture_status, "failed");
  assert.equal(destination.body().includes(Buffer.from("secret async")), false);
});

void test("writes failed completion without evidence for unknown state selector", async () => {
  const destination = new MemoryDestination();
  let spawned = false;
  const result = await writeCapture(
    destination,
    "unknown-boundary",
    new AbortController().signal,
    {
      start: {
        ...start,
        evidence_kind: "state",
        reported_apply_outcome: "failure",
      },
      evidenceKind: "state",
      workingDirectoryAbsolute: "/workspace/terraform/prod",
      selection: {
        selector: "",
        captureAllowed: false,
        diagnosticCode: "target_unknown",
      },
      spawnShow: () => {
        spawned = true;
        return showProcess([]);
      },
      now: () => new Date("2026-08-12T10:11:12Z"),
    },
  );
  destination.end();
  assert.equal(spawned, false);
  assert.equal(result.captureStatus, "failed");
  const parts = bodyParts(destination.body(), "unknown-boundary");
  assert.equal(parts.evidence, undefined);
  assert.equal(parts.completion.capture_diagnostic_code, "target_unknown");
});

void test("enforces the evidence bound and completes safely", async () => {
  const destination = new MemoryDestination();
  const tool = liveShowProcess([Buffer.alloc(32, "x")]);
  const result = await writeCapture(
    destination,
    "limit-boundary",
    new AbortController().signal,
    {
      start,
      evidenceKind: "plan",
      workingDirectoryAbsolute: "/workspace/terraform/prod",
      planFile: "saved.tfplan",
      selection: selected,
      spawnShow: () => tool,
      now: () => new Date("2026-08-12T10:11:12Z"),
      limits: { evidenceBytes: 16 },
    },
  );
  destination.end();
  assert.deepEqual(tool.signals, ["SIGTERM"]);
  assert.equal(result.diagnosticCode, "evidence_size_limit_exceeded");
  const parts = bodyParts(destination.body(), "limit-boundary");
  assert.equal(parts.completion.capture_status, "failed");
  // Chamber records a failed capture only from a complete gzip stream.
  assert.equal(gunzipSync(parts.evidence ?? Buffer.alloc(0)).length, 0);
});

void test("stops at the compressed evidence bound and still sends a complete gzip stream", async () => {
  const destination = new MemoryDestination();
  const tool = liveShowProcess([randomBytes(4096)], { end: true });
  const result = await writeCapture(
    destination,
    "compressed-limit-boundary",
    new AbortController().signal,
    {
      start,
      evidenceKind: "plan",
      workingDirectoryAbsolute: "/workspace/terraform/prod",
      planFile: "saved.tfplan",
      selection: selected,
      spawnShow: () => tool,
      now: () => new Date("2026-08-12T10:11:12Z"),
      limits: { compressedEvidenceBytes: 64 },
    },
  );
  destination.end();
  assert.equal(
    result.diagnosticCode,
    "compressed_evidence_size_limit_exceeded",
  );
  const parts = bodyParts(destination.body(), "compressed-limit-boundary");
  assert.equal(parts.completion.capture_status, "failed");
  assert.equal(
    parts.completion.capture_diagnostic_code,
    "compressed_evidence_size_limit_exceeded",
  );
  const evidence = parts.evidence ?? Buffer.alloc(0);
  assert.ok(evidence.length <= 64, `${String(evidence.length)} bytes sent`);
  assert.equal(result.compressedBytes, evidence.length);
  // A truncated stream would throw here, as it fails Chamber's gzip reader.
  assert.equal(gunzipSync(evidence).length, 0);
});

void test("stops mid-stream at the compressed bound, closing the gzip stream after the last batch sent", async () => {
  const destination = new MemoryDestination();
  const first = randomBytes(300 * 1024);
  const tool = liveShowProcess([first, randomBytes(300 * 1024)], {
    delayMs: 5,
  });
  const result = await writeCapture(
    destination,
    "mid-stream-limit-boundary",
    new AbortController().signal,
    {
      start,
      evidenceKind: "plan",
      workingDirectoryAbsolute: "/workspace/terraform/prod",
      planFile: "saved.tfplan",
      selection: selected,
      spawnShow: () => tool,
      now: () => new Date("2026-08-12T10:11:12Z"),
      limits: { compressedEvidenceBytes: 400 * 1024 },
    },
  );
  destination.end();
  assert.deepEqual(tool.signals, ["SIGTERM"]);
  assert.equal(
    result.diagnosticCode,
    "compressed_evidence_size_limit_exceeded",
  );
  const evidence =
    bodyParts(destination.body(), "mid-stream-limit-boundary").evidence ??
    Buffer.alloc(0);
  assert.ok(evidence.length <= 400 * 1024);
  assert.deepEqual(gunzipSync(evidence), first);
});

void test("compresses output larger than one batch into one gzip stream", async () => {
  const destination = new MemoryDestination();
  const document = Buffer.from(
    JSON.stringify({
      format_version: "1.2",
      values: Array.from({ length: 40000 }, (_, index) => ({
        address: `aws_s3_bucket.bucket_${String(index)}`,
        index,
      })),
    }),
  );
  assert.ok(document.length > 1024 * 1024);
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < document.length; offset += 64 * 1024) {
    chunks.push(document.subarray(offset, offset + 64 * 1024));
  }
  const result = await writeCapture(
    destination,
    "batches-boundary",
    new AbortController().signal,
    {
      start,
      evidenceKind: "plan",
      workingDirectoryAbsolute: "/workspace/terraform/prod",
      planFile: "saved.tfplan",
      selection: selected,
      spawnShow: () => showProcess(chunks),
      now: () => new Date("2026-08-12T10:11:12Z"),
    },
  );
  destination.end();
  assert.equal(result.captureStatus, "succeeded");
  assert.equal(result.uncompressedBytes, document.length);
  const evidence =
    bodyParts(destination.body(), "batches-boundary").evidence ??
    Buffer.alloc(0);
  assert.equal(result.compressedBytes, evidence.length);
  assert.ok(evidence.length < document.length / 4);
  assert.deepEqual(gunzipSync(evidence), document);
});

void test("reads a plan file named like a flag or a view option as a file", async () => {
  // Terraform drops -no-color and -compact-warnings from anywhere in its
  // arguments, "--" included, so only ./ keeps them file names.
  for (const planFile of ["-help", "-no-color", "-compact-warnings"]) {
    const destination = new MemoryDestination();
    let shownArgs: readonly string[] = [];
    await writeCapture(
      destination,
      "flag-boundary",
      new AbortController().signal,
      {
        start,
        evidenceKind: "plan",
        workingDirectoryAbsolute: "/workspace/terraform/prod",
        planFile,
        selection: selected,
        spawnShow: (args) => {
          shownArgs = args;
          return showProcess(['{"format_version":"1.2"}']);
        },
        now: () => new Date("2026-08-12T10:11:12Z"),
      },
    );
    destination.end();
    assert.deepEqual(shownArgs, ["show", "-json", "--", `./${planFile}`]);
  }
});

void test("stops the tool and reports a cancelled transport when the connection closes mid-stream", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const destination = new MemoryDestination();
    destination.on("data", () => {
      if (destination.body().length > 1024) destination.destroy();
    });
    const tool = liveShowProcess(
      [randomBytes(300 * 1024), randomBytes(300 * 1024)],
      { delayMs: 50 },
    );
    await assert.rejects(
      writeCapture(
        destination,
        "closed-boundary",
        new AbortController().signal,
        {
          start,
          evidenceKind: "plan",
          workingDirectoryAbsolute: "/workspace/terraform/prod",
          planFile: "saved.tfplan",
          selection: selected,
          spawnShow: () => tool,
          now: () => new Date("2026-08-12T10:11:12Z"),
        },
      ),
      (error: unknown) =>
        error instanceof SafeError && error.code === "transport_aborted",
    );
    assert.deepEqual(tool.signals, ["SIGTERM"]);
    // Let the tool's remaining output and any stray promise settle.
    await delay(150);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

void test("still escalates to SIGKILL after the capture gives up on a tool that ignores SIGTERM", async () => {
  const destination = new MemoryDestination();
  destination.on("data", () => {
    if (destination.body().length > 1024) destination.destroy();
  });
  const tool = liveShowProcess([randomBytes(300 * 1024)], {
    ignore: ["SIGTERM"],
  });
  await assert.rejects(
    writeCapture(
      destination,
      "escalation-boundary",
      new AbortController().signal,
      {
        start,
        evidenceKind: "plan",
        workingDirectoryAbsolute: "/workspace/terraform/prod",
        planFile: "saved.tfplan",
        selection: selected,
        spawnShow: () => tool,
        now: () => new Date("2026-08-12T10:11:12Z"),
      },
    ),
    (error: unknown) =>
      error instanceof SafeError && error.code === "transport_aborted",
  );
  assert.deepEqual(tool.signals, ["SIGTERM"]);
  await delay(1200);
  assert.deepEqual(tool.signals, ["SIGTERM", "SIGKILL"]);
});

void test("times out and kills Terraform show before failed completion", async () => {
  const destination = new MemoryDestination();
  const stdout = new Readable({ read() {} });
  let resolveCompletion:
    | ((value: { exitCode: number; signal: NodeJS.Signals | null }) => void)
    | undefined;
  const completion = new Promise<{
    exitCode: number;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    resolveCompletion = resolve;
  });
  let killed = false;
  const result = await writeCapture(
    destination,
    "timeout-boundary",
    new AbortController().signal,
    {
      start,
      evidenceKind: "plan",
      workingDirectoryAbsolute: "/workspace/terraform/prod",
      planFile: "saved.tfplan",
      selection: selected,
      spawnShow: () => ({
        stdout,
        stderr: Readable.from([]),
        completion,
        kill: () => {
          killed = true;
          stdout.push(null);
          resolveCompletion?.({ exitCode: 143, signal: "SIGTERM" });
        },
      }),
      now: () => new Date("2026-08-12T10:11:12Z"),
      limits: { captureTimeoutMs: 10 },
    },
  );
  destination.end();
  assert.equal(killed, true);
  assert.equal(result.diagnosticCode, "terraform_show_timeout");
  assert.equal(
    bodyParts(destination.body(), "timeout-boundary").completion.capture_status,
    "failed",
  );
});

void test("kills capture and preserves transport ambiguity on disconnect", async () => {
  const destination = new MemoryDestination();
  const controller = new AbortController();
  const tool = liveShowProcess([Buffer.alloc(1024, "x")]);
  setTimeout(() => {
    controller.abort();
  }, 20);
  await assert.rejects(
    writeCapture(destination, "abort-boundary", controller.signal, {
      start,
      evidenceKind: "plan",
      workingDirectoryAbsolute: "/workspace/terraform/prod",
      planFile: "saved.tfplan",
      selection: selected,
      spawnShow: () => tool,
      now: () => new Date("2026-08-12T10:11:12Z"),
    }),
    (error: unknown) =>
      error instanceof SafeError && error.code === "transport_aborted",
  );
  assert.deepEqual(tool.signals, ["SIGTERM"]);
  destination.end();
  const serialized = destination.body().toString("latin1");
  assert.equal(serialized.includes('name="completion"'), false);
});

const terraform = { tool: "terraform", path: "/usr/bin/terraform" } as const;

void test("workspace discovery encodes only protocol-visible selector forms", async () => {
  const runner =
    (stdout: string, exitCode = 0): CommandRunner =>
    async (executable, args, options) => {
      assert.equal(executable, "/usr/bin/terraform");
      assert.deepEqual(args, ["workspace", "show"]);
      assert.equal(options.name, "terraform");
      return { exitCode, stdout, stderrBytes: 0, stderrTruncated: false };
    };
  assert.deepEqual(
    await discoverWorkspace(
      runner("prod"),
      "/cwd",
      "plan",
      undefined,
      terraform,
    ),
    {
      instance: "prod",
      terraformWorkspace: "prod",
      selector: "prod",
      captureAllowed: true,
    },
  );
  assert.deepEqual(
    await discoverWorkspace(
      runner("default"),
      "/cwd",
      "state",
      undefined,
      terraform,
    ),
    {
      terraformWorkspace: "default",
      selector: "default",
      captureAllowed: true,
    },
  );
  assert.deepEqual(
    await discoverWorkspace(
      runner("", 1),
      "/cwd",
      "state",
      undefined,
      terraform,
    ),
    {
      selector: "",
      captureAllowed: false,
      diagnosticCode: "target_unknown",
    },
  );
});

void test("an explicit instance needs no workspace discovery", async () => {
  const runner: CommandRunner = () => {
    throw new Error("workspace show must not run");
  };
  assert.deepEqual(
    await discoverWorkspace(runner, "/cwd", "plan", "prod", terraform),
    { instance: "prod", selector: "prod", captureAllowed: true },
  );
});

void test("unknown plan target still captures with a safe diagnostic", async () => {
  const destination = new MemoryDestination();
  const result = await writeCapture(
    destination,
    "target-unknown-boundary",
    new AbortController().signal,
    {
      start: startWithSelectorShape("unknown"),
      evidenceKind: "plan",
      workingDirectoryAbsolute: "/workspace/terraform/prod",
      planFile: "saved.tfplan",
      selection: {
        selector: "",
        captureAllowed: true,
        diagnosticCode: "target_unknown",
      },
      spawnShow: () => showProcess(['{"format_version":"1.2"}']),
      now: () => new Date("2026-08-12T10:11:12Z"),
    },
  );
  destination.end();
  assert.equal(result.captureStatus, "succeeded");
  assert.equal(
    bodyParts(destination.body(), "target-unknown-boundary").completion
      .capture_diagnostic_code,
    undefined,
  );
  assert.equal(result.diagnosticCode, "target_unknown");
});

void test("reports an OpenTofu that can't start in Chamber's code", async () => {
  const runner: CommandRunner = async (executable) => {
    assert.equal(executable, "/opt/bin/tofu");
    throw new SafeError("tofu_unavailable", "unavailable");
  };
  assert.deepEqual(
    await discoverWorkspace(runner, "/cwd", "plan", undefined, {
      tool: "tofu",
      path: "/opt/bin/tofu",
    }),
    {
      selector: "",
      captureAllowed: true,
      diagnosticCode: "terraform_unavailable",
    },
  );
});

void test("reports a tool that isn't installed without starting anything", async () => {
  const runner: CommandRunner = () => {
    throw new Error("nothing may be started by name");
  };
  assert.deepEqual(
    await discoverWorkspace(runner, "/cwd", "state", undefined, {
      tool: "terraform",
    }),
    {
      selector: "",
      captureAllowed: false,
      diagnosticCode: "terraform_unavailable",
    },
  );
});

void test("reports a tool that can't be started in the failed completion", async () => {
  const destination = new MemoryDestination();
  const result = await writeCapture(
    destination,
    "unavailable-boundary",
    new AbortController().signal,
    {
      start,
      evidenceKind: "plan",
      workingDirectoryAbsolute: "/workspace/terraform/prod",
      planFile: "saved.tfplan",
      selection: selected,
      spawnShow: () => {
        throw new SafeError("terraform_unavailable", "unavailable");
      },
      now: () => new Date("2026-08-12T10:11:12Z"),
    },
  );
  destination.end();
  assert.equal(result.diagnosticCode, "terraform_unavailable");
  assert.equal(
    bodyParts(destination.body(), "unavailable-boundary").completion
      .capture_diagnostic_code,
    "terraform_unavailable",
  );
});
