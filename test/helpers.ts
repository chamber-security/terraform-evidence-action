import { PassThrough, Readable } from "node:stream";

import type { ShowProcess } from "../src/command";
import type { ActionCore } from "../src/action";

export function fakeJWT(claims: Record<string, string | number>): string {
  return [
    Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString(
      "base64url",
    ),
    Buffer.from(JSON.stringify(claims)).toString("base64url"),
    "not-a-real-signature",
  ].join(".");
}

export function showProcess(
  chunks: readonly (string | Buffer)[],
  exitCode = 0,
  stderr = "",
): ShowProcess {
  return {
    stdout: Readable.from(chunks),
    stderr: Readable.from(stderr === "" ? [] : [stderr]),
    completion: Promise.resolve({ exitCode, signal: null }),
    kill: () => undefined,
  };
}

// A tool that keeps running, as a real one does, until its output ends or
// it's signalled: its completion settles only then. kill records each signal,
// and the process ignores those listed in ignore.
export function liveShowProcess(
  chunks: readonly Buffer[],
  options: {
    ignore?: readonly NodeJS.Signals[];
    end?: boolean;
    delayMs?: number;
  } = {},
): ShowProcess & { signals: NodeJS.Signals[] } {
  const signals: NodeJS.Signals[] = [];
  let finish: ((signal: NodeJS.Signals | null) => void) | undefined;
  const completion = new Promise<{
    exitCode: number;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    finish = (signal) => {
      resolve({ exitCode: signal === null ? 0 : 128, signal });
    };
  });
  const stdout = new Readable({ read() {} });
  void (async () => {
    for (const chunk of chunks) {
      if (stdout.destroyed || stdout.readableEnded) return;
      stdout.push(chunk);
      await new Promise((resolve) => setTimeout(resolve, options.delayMs ?? 0));
    }
    if (options.end === true && !stdout.destroyed) {
      stdout.push(null);
      finish?.(null);
    }
  })();
  return {
    stdout,
    stderr: Readable.from([]),
    completion,
    signals,
    kill: (signal = "SIGTERM") => {
      signals.push(signal);
      if (options.ignore?.includes(signal) === true) return;
      if (!stdout.destroyed) stdout.push(null);
      finish?.(signal);
    },
  };
}

export class MemoryDestination extends PassThrough {
  readonly chunks: Buffer[] = [];

  constructor() {
    super();
    this.on("data", (chunk: Buffer) => this.chunks.push(Buffer.from(chunk)));
  }

  body(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

export class FakeCore implements ActionCore {
  readonly inputs: Record<string, string>;
  readonly tokens: string[];
  readonly audiences: string[] = [];
  readonly secrets: string[] = [];
  readonly outputs = new Map<string, string>();
  readonly logs: string[] = [];
  readonly failures: string[] = [];
  #tokenIndex = 0;

  constructor(inputs: Record<string, string>, tokens: string[] = []) {
    this.inputs = inputs;
    this.tokens = tokens;
  }

  getInput(name: string): string {
    return this.inputs[name] ?? "";
  }

  async getIDToken(audience: string): Promise<string> {
    this.audiences.push(audience);
    const token = this.tokens[this.#tokenIndex];
    this.#tokenIndex += 1;
    if (token === undefined) throw new Error("token unavailable");
    return token;
  }

  setSecret(secret: string): void {
    this.secrets.push(secret);
  }

  setOutput(name: string, value: string): void {
    this.outputs.set(name, value);
  }

  info(message: string): void {
    this.logs.push(`info:${message}`);
  }

  notice(message: string): void {
    this.logs.push(`notice:${message}`);
  }

  warning(message: string): void {
    this.logs.push(`warning:${message}`);
  }

  error(message: string): void {
    this.logs.push(`error:${message}`);
  }

  setFailed(message: string): void {
    this.failures.push(message);
  }
}
