import assert from "node:assert/strict";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
} from "node:http";
import test from "node:test";

import { AmbiguousTransportError, SafeError } from "../src/errors";
import { writeWithBackpressure } from "../src/multipart";
import { submitWithFreshOIDC } from "../src/transport";
import type { StartV1 } from "../src/types";
import { fakeJWT } from "./helpers";

const material = {
  submissionID: "018f47a1-91e4-7cc5-91fe-2f5f5d7a9d10",
  evidenceKind: "plan" as const,
  workingDirectory: "terraform/prod",
  selector: "prod",
};

const start: StartV1 = {
  schema_version: 1,
  submission_id: material.submissionID,
  evidence_kind: "plan",
  working_directory: material.workingDirectory,
  instance: "prod",
  checkout_sha: "0123456789abcdef0123456789abcdef01234567",
  github_sha: "0123456789abcdef0123456789abcdef01234567",
  capture_started_at: "2026-08-13T08:00:00.000Z",
  capture_status: "pending",
  reported_plan_outcome: "success",
  action_version: "1.0.2",
};

const startDigest =
  "sha256=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const grantPayload = Buffer.from(
  JSON.stringify({
    admitted_at: "2026-08-13T08:00:00Z",
    ordinal: 41,
    expires_at: "2026-08-13T08:02:00Z",
  }),
).toString("base64url");
const grant = `v1.${grantPayload}.${"a".repeat(43)}`;

function grantResponse(): string {
  return JSON.stringify({
    data: {
      grant,
      start_digest: startDigest,
      expires_at: "2026-08-13T08:02:00Z",
    },
  });
}

function token(jti: string): string {
  return fakeJWT({
    repository_id: "123456789",
    run_id: "987654321",
    run_attempt: "2",
    check_run_id: "555555",
    jti,
  });
}

async function listen(server: Server): Promise<URL> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("no address");
  return new URL(`http://127.0.0.1:${address.port}/evidence`);
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    }),
  );
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf8");
}

void test("completes authenticated metadata preflight before starting Terraform body", async () => {
  const events: string[] = [];
  const authorizations: string[] = [];
  let uploadBody = "";
  const server = createServer((request, response) => {
    authorizations.push(request.headers.authorization ?? "");
    if (request.url === "/evidence/preflight") {
      events.push("server_preflight");
      void readBody(request).then((body) => {
        assert.deepEqual(JSON.parse(body), start);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(grantResponse());
      });
      return;
    }
    assert.equal(request.url, "/evidence");
    assert.equal(request.headers.expect, undefined);
    assert.equal(request.headers["x-chamber-evidence-grant"], grant);
    assert.equal(request.headers["x-chamber-start-digest"], startDigest);
    events.push("server_upload_headers");
    request.on("data", (chunk: Buffer) => {
      uploadBody += chunk.toString("utf8");
    });
    request.on("end", () => {
      events.push("server_upload_body");
      response.writeHead(202, { "content-type": "application/json" });
      response.end('{"data":{"ok":true}}');
    });
  });
  const endpoint = await listen(server);
  const tokens = [token("preflight"), token("upload")];
  const protectedValues: string[] = [];
  try {
    const result = await submitWithFreshOIDC({
      endpoint,
      start,
      material,
      now: () => new Date(start.capture_started_at),
      getOIDCToken: async () => tokens.shift() ?? "",
      protectSecret: (value) => protectedValues.push(value),
      writeBody: async (request, _boundary, signal) => {
        events.push("client_upload_body");
        await writeWithBackpressure(request, "streamed-body", signal);
        return "captured";
      },
      limits: { preflightTimeoutMs: 5000, requestTimeoutMs: 5000 },
    });
    assert.equal(result.response.statusCode, 202);
    assert.equal(result.capture, "captured");
    assert.equal(uploadBody, "streamed-body");
    assert.deepEqual(events, [
      "server_preflight",
      "client_upload_body",
      "server_upload_headers",
      "server_upload_body",
    ]);
    assert.equal(new Set(authorizations).size, 2);
    assert.deepEqual(protectedValues, [grant]);
  } finally {
    await close(server);
  }
});

