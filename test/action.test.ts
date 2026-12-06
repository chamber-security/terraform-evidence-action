import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { createServer, type ClientRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { executeAction, runAction } from "../src/action";
import type { CommandRunner } from "../src/command";
import {
  submitWithFreshOIDC,
  type SubmitRequest,
  type Submission,
} from "../src/transport";
import {
  FakeCore,
  MemoryDestination,
  fakeJWT,
  liveShowProcess,
  showProcess,
} from "./helpers";

const checkoutSHA = "0123456789abcdef0123456789abcdef01234567";
const githubSHA = "89abcdef0123456789abcdef0123456789abcdef";
const receipt = Buffer.from(
  JSON.stringify({
    data: {
      invocation_id: "c7e7e9ef-a483-4a0c-b7e2-4f130d8a47ab",
      evidence_kind: "plan",
      status: "accepted",
      revision_id: "84d8e2eb-7880-41ad-a153-582988136c18",
      analysis_status: "pending_snapshot",
      diagnostics: [],
    },
  }),
);

const endpoint =
  "https://chamber.example.test/integrations/github-actions/terraform-evidence";

// A checkout with a bin directory holding git and the named tools, for PATH.
async function workspace(tools: readonly string[] = []): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "chamber-action-"));
  await mkdir(path.join(root, "terraform", "prod"), { recursive: true });
  await writeFile(path.join(root, "terraform", "prod", "saved.tfplan"), "plan");
  await mkdir(path.join(root, "bin"));
  for (const name of ["git", ...tools]) {
    await writeFile(path.join(root, "bin", name), "#!/bin/sh\n");
    await chmod(path.join(root, "bin", name), 0o755);
  }
  return root;
}

function commandRunner(root: string, tool = "terraform"): CommandRunner {
  return async (executable, args, options) => {
    if (executable === path.join(root, "bin", "git")) {
      assert.deepEqual(args, ["rev-parse", "HEAD"]);
      // git gets no OIDC request token or cloud credentials.
      assert.deepEqual(Object.keys(options.env ?? {}).sort(), ["PATH"]);
      return {
        exitCode: 0,
        stdout: checkoutSHA,
        stderrBytes: 0,
        stderrTruncated: false,
      };
    }
    assert.equal(executable, path.join(root, "bin", tool));
    assert.deepEqual(args, ["workspace", "show"]);
    return {
      exitCode: 0,
      stdout: "prod",
      stderrBytes: 0,
      stderrTruncated: false,
    };
  };
}

void test("builds exact explicit StartV1 and requests exact OIDC audience", async () => {
  const root = await workspace();
  const token = fakeJWT({
    repository_id: "123456789",
    run_id: "987654321",
    run_attempt: "2",
    check_run_id: "555555",
    jti: "action-test-jti",
  });
  const core = new FakeCore(
    {
      evidence: "plan",
      "working-directory": "terraform/prod",
      "plan-file": "saved.tfplan",
      instance: "prod",
      "failure-mode": "warn",
      endpoint,
    },
    [token],
  );
  let submitted: SubmitRequest<unknown> | undefined;
  let submittedBody = "";
  const execution = await executeAction({
    core,
    env: {
      GITHUB_WORKSPACE: root,
      GITHUB_SHA: githubSHA,
      GITHUB_JOB: "terraform-plan-prod",
      PATH: path.join(root, "bin"),
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
    },
    runCommand: commandRunner(root),
    spawnShow: () => showProcess(['{"format_version":"1.2"}']),
    now: () => new Date("2026-08-12T10:11:12Z"),
    newSubmissionID: () => "018f47a1-91e4-7cc5-91fe-2f5f5d7a9d10",
    submit: async (request) => {
      submitted = request;
      assert.equal(request.start.capture_status, "pending");
      assert.equal(
        request.start.capture_started_at,
        "2026-08-12T10:11:12.000Z",
      );
      // Neither tool is on this PATH, so the Action doesn't claim one.
      assert.equal("tool" in request.start, false);
      const freshToken = await request.getOIDCToken();
      assert.equal(freshToken, token);
      const destination = new MemoryDestination();
      const capture = await request.writeBody(
        destination as unknown as ClientRequest,
        "action-test-boundary",
        new AbortController().signal,
        request.start,
      );
      destination.end();
      submittedBody = destination.body().toString("latin1");
      return {
        response: { statusCode: 202, headers: {}, body: receipt },
        capture,
        attempts: 1,
        idempotencyKey:
          "sha256=e8493bb4610c15c987d761986e3f61edb464a9e06f5f78e2b9280bc06bbea17a",
      };
    },
  });
  assert.equal(execution.receipt.status, "accepted");
  assert.equal(submitted?.material.selector, "prod");
  assert.match(submittedBody, /"instance":"prod"/u);
  assert.doesNotMatch(submittedBody, /"terraform_workspace"/u);
  assert.deepEqual(core.secrets, [token]);
  assert.deepEqual(core.audiences, [
    "https://api.chambersecurity.io/terraform-evidence",
  ]);
});

