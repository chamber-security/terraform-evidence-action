import {
  type CommandOptions,
  type CommandRunner,
  FORCE_KILL_DELAY_MS,
  type ShowProcess,
  type ShowSpawner,
} from "./command";
import { LIMITS } from "./constants";
import { SafeError } from "./errors";
import { GZIP_CLOSING_BYTES, GzipPieces } from "./gzip";
import { MultipartWriter } from "./multipart";
import type { ResolvedTool } from "./tool";
import type { CompletionV1, EvidenceKind, StartV1 } from "./types";

const INSTANCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

export interface WorkspaceSelection {
  instance?: string;
  terraformWorkspace?: string;
  selector: string;
  captureAllowed: boolean;
  diagnosticCode?: string;
}

export interface CaptureLimits {
  startBytes: number;
  completionBytes: number;
  stderrBytes: number;
  evidenceBytes: number;
  compressedEvidenceBytes: number;
  captureTimeoutMs: number;
}

export interface CaptureRequest {
  start: StartV1;
  evidenceKind: EvidenceKind;
  workingDirectoryAbsolute: string;
  planFile?: string;
  selection: WorkspaceSelection;
  spawnShow: ShowSpawner;
  now: () => Date;
  limits?: Partial<CaptureLimits>;
}

export interface CaptureResult {
  captureStatus: "succeeded" | "failed";
  diagnosticCode?: string;
  stderrBytes: number;
  stderrTruncated: boolean;
  uncompressedBytes: number;
  compressedBytes: number;
}

export async function discoverWorkspace(
  runCommand: CommandRunner,
  workingDirectoryAbsolute: string,
  evidenceKind: EvidenceKind,
  explicitInstance: string | undefined,
  tool: ResolvedTool,
  options: Omit<CommandOptions, "cwd"> = {},
): Promise<WorkspaceSelection> {
  // An explicit instance is the selector, and Chamber isn't told the workspace
  // alongside it, so there's nothing to discover.
  if (explicitInstance !== undefined) {
    return {
      instance: explicitInstance,
      selector: explicitInstance,
      captureAllowed: true,
    };
  }
  const unavailable: WorkspaceSelection = {
    selector: "",
    captureAllowed: evidenceKind === "plan",
    // Chamber's diagnostic codes name Terraform for either tool.
    diagnosticCode: "terraform_unavailable",
  };
  if (tool.path === undefined) return unavailable;
  let result;
  try {
    result = await runCommand(tool.path, ["workspace", "show"], {
      ...options,
      cwd: workingDirectoryAbsolute,
      name: tool.tool,
    });
  } catch (error) {
    if (error instanceof SafeError) {
      if (error.code === "action_cancelled") throw error;
      return error.code === `${tool.tool}_unavailable`
        ? unavailable
        : {
            selector: "",
            captureAllowed: evidenceKind === "plan",
            diagnosticCode: "target_unknown",
          };
    }
    throw error;
  }

  const workspaceValid =
    result.exitCode === 0 && INSTANCE_PATTERN.test(result.stdout);
  if (!workspaceValid) {
    return {
      selector: "",
      captureAllowed: evidenceKind === "plan",
      diagnosticCode: "target_unknown",
    };
  }

  if (result.stdout !== "default") {
    return {
      instance: result.stdout,
      terraformWorkspace: result.stdout,
      selector: result.stdout,
      captureAllowed: true,
    };
  }
  return {
    terraformWorkspace: "default",
    selector: "default",
    captureAllowed: true,
  };
}

async function consumeStderr(
  process: ShowProcess,
  maximumBytes: number,
): Promise<{ bytes: number; truncated: boolean }> {
  let bytes = 0;
  let truncated = false;
  try {
    for await (const value of process.stderr) {
      const length = Buffer.byteLength(value as Uint8Array);
      if (bytes + length > maximumBytes) truncated = true;
      bytes = Math.min(maximumBytes, bytes + length);
    }
  } catch {
    truncated = true;
  }
  return { bytes, truncated };
}

// Compressing in batches keeps the ratio close to one continuous stream while
// bounding what the Action holds in memory.
const COMPRESSION_BATCH_BYTES = 256 * 1024;

function transportAborted(): SafeError {
  return new SafeError(
    "transport_aborted",
    "The evidence connection was cancelled while streaming.",
  );
}

async function pumpShow(
  writer: MultipartWriter,
  process: ShowProcess,
  signal: AbortSignal,
  limits: CaptureLimits,
): Promise<
  Omit<CaptureResult, "captureStatus" | "diagnosticCode"> & {
    diagnosticCode?: string;
  }