void test("retries only the safe preflight with fresh tokens before capture", async () => {
  let preflights = 0;
  let uploads = 0;
  const preflightStarts: StartV1[] = [];
  const server = createServer((request, response) => {
    if (request.url === "/evidence/preflight") {
      preflights += 1;
      void readBody(request).then((body) => {
        preflightStarts.push(JSON.parse(body) as StartV1);
        if (preflights === 1) {
          request.socket.destroy();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(grantResponse());
      });
      return;
    }
    uploads += 1;
    request.resume();
    request.on("end", () => {
      response.writeHead(202, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  const endpoint = await listen(server);
  const tokens = [token("first"), token("second"), token("third")];
  const attemptTimes = [
    new Date("2026-08-13T08:00:00Z"),
    new Date("2026-08-13T08:01:01Z"),
  ];
  let bodyCalls = 0;
  let authorizedStart: StartV1 | undefined;
  try {
    const result = await submitWithFreshOIDC({
      endpoint,
      start,
      material,
      getOIDCToken: async () => tokens.shift() ?? "",
      now: () => attemptTimes.shift() ?? new Date("2026-08-13T08:01:01Z"),
      writeBody: async (request, _boundary, signal, successfulStart) => {
        bodyCalls += 1;
        authorizedStart = successfulStart;
        await writeWithBackpressure(request, "body", signal);
        return undefined;
      },
      sleep: async () => undefined,
      limits: {
        retryAttempts: 2,
        preflightTimeoutMs: 5000,
        requestTimeoutMs: 5000,
      },
    });
    assert.equal(result.attempts, 2);
    assert.equal(preflights, 2);
    assert.equal(uploads, 1);
    assert.equal(bodyCalls, 1);
    assert.equal(tokens.length, 0);
    assert.deepEqual(
      preflightStarts.map((value) => value.capture_started_at),
      ["2026-08-13T08:00:00.000Z", "2026-08-13T08:01:01.000Z"],
    );
    assert.equal(
      authorizedStart?.capture_started_at,
      "2026-08-13T08:01:01.000Z",
    );
  } finally {
    await close(server);
  }
});

void test("fails closed when GitHub reissues the preflight token for upload", async () => {
  let uploads = 0;
  const server = createServer((request, response) => {
    if (request.url === "/evidence/preflight") {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(grantResponse());
      });
      return;
    }
    uploads += 1;
    response.end();
  });
  const endpoint = await listen(server);
  try {
    await assert.rejects(
      submitWithFreshOIDC({
        endpoint,
        start,
        material,
        getOIDCToken: async () => token("same-jti"),
        writeBody: async () => undefined,
      }),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "oidc_token_reused",
    );
    assert.equal(uploads, 0);
  } finally {
    await close(server);
  }
});

void test("reports ambiguity and never retries after upload body starts", async () => {
  let preflights = 0;
  let uploads = 0;
  const server = createServer((request, response) => {
    if (request.url === "/evidence/preflight") {
      preflights += 1;
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(grantResponse());
      });
      return;
    }
    uploads += 1;
    request.once("data", () => request.socket.destroy());
  });
  const endpoint = await listen(server);
  let tokenCalls = 0;
  try {
    await assert.rejects(
      submitWithFreshOIDC({
        endpoint,
        start,
        material,
        getOIDCToken: async () => {
          tokenCalls += 1;
          return token(String(tokenCalls));
        },
        writeBody: async (request, _boundary, signal) => {
          await writeWithBackpressure(
            request,
            Buffer.alloc(32 * 1024, "x"),
            signal,
          );
          return undefined;
        },
        sleep: async () => undefined,
        limits: {
          retryAttempts: 3,
          preflightTimeoutMs: 5000,
          requestTimeoutMs: 5000,
        },
      }),
      AmbiguousTransportError,
    );
    assert.equal(preflights, 1);
    assert.equal(uploads, 1);
    assert.equal(tokenCalls, 2);
  } finally {
    await close(server);
  }
});

void test("returns a preflight rejection without starting Terraform or fetching an upload token", async () => {
  const server = createServer((request, response) => {
    assert.equal(request.url, "/evidence/preflight");
    request.resume();
    request.on("end", () => {
      response.writeHead(403, { "content-type": "application/json" });
      response.end('{"code":"github_actions_repository_not_admitted"}');
    });
  });
  const endpoint = await listen(server);
  let tokenCalls = 0;
  let bodyCalls = 0;
  try {
    const result = await submitWithFreshOIDC({
      endpoint,
      start,
      material,
      getOIDCToken: async () => {
        tokenCalls += 1;
        return token(String(tokenCalls));
      },
      writeBody: async () => {
        bodyCalls += 1;
        return undefined;
      },
    });
    assert.equal(result.response.statusCode, 403);
    assert.equal(tokenCalls, 1);
    assert.equal(bodyCalls, 0);
  } finally {
    await close(server);
  }
});

void test("retries a preflight whose response body is cut off", async () => {
  let preflights = 0;
  const server = createServer((request, response) => {
    if (request.url === "/evidence/preflight") {
      preflights += 1;
      void readBody(request).then(() => {
        if (preflights === 1) {
          response.writeHead(200, {
            "content-type": "application/json",
            "content-length": "4096",
          });
          response.write('{"data":');
          setTimeout(() => request.socket.destroy(), 10);
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(grantResponse());
      });
      return;
    }
    request.resume();
    request.on("end", () => {
      response.writeHead(202, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  const endpoint = await listen(server);
  const tokens = [token("first"), token("second"), token("third")];
  try {
    const result = await submitWithFreshOIDC({
      endpoint,
      start,
      material,
      getOIDCToken: async () => tokens.shift() ?? "",
      writeBody: async (request, _boundary, signal) => {
        await writeWithBackpressure(request, "body", signal);
        return undefined;
      },
      sleep: async () => undefined,
      limits: { preflightTimeoutMs: 5000, requestTimeoutMs: 5000 },
    });
    assert.equal(result.response.statusCode, 202);
    assert.equal(result.attempts, 2);
    assert.equal(preflights, 2);
  } finally {
    await close(server);
  }
});

function grantingServer(onUpload: (request: IncomingMessage) => void): Server {
  return createServer((request, response) => {
    if (request.url === "/evidence/preflight") {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(grantResponse());
      });
      return;
    }
    onUpload(request);
    request.resume();
  });
}

void test("keeps a capture's own refusal when it sent nothing", async () => {
  const server = grantingServer(() => undefined);
  const endpoint = await listen(server);
  let tokenCalls = 0;
  try {
    await assert.rejects(
      submitWithFreshOIDC({
        endpoint,
        start,
        material,
        getOIDCToken: async () => {
          tokenCalls += 1;
          return token(String(tokenCalls));
        },
        writeBody: () => {
          throw new SafeError(
            "metadata_limit_exceeded",
            "Terraform evidence metadata exceeds the protocol limit.",
          );
        },
        limits: { preflightTimeoutMs: 5000, requestTimeoutMs: 5000 },
      }),
      (error: unknown) =>
        error instanceof SafeError &&
        !(error instanceof AmbiguousTransportError) &&
        error.code === "metadata_limit_exceeded",
    );
    assert.equal(tokenCalls, 2);
  } finally {
    await close(server);
  }
});

void test("reports ambiguity for a capture that refused after sending part of its body", async () => {
  const server = grantingServer(() => undefined);
  const endpoint = await listen(server);
  let tokenCalls = 0;
  try {
    await assert.rejects(
      submitWithFreshOIDC({
        endpoint,
        start,
        material,
        getOIDCToken: async () => {
          tokenCalls += 1;
          return token(String(tokenCalls));
        },
        writeBody: async (request, _boundary, signal) => {
          await writeWithBackpressure(request, "partial", signal);
          throw new SafeError("completion_missing", "no completion");
        },
        limits: { preflightTimeoutMs: 5000, requestTimeoutMs: 5000 },
      }),
      AmbiguousTransportError,
    );
  } finally {
    await close(server);
  }
});

// Forwards only the endpoint's two routes, to the endpoint itself.
async function forwardProxy(endpoint: URL): Promise<{
  server: Server;
  url: URL;
  seen: string[];
}> {
  const routes = new Map(
    [`${endpoint.href}/preflight`, endpoint.href].map((route) => [
      route,
      new URL(route),
    ]),
  );
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method ?? ""} ${request.url ?? ""}`);
    const destination = routes.get(request.url ?? "");
    if (destination === undefined) {
      response.writeHead(403);
      response.end();
      return;
    }
    const upstream = httpRequest(
      destination,
      { method: request.method, headers: request.headers },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );
    request.pipe(upstream);
  });
  const url = await listen(server);
  return { server, url: new URL(url.origin), seen };
}

void test("sends through the proxy HTTP_PROXY names, unless NO_PROXY lists the host", async () => {
  const target = grantingServer(() => undefined);
  target.on("request", (request: IncomingMessage, response) => {
    if (request.url === "/evidence") {
      request.on("end", () => {
        response.writeHead(202, { "content-type": "application/json" });
        response.end("{}");
      });
    }
  });
  const endpoint = await listen(target);
  const proxy = await forwardProxy(endpoint);
  let tokenCalls = 0;
  const submit = (proxyEnv: NodeJS.ProcessEnv) =>
    submitWithFreshOIDC({
      endpoint,
      start,
      material,
      proxyEnv,
      getOIDCToken: async () => {
        tokenCalls += 1;
        return token(String(tokenCalls));
      },
      writeBody: async (request, _boundary, signal) => {
        await writeWithBackpressure(request, "body", signal);
        return undefined;
      },
      limits: { preflightTimeoutMs: 5000, requestTimeoutMs: 5000 },
    });
  try {
    const proxied = await submit({ HTTP_PROXY: proxy.url.href });
    assert.equal(proxied.response.statusCode, 202);
    assert.deepEqual(proxy.seen, [
      `POST ${endpoint.href}/preflight`,
      `POST ${endpoint.href}`,
    ]);
    const direct = await submit({
      http_proxy: proxy.url.href,
      NO_PROXY: "127.0.0.1",
    });
    assert.equal(direct.response.statusCode, 202);
    assert.equal(proxy.seen.length, 2);
  } finally {
    await close(proxy.server);
    await close(target);
  }
});

void test("tunnels an HTTPS endpoint through the proxy HTTPS_PROXY names, and ignores HTTP_PROXY for it", async () => {
  // The proxy refuses the tunnel, so no TLS server is needed: what matters is
  // that the Action asked it for one.
  const seen: string[] = [];
  const proxy = createServer();
  proxy.on("connect", (request: IncomingMessage, socket) => {
    seen.push(`CONNECT ${request.url ?? ""}`);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  const proxyURL = await listen(proxy);
  const endpoint = new URL(
    "https://chamber.example.test/integrations/github-actions/terraform-evidence",
  );
  const submit = (proxyEnv: NodeJS.ProcessEnv) =>
    submitWithFreshOIDC({
      endpoint,
      start,
      material,
      proxyEnv,
      getOIDCToken: async () => token("proxy"),
      writeBody: async () => undefined,
      sleep: async () => undefined,
      limits: {
        retryAttempts: 1,
        preflightTimeoutMs: 5000,
        requestTimeoutMs: 5000,
      },
    });
  try {
    await assert.rejects(submit({ https_proxy: proxyURL.origin }));
    assert.deepEqual(seen, ["CONNECT chamber.example.test:443"]);
    // HTTP_PROXY alone doesn't apply to an https: endpoint: the request goes
    // direct and fails on the unresolvable .test name, never reaching the
    // proxy.
    await assert.rejects(submit({ HTTP_PROXY: proxyURL.origin }));
    assert.deepEqual(seen, ["CONNECT chamber.example.test:443"]);
  } finally {
    await close(proxy);
  }
});