void test("warn mode never changes Terraform outcome or logs secrets", async () => {
  const canary = "SECRET_TOKEN_EVIDENCE_STDERR_CANARY";
  const core = new FakeCore({
    evidence: "bad",
    "failure-mode": "warn",
    instance: canary,
  });
  await runAction({ core, env: {} });
  assert.equal(core.failures.length, 0);
  assert.equal(core.outputs.get("status"), "action_failed");
  assert.equal(core.logs.join("\n").includes(canary), false);
});

void test("error mode fails the Action with a safe message", async () => {
  const core = new FakeCore({
    evidence: "state",
    "failure-mode": "error",
    "apply-outcome": "skipped",
  });
  await runAction({ core, env: {} });
  assert.deepEqual(core.failures, [
    "State evidence requires apply-outcome set to success, failure, or cancelled; skipped is not accepted.",
  ]);
});

void test("invalid failure mode fails closed", async () => {
  const core = new FakeCore({
    evidence: "state",
    "failure-mode": "erorr",
    "apply-outcome": "success",
    production: "false",
  });
  await runAction({ core, env: {} });
  assert.deepEqual(core.failures, [
    "The failure-mode input must be warn or error.",
  ]);
  assert.equal(core.outputs.get("status"), "action_failed");
});

for (const production of [true, false]) {
  void test(`streams explicit production=${production} with state evidence`, async () => {
    const root = await workspace();
    const token = fakeJWT({
      repository_id: "123456789",
      run_id: "987654321",
      run_attempt: "2",
      check_run_id: "555555",
      jti: "action-test-jti",
    });
    const core = new FakeCore(
      {
        evidence: "state",
        production: String(production),
        "apply-outcome": "success",
        "working-directory": "terraform/prod",
        instance: "prod",
        "failure-mode": "warn",
        endpoint,
      },
      [token],
    );
    let submitted: SubmitRequest<unknown> | undefined;
    let submittedBody = "";
    const execution = await executeAction({
      core,
      env: {
        GITHUB_WORKSPACE: root,
        GITHUB_SHA: githubSHA,
        GITHUB_JOB: "terraform-plan-prod",
        PATH: path.join(root, "bin"),
      },
      runCommand: commandRunner(root),
      spawnShow: () => showProcess(['{"format_version":"1.2"}']),
      now: () => new Date("2026-08-12T10:11:12Z"),
      newSubmissionID: () => "018f47a1-91e4-7cc5-91fe-2f5f5d7a9d10",
      submit: async (request) => {
        submitted = request;
        assert.equal(request.start.capture_status, "pending");
        assert.equal(request.start.production, production);
        assert.equal(
          request.start.capture_started_at,
          "2026-08-12T10:11:12.000Z",
        );
        const freshToken = await request.getOIDCToken();
        assert.equal(freshToken, token);
        const destination = new MemoryDestination();
        const capture = await request.writeBody(
          destination as unknown as ClientRequest,
          "action-test-boundary",
          new AbortController().signal,
          request.start,
        );
        destination.end();
        submittedBody = destination.body().toString("latin1");
        return {
          response: {
            statusCode: 202,
            headers: {},
            body: Buffer.from(
              receipt
                .toString()
                .replace('"evidence_kind":"plan"', '"evidence_kind":"state"'),
            ),
          },
          capture,
          attempts: 1,
          idempotencyKey:
            "sha256=e8493bb4610c15c987d761986e3f61edb464a9e06f5f78e2b9280bc06bbea17a",
        };
      },
    });
    assert.equal(execution.receipt.status, "accepted");
    assert.match(submittedBody, new RegExp(`"production":${production}`));
    assert.equal(submitted?.material.selector, "prod");
    assert.match(submittedBody, /"instance":"prod"/u);
    assert.doesNotMatch(submittedBody, /"terraform_workspace"/u);
    assert.deepEqual(core.secrets, [token]);
    assert.deepEqual(core.audiences, [
      "https://api.chambersecurity.io/terraform-evidence",
    ]);
  });
}

