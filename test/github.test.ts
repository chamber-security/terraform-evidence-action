import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { SafeError } from "../src/errors";
import {
  decodeStableOIDCClaims,
  deriveIdempotencyKey,
  readPullRequestContext,
} from "../src/github";
import { fakeJWT } from "./helpers";

const claims = {
  repository_id: "123456789",
  run_id: "987654321",
  run_attempt: "2",
  check_run_id: "555555",
};

void test("derives the frozen server-recomputable idempotency test vector", () => {
  const parsed = decodeStableOIDCClaims(fakeJWT(claims));
  assert.deepEqual(parsed, {
    repositoryID: "123456789",
    runID: "987654321",
    runAttempt: "2",
    checkRunID: "555555",
  });
  assert.equal(
    JSON.stringify([
      "123456789",
      "987654321",
      "2",
      "555555",
      "018f47a1-91e4-7cc5-91fe-2f5f5d7a9d10",
      "plan",
      "terraform/prod",
      "prod",
    ]),
    '["123456789","987654321","2","555555","018f47a1-91e4-7cc5-91fe-2f5f5d7a9d10","plan","terraform/prod","prod"]',
  );
  assert.equal(
    deriveIdempotencyKey(parsed, {
      submissionID: "018f47a1-91e4-7cc5-91fe-2f5f5d7a9d10",
      evidenceKind: "plan",
      workingDirectory: "terraform/prod",
      selector: "prod",
    }),
    "sha256=e8493bb4610c15c987d761986e3f61edb464a9e06f5f78e2b9280bc06bbea17a",
  );
});

void test("keeps the key stable across fresh tokens", () => {
  const left = decodeStableOIDCClaims(fakeJWT({ ...claims, jti: "one" }));
  const right = decodeStableOIDCClaims(fakeJWT({ ...claims, jti: "two" }));
  const material = {
    submissionID: "018f5f36-88df-7a95-9e42-2bc2f09da610",
    evidenceKind: "state" as const,
    workingDirectory: ".",
    selector: "default",
  };
  assert.equal(
    deriveIdempotencyKey(left, material),
    deriveIdempotencyKey(right, material),
  );
});

const head = "0123456789abcdef0123456789abcdef01234567";
const base = "fedcba9876543210fedcba9876543210fedcba98";

async function eventFile(
  t: test.TestContext,
  contents: string,
): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "chamber-event-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "event.json");
  await writeFile(file, contents);
  return file;
}

const pullRequestPayload = JSON.stringify({
  number: 42,
  pull_request: { number: 42, head: { sha: head }, base: { sha: base } },
});

void test("names the pull request of a pull_request or pull_request_target run", async (t) => {
  const file = await eventFile(t, pullRequestPayload);
  for (const event of ["pull_request", "pull_request_target"]) {
    assert.deepEqual(await readPullRequestContext(file, event), {
      pullRequestNumber: 42,
      pullRequestHeadSHA: head,
      pullRequestBaseSHA: base,
    });
  }
});

void test("names no pull request for a review run, whose token can't prove one", async (t) => {
  const file = await eventFile(t, pullRequestPayload);
  for (const event of [
    "pull_request_review",
    "pull_request_review_comment",
    "push",
    "workflow_dispatch",
    "merge_group",
  ]) {
    assert.deepEqual(await readPullRequestContext(file, event), {}, event);
  }
  assert.deepEqual(await readPullRequestContext(file, undefined), {});
});

void test("doesn't read another event's payload, however large", async (t) => {
  const file = await eventFile(t, "x".repeat(2 * 1024 * 1024));
  assert.deepEqual(await readPullRequestContext(file, "push"), {});
  await assert.rejects(
    readPullRequestContext(file, "pull_request"),
    (error: unknown) =>
      error instanceof SafeError && error.code === "github_event_invalid",
  );
});