> {
  const gzip = new GzipPieces();
  let uncompressedBytes = 0;
  let compressedBytes = 0;
  let diagnosticCode: string | undefined;
  let forceKillTimer: NodeJS.Timeout | undefined;
  let exited = false;

  type CompletionOutcome =
    | { ok: true; value: Awaited<ShowProcess["completion"]> }
    | { ok: false; error: unknown };
  // The SIGKILL escalation stays armed until the tool has exited, however the
  // capture ends: a transport failure returns long before a tool that ignores
  // SIGTERM would.
  const completion: Promise<CompletionOutcome> = process.completion
    .then(
      (value): CompletionOutcome => ({ ok: true, value }),
      (error: unknown): CompletionOutcome => ({ ok: false, error }),
    )
    .then((outcome) => {
      exited = true;
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
      return outcome;
    });
  const stderr = consumeStderr(process, limits.stderrBytes);
  const kill = (): void => {
    if (exited) return;
    process.kill("SIGTERM");
    forceKillTimer ??= setTimeout(() => {
      process.kill("SIGKILL");
    }, FORCE_KILL_DELAY_MS);
    forceKillTimer.unref();
  };
  const onAbort = (): void => {
    kill();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(() => {
    diagnosticCode = "terraform_show_timeout";
    kill();
  }, limits.captureTimeoutMs);
  timeout.unref();

  // One loop reads the tool and writes the request, so a failed write stops
  // the tool and the read at once, and there's no second task whose failure
  // could go unobserved.
  const transport = { failed: false };
  const send = async (piece: Buffer): Promise<void> => {
    try {
      await writer.writeEvidence(piece);
    } catch (error) {
      transport.failed = true;
      throw error;
    }
    compressedBytes += piece.length;
  };
  // Sends a batch only if the stream can still be closed within the limit
  // after it.
  const sendBatch = async (input: Buffer): Promise<boolean> => {
    const piece = gzip.compress(input);
    if (
      compressedBytes + piece.length + GZIP_CLOSING_BYTES >
      limits.compressedEvidenceBytes
    ) {
      return false;
    }
    gzip.commit(input);
    await send(piece);
    return true;
  };

  try {
    let sourceError: unknown;
    try {
      await send(gzip.header());
      let batch: Buffer[] = [];
      let batchBytes = 0;
      const sendPending = async (): Promise<boolean> => {
        if (batchBytes === 0) return true;
        const input = Buffer.concat(batch, batchBytes);
        batch = [];
        batchBytes = 0;
        return await sendBatch(input);
      };
      try {
        for await (const value of process.stdout) {
          if (signal.aborted) throw transportAborted();
          const chunk = Buffer.isBuffer(value)
            ? value
            : Buffer.from(value as Uint8Array);
          if (uncompressedBytes + chunk.length > limits.evidenceBytes) {
            diagnosticCode = "evidence_size_limit_exceeded";
            break;
          }
          uncompressedBytes += chunk.length;
          batch.push(chunk);
          batchBytes += chunk.length;
          if (batchBytes >= COMPRESSION_BATCH_BYTES && !(await sendPending())) {
            diagnosticCode = "compressed_evidence_size_limit_exceeded";
            break;
          }
        }
      } catch (error) {
        if (transport.failed || signal.aborted) throw error;
        sourceError = error;
      }
      if (
        diagnosticCode === undefined &&
        sourceError === undefined &&
        !(await sendPending())
      ) {
        diagnosticCode = "compressed_evidence_size_limit_exceeded";
      }
      if (diagnosticCode !== undefined || sourceError !== undefined) kill();
      // Whatever was sent, the evidence part ends as a complete gzip stream,
      // so Chamber records a failed capture rather than an aborted transport.
      await send(gzip.closing());
    } catch (error) {
      if (transport.failed || signal.aborted) {
        kill();
        throw transportAborted();
      }
      throw error;
    }
    if (sourceError !== undefined && diagnosticCode === undefined) {
      diagnosticCode = "terraform_show_failed";
    }

    const completed = await completion;
    const stderrResult = await stderr;
    if (signal.aborted) {
      throw new SafeError(
        "transport_aborted",
        "The evidence connection was cancelled.",
      );
    }
    if (diagnosticCode === undefined && !completed.ok) {
      diagnosticCode =
        completed.error instanceof SafeError
          ? completed.error.code
          : "terraform_show_failed";
    } else if (
      diagnosticCode === undefined &&
      completed.ok &&
      completed.value.exitCode !== 0
    ) {
      diagnosticCode = "terraform_show_failed";
    } else if (diagnosticCode === undefined && uncompressedBytes === 0) {
      diagnosticCode = "terraform_show_empty";
    }

    return {
      ...(diagnosticCode === undefined ? {} : { diagnosticCode }),
      stderrBytes: stderrResult.bytes,
      stderrTruncated: stderrResult.truncated,
      uncompressedBytes,
      compressedBytes,
    };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
  }
}

export async function writeCapture(
  destination: NodeJS.WritableStream,
  boundary: string,
  signal: AbortSignal,
  request: CaptureRequest,
): Promise<CaptureResult> {
  const limits: CaptureLimits = {
    startBytes: request.limits?.startBytes ?? LIMITS.startBytes,
    completionBytes: request.limits?.completionBytes ?? LIMITS.completionBytes,
    stderrBytes: request.limits?.stderrBytes ?? LIMITS.stderrBytes,
    evidenceBytes: request.limits?.evidenceBytes ?? LIMITS.evidenceBytes,
    compressedEvidenceBytes:
      request.limits?.compressedEvidenceBytes ?? LIMITS.compressedEvidenceBytes,
    captureTimeoutMs:
      request.limits?.captureTimeoutMs ?? LIMITS.captureTimeoutMs,
  };
  const writer = new MultipartWriter(destination, boundary, signal);
  await writer.writeJSONPart("start", request.start, limits.startBytes);

  if (!request.selection.captureAllowed) {
    const diagnosticCode =
      request.selection.diagnosticCode ?? "capture_not_started";
    const completion: CompletionV1 = {
      schema_version: 1,
      capture_status: "failed",
      capture_completed_at: request.now().toISOString(),
      capture_diagnostic_code: diagnosticCode,
    };
    await writer.writeJSONPart(
      "completion",
      completion,
      limits.completionBytes,
    );
    writer.assertCompleted();
    return {
      captureStatus: "failed",
      diagnosticCode,
      stderrBytes: 0,
      stderrTruncated: false,
      uncompressedBytes: 0,
      compressedBytes: 0,
    };
  }

  // The plan file always starts with ./, so no name reads as an option:
  // Terraform removes -no-color and -compact-warnings from anywhere in its
  // arguments before it parses them, "--" included, and show would then print
  // the current state as if it were the plan. "--" also ends show's options.
  const showArguments =
    request.evidenceKind === "plan"
      ? ["show", "-json", "--", `./${request.planFile ?? ""}`]
      : ["show", "-json"];
  let process: ShowProcess;
  try {
    process = request.spawnShow(
      showArguments,
      request.workingDirectoryAbsolute,
    );
  } catch (error) {
    const diagnosticCode =
      error instanceof SafeError ? error.code : "terraform_show_failed";
    const completion: CompletionV1 = {
      schema_version: 1,
      capture_status: "failed",
      capture_completed_at: request.now().toISOString(),
      capture_diagnostic_code: diagnosticCode,
    };
    await writer.writeJSONPart(
      "completion",
      completion,
      limits.completionBytes,
    );
    writer.assertCompleted();
    return {
      captureStatus: "failed",
      diagnosticCode,
      stderrBytes: 0,
      stderrTruncated: false,
      uncompressedBytes: 0,
      compressedBytes: 0,
    };
  }
  try {
    await writer.openEvidence();
  } catch (error) {
    process.kill("SIGTERM");
    throw error;
  }
  const result = await pumpShow(writer, process, signal, limits);
  writer.closeEvidence();
  const captureStatus =
    result.diagnosticCode === undefined ? "succeeded" : "failed";
  const completion: CompletionV1 = {
    schema_version: 1,
    capture_status: captureStatus,
    capture_completed_at: request.now().toISOString(),
    ...(result.diagnosticCode === undefined
      ? {}
      : { capture_diagnostic_code: result.diagnosticCode }),
  };
  await writer.writeJSONPart("completion", completion, limits.completionBytes);
  writer.assertCompleted();
  return {
    captureStatus,
    ...(result.diagnosticCode === undefined &&
    request.selection.diagnosticCode === undefined
      ? {}
      : {
          diagnosticCode:
            result.diagnosticCode ?? request.selection.diagnosticCode,
        }),
    stderrBytes: result.stderrBytes,
    stderrTruncated: result.stderrTruncated,
    uncompressedBytes: result.uncompressedBytes,
    compressedBytes: result.compressedBytes,
  };
}