void test("runs and reports the tool the input names", async () => {
  const root = await workspace(["tofu"]);
  const token = fakeJWT({
    repository_id: "123456789",
    run_id: "987654321",
    run_attempt: "2",
    check_run_id: "555555",
    jti: "action-test-jti",
  });
  const core = new FakeCore(
    {
      evidence: "plan",
      "working-directory": "terraform/prod",
      "plan-file": "saved.tfplan",
      tool: "tofu",
      endpoint,
    },
    [token],
  );
  let submittedBody = "";
  const execution = await executeAction({
    core,
    env: {
      GITHUB_WORKSPACE: root,
      GITHUB_SHA: githubSHA,
      PATH: path.join(root, "bin"),
    },
    runCommand: commandRunner(root, "tofu"),
    spawnShow: () => showProcess(['{"format_version":"1.2"}']),
    now: () => new Date("2026-08-12T10:11:12Z"),
    newSubmissionID: () => "018f47a1-91e4-7cc5-91fe-2f5f5d7a9d10",
    submit: async (request) => {
      assert.equal(request.start.tool, "tofu");
      const destination = new MemoryDestination();
      const capture = await request.writeBody(
        destination as unknown as ClientRequest,
        "action-test-boundary",
        new AbortController().signal,
        request.start,
      );
      destination.end();
      submittedBody = destination.body().toString("latin1");
      return {
        response: { statusCode: 202, headers: {}, body: receipt },
        capture,
        attempts: 1,
        idempotencyKey:
          "sha256=e8493bb4610c15c987d761986e3f61edb464a9e06f5f78e2b9280bc06bbea17a",
      };
    },
  });
  assert.equal(execution.tool, "tofu");
  assert.match(submittedBody, /"tool":"tofu"/u);
});

void test("asks for the tool input when terraform and tofu are both installed", async () => {
  const root = await workspace(["terraform", "tofu"]);
  const bin = path.join(root, "bin");
  const core = new FakeCore({
    evidence: "plan",
    "plan-file": "saved.tfplan",
    "working-directory": "terraform/prod",
    "failure-mode": "error",
  });
  await runAction({
    core,
    env: { GITHUB_WORKSPACE: root, GITHUB_SHA: githubSHA, PATH: bin },
    runCommand: commandRunner(root),
    submit: () => {
      throw new Error("nothing is submitted");
    },
  });
  assert.equal(core.outputs.get("status"), "action_failed");
  assert.deepEqual(core.failures, [
    "Both terraform and tofu are installed; set the tool input to the one that ran this root.",
  ]);
});

const oidcToken = (jti: string): string =>
  fakeJWT({
    repository_id: "123456789",
    run_id: "987654321",
    run_attempt: "2",
    check_run_id: "555555",
    jti,
  });

// Runs the Action against a canned response, capturing through writeBody as
// the transport would.
async function runWithResponse(options: {
  inputs: Record<string, string>;
  tools?: readonly string[];
  env?: NodeJS.ProcessEnv;
  statusCode: number;
  body: unknown;
}): Promise<{ core: FakeCore; body: string }> {
  const root = await workspace(options.tools ?? []);
  const core = new FakeCore(
    {
      evidence: "plan",
      "working-directory": "terraform/prod",
      "plan-file": "saved.tfplan",
      instance: "prod",
      endpoint,
      ...options.inputs,
    },
    [oidcToken("one")],
  );
  let body = "";
  await runAction({
    core,
    env: {
      GITHUB_WORKSPACE: root,
      GITHUB_SHA: githubSHA,
      PATH: path.join(root, "bin"),
      ...options.env,
    },
    runCommand: commandRunner(root, options.inputs.tool ?? "terraform"),
    spawnShow: () => showProcess(['{"format_version":"1.2"}']),
    submit: async <TCapture>(
      request: SubmitRequest<TCapture>,
    ): Promise<Submission<TCapture>> => {
      const destination = new MemoryDestination();
      const capture = await request.writeBody(
        destination as unknown as ClientRequest,
        "action-test-boundary",
        new AbortController().signal,
        request.start,
      );
      destination.end();
      body = destination.body().toString("latin1");
      return {
        response: {
          statusCode: options.statusCode,
          headers: {},
          body: Buffer.from(JSON.stringify(options.body)),
        },
        capture,
        attempts: 1,
        idempotencyKey: "sha256=" + "0".repeat(64),
      };
    },
  });
  return { core, body };
}

const acceptedState = (extra: Record<string, unknown>) => ({
  data: {
    invocation_id: "c7e7e9ef-a483-4a0c-b7e2-4f130d8a47ab",
    evidence_kind: "state",
    status: "accepted",
    revision_id: "84d8e2eb-7880-41ad-a153-582988136c18",
    analysis_status: "pending_snapshot",
    diagnostics: [],
    ...extra,
  },
});

const stateInputs = {
  evidence: "state",
  "plan-file": "",
  "apply-outcome": "success",
  production: "true",
};

void test("outputs the scan Chamber started as scan-id, and as the deprecated assessment-id", async () => {
  const scan = "0d1c9a52-8a5d-4b2e-9a43-6a3f4f0c2b11";
  const { core } = await runWithResponse({
    inputs: stateInputs,
    statusCode: 202,
    body: acceptedState({ scan_id: scan }),
  });
  assert.equal(core.outputs.get("status"), "accepted");
  assert.equal(core.outputs.get("scan-id"), scan);
  assert.equal(core.outputs.get("assessment-id"), scan);
  const { core: none } = await runWithResponse({
    inputs: stateInputs,
    statusCode: 202,
    body: acceptedState({}),
  });
  assert.equal(none.outputs.get("scan-id"), "");
  assert.equal(none.outputs.get("assessment-id"), "");
});

void test("warns when evidence goes anywhere but Chamber's default endpoint", async () => {
  const { core } = await runWithResponse({
    inputs: {},
    statusCode: 202,
    body: JSON.parse(receipt.toString()) as unknown,
  });
  assert.ok(
    core.logs.some(
      (line) =>
        line.startsWith("warning:") && line.includes("chamber.example.test"),
    ),
    core.logs.join("\n"),
  );
  const { core: production } = await runWithResponse({
    inputs: { endpoint: "" },
    statusCode: 202,
    body: JSON.parse(receipt.toString()) as unknown,
  });
  assert.equal(
    production.logs.some((line) => line.startsWith("warning:")),
    false,
    production.logs.join("\n"),
  );
});

void test("a diagnostic code named like an object property gets the generic message", async () => {
  const { core } = await runWithResponse({
    inputs: {},
    statusCode: 202,
    body: {
      data: {
        ...(JSON.parse(receipt.toString()) as { data: object }).data,
        diagnostics: [
          { code: "constructor", severity: "warning", message: "server text" },
        ],
      },
    },
  });
  assert.ok(
    core.logs.includes("warning:Chamber reported diagnostic constructor."),
    core.logs.join("\n"),
  );
});

void test("names OpenTofu in the diagnostics of a rejection", async () => {
  const { core } = await runWithResponse({
    inputs: { tool: "tofu" },
    tools: ["tofu"],
    statusCode: 422,
    body: {
      error: {
        code: "terraform_evidence_invalid",
        details: {
          status: "evidence_rejected",
          diagnostics: [
            {
              code: "terraform_show_failed",
              severity: "error",
              message: "server text",
            },
          ],
        },
      },
    },
  });
  assert.equal(core.outputs.get("status"), "evidence_rejected");
  assert.ok(
    core.logs.some((line) => line.startsWith("error:OpenTofu show failed")),
    core.logs.join("\n"),
  );
});

void test("sends pull request metadata only from pull_request and pull_request_target runs", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chamber-event-"));
  const eventPath = path.join(root, "event.json");
  await writeFile(
    eventPath,
    JSON.stringify({
      number: 42,
      pull_request: {
        number: 42,
        head: { sha: checkoutSHA },
        base: { sha: githubSHA },
      },
    }),
  );
  for (const [event, claimed] of [
    ["pull_request", true],
    ["pull_request_target", true],
    ["pull_request_review", false],
    ["pull_request_review_comment", false],
  ] as const) {
    const { body } = await runWithResponse({
      inputs: stateInputs,
      env: { GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: eventPath },
      statusCode: 202,
      body: acceptedState({}),
    });
    assert.equal(body.includes('"pull_request_number":42'), claimed, event);
    assert.equal(body.includes('"pull_request_head_sha"'), claimed, event);
  }
});

async function listen(server: Server): Promise<URL> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("no address");
  return new URL(`http://127.0.0.1:${String(address.port)}/evidence`);
}

void test("an early rejection mid-stream stops the tool and leaves warn mode's job passing", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  const grant = `v1.${Buffer.from("{}").toString("base64url")}.${"a".repeat(43)}`;
  const server = createServer((request, response) => {
    if (request.url === "/evidence/preflight") {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            data: {
              grant,
              start_digest: `sha256=${"0".repeat(64)}`,
              expires_at: "2026-08-13T08:02:00Z",
            },
          }),
        );
      });
      return;
    }
    // Chamber refuses as soon as the upload's first bytes arrive.
    request.once("data", () => {
      response.writeHead(403, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            code: "github_actions_repository_not_admitted",
            details: { status: "rejected" },
          },
        }),
      );
    });
  });
  const local = await listen(server);
  const root = await workspace(["terraform"]);
  const tool = liveShowProcess(
    [randomBytes(300 * 1024), randomBytes(300 * 1024)],
    { delayMs: 100 },
  );
  const core = new FakeCore(
    {
      evidence: "plan",
      "working-directory": "terraform/prod",
      "plan-file": "saved.tfplan",
      instance: "prod",
      "failure-mode": "warn",
    },
    [oidcToken("preflight"), oidcToken("upload")],
  );
  try {
    await runAction({
      core,
      env: {
        GITHUB_WORKSPACE: root,
        GITHUB_SHA: githubSHA,
        PATH: path.join(root, "bin"),
      },
      runCommand: commandRunner(root),
      spawnShow: () => tool,
      submit: async (request) =>
        await submitWithFreshOIDC({ ...request, endpoint: local }),
    });
    assert.deepEqual(core.failures, []);
    assert.equal(core.outputs.get("status"), "rejected");
    assert.deepEqual(tool.signals, ["SIGTERM"]);
    await delay(300);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});
