/**
 * Oh My Pi frames are LF-delimited JSON. A bad line or chunk fails the session.
 * Pi's reader drops those lines; doing that here would lose text with no terminal error.
 */
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

import { emptyOmpFrameAssembler, pushOmpFrame, type OmpFrameAssembler } from "./framing.ts";
import { isOmpRecord, type OmpRpcRecord } from "./records.ts";

export class OmpRpcError extends Schema.TaggedError<OmpRpcError>()("OmpRpcError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
  precedingEvents: Schema.optional(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
}) {
  override get message(): string {
    return `Oh My Pi RPC ${this.operation} failed: ${this.detail}`;
  }
}

export class OmpRpcTimeoutError extends Schema.TaggedError<OmpRpcTimeoutError>()(
  "OmpRpcTimeoutError",
  {
    operation: Schema.String,
    timeoutMs: Schema.Int,
    precedingEvents: Schema.optional(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
  },
) {
  override get message(): string {
    return `Oh My Pi RPC ${this.operation} timed out after ${this.timeoutMs}ms.`;
  }
}

export interface OmpRpcResponse {
  readonly command: string;
  readonly success: boolean;
  readonly data: unknown;
  readonly error?: string;
  /** Events read before this response. They are not also queued. */
  readonly precedingEvents: readonly OmpRpcRecord[];
}

export interface OmpRpcConnection {
  readonly request: (
    record: OmpRpcRecord,
    timeoutMs?: number,
  ) => Effect.Effect<OmpRpcResponse, OmpRpcError | OmpRpcTimeoutError>;
  readonly notify: (record: OmpRpcRecord) => Effect.Effect<void, OmpRpcError>;
  readonly events: Queue.Dequeue<OmpRpcRecord, OmpRpcError>;
  readonly exited: Effect.Effect<number, OmpRpcError>;
  readonly terminate: Effect.Effect<void>;
}

export interface OmpRpcSpawnOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}

const STARTUP_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;
const TERMINATION_GRACE = Duration.seconds(1);

interface PendingRequest {
  readonly deferred: Deferred.Deferred<OmpRpcResponse, OmpRpcError>;
  readonly precedingEvents: OmpRpcRecord[];
}

function isResponse(value: OmpRpcRecord): boolean {
  return value.type === "response" && typeof value.success === "boolean";
}

const RpcJson = Schema.fromJsonString(Schema.Unknown);
const decodeRpcLine = Schema.decodeSync(RpcJson);
const encodeRpcLine = Schema.encodeSync(RpcJson);

function parseRpcLine(
  line: string,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly cause: unknown } {
  try {
    return { ok: true, value: decodeRpcLine(line) };
  } catch (cause) {
    return { ok: false, cause };
  }
}

function encodeRpcRecord(
  record: OmpRpcRecord,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly cause: unknown } {
  try {
    return { ok: true, text: encodeRpcLine(record) };
  } catch (cause) {
    return { ok: false, cause };
  }
}

export const makeOmpRpcConnection = Effect.fn("OmpRpc.makeOmpRpcConnection")(function* (
  options: OmpRpcSpawnOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;
  const rpcArgs = options.args[0] === "--mode" ? options.args : ["--mode", "rpc", ...options.args];
  const spawnCommand = yield* resolveSpawnCommand(options.command, [...rpcArgs], {
    env: options.env,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new OmpRpcError({
          operation: "spawn",
          detail: "Could not resolve the Oh My Pi command.",
          cause,
        }),
    ),
  );
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: options.env,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new OmpRpcError({ operation: "spawn", detail: "Could not start Oh My Pi.", cause }),
      ),
    );

  let childExited = false;
  const killProcessGroup = (signal: NodeJS.Signals): boolean => {
    try {
      if (platform === "win32") process.kill(Number(child.pid), signal);
      else signalProcessGroup(Number(child.pid), signal);
      return true;
    } catch {
      return false;
    }
  };
  const hasExited = (): boolean => {
    if (childExited) return true;
    try {
      if (platform === "win32") process.kill(Number(child.pid), 0);
      else signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch {
      return true;
    }
  };
  // Windows has no process groups. taskkill /T reaps the owned tree.
  const terminateWindowsTree = Effect.gen(function* () {
    if (hasExited()) return;
    const taskkill = yield* spawner.spawn(
      ChildProcess.make(windowsSystem32Path(yield* HostProcess.Environment, "taskkill.exe"), [
        "/PID",
        String(child.pid),
        "/T",
        "/F",
      ]),
    );
    yield* taskkill.exitStatus;
  }).pipe(Effect.scoped, Effect.ignore);
  const terminateUnix = Effect.gen(function* () {
    if (hasExited()) return;
    if (!killProcessGroup("SIGTERM")) return;
    yield* Effect.sleep(TERMINATION_GRACE);
    if (hasExited()) return;
    killProcessGroup("SIGKILL");
  });
  const terminate = platform === "win32" ? terminateWindowsTree : terminateUnix;
  yield* Scope.addFinalizer(scope, terminate.pipe(Effect.ignore, Effect.uninterruptible));

  const pending = new Map<string, PendingRequest>();
  const events = yield* Queue.unbounded<OmpRpcRecord, OmpRpcError>();
  const outgoing = yield* Queue.unbounded<Uint8Array, never>();
  const requestGate = yield* Semaphore.make(1);
  let requestSequence = 0;
  let settled = false;
  let terminal: OmpRpcError | undefined;
  let assembler: OmpFrameAssembler = emptyOmpFrameAssembler();
  let lineBuffer = "";

  const failSession = Effect.fnUntraced(function* (error: OmpRpcError) {
    if (terminal !== undefined) return;
    terminal = error;
    for (const request of pending.values()) {
      yield* Deferred.fail(request.deferred, error);
    }
    pending.clear();
    yield* Queue.fail(events, error);
    yield* Queue.shutdown(outgoing);
  });

  // Runs once per frame inside the connection reader.
  const dispatch = Effect.fnUntraced(function* (value: OmpRpcRecord) {
    if (isResponse(value)) {
      settled = true;
      const id = typeof value.id === "string" ? value.id : undefined;
      const request = id === undefined ? undefined : pending.get(id);
      if (request === undefined || id === undefined) return;
      pending.delete(id);
      if (value.success === true) {
        yield* Deferred.succeed(request.deferred, {
          command: typeof value.command === "string" ? value.command : "response",
          success: true,
          data: value.data,
          ...(typeof value.error === "string" ? { error: value.error } : {}),
          precedingEvents: request.precedingEvents,
        });
        return;
      }
      yield* Deferred.fail(
        request.deferred,
        new OmpRpcError({
          operation: typeof value.command === "string" ? value.command : "response",
          detail:
            typeof value.error === "string"
              ? value.error
              : "Oh My Pi returned an unsuccessful response.",
        }),
      );
      return;
    }
    const active = [...pending.values()].at(-1);
    if (active !== undefined) {
      active.precedingEvents.push(value);
      return;
    }
    yield* Queue.offer(events, value);
  });

  const acceptFrame = Effect.fnUntraced(function* (value: unknown) {
    const result = pushOmpFrame(assembler, value);
    if (result._tag === "Fatal") {
      return yield* failSession(new OmpRpcError({ operation: "read", detail: result.detail }));
    }
    assembler = result.assembler;
    if (result._tag === "NeedMore") return;
    if (!isOmpRecord(result.value)) {
      return yield* failSession(
        new OmpRpcError({ operation: "read", detail: "Oh My Pi RPC frame was not an object." }),
      );
    }
    yield* dispatch(result.value);
  });

  const acceptLine = Effect.fnUntraced(function* (line: string) {
    const decoded = parseRpcLine(line);
    if (!decoded.ok) {
      return yield* failSession(
        new OmpRpcError({
          operation: "read",
          detail: "Oh My Pi RPC line was not valid JSON.",
          cause: decoded.cause,
        }),
      );
    }
    yield* acceptFrame(decoded.value);
  });

  yield* child.exitStatus.pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        childExited = true;
      }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.gen(function* () {
        let start = 0;
        while (start < chunk.length) {
          const newline = chunk.indexOf("\n", start);
          const end = newline < 0 ? chunk.length : newline;
          lineBuffer += chunk.slice(start, end);
          if (newline < 0) return;
          const line = lineBuffer.endsWith("\r") ? lineBuffer.slice(0, -1) : lineBuffer;
          lineBuffer = "";
          if (line.length > 0) yield* acceptLine(line);
          start = newline + 1;
        }
      }),
    ),
    Effect.catchCause((cause) =>
      failSession(new OmpRpcError({ operation: "read", detail: "Oh My Pi output closed.", cause })),
    ),
    Effect.ensuring(
      failSession(new OmpRpcError({ operation: "read", detail: "Oh My Pi output closed." })),
    ),
    Effect.forkIn(scope),
  );
  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runDrain,
    Effect.ignore,
    Effect.forkIn(scope),
  );
  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catchCause((cause) =>
      failSession(
        new OmpRpcError({ operation: "write", detail: "Could not write to Oh My Pi.", cause }),
      ),
    ),
    Effect.forkIn(scope),
  );

  const writeLine = Effect.fnUntraced(function* (record: OmpRpcRecord) {
    if (terminal !== undefined) return yield* terminal;
    const encoded = encodeRpcRecord(record);
    if (!encoded.ok) {
      return yield* new OmpRpcError({
        operation: "write",
        detail: "Could not encode an Oh My Pi frame.",
        cause: encoded.cause,
      });
    }
    const accepted = yield* Queue.offer(outgoing, new TextEncoder().encode(`${encoded.text}\n`));
    if (!accepted) {
      return yield* new OmpRpcError({ operation: "write", detail: "Oh My Pi input is closed." });
    }
  });

  const exited = child.exitStatus.pipe(
    Effect.map((status) => (status._tag === "Exited" ? Number(status.code) : 1)),
    Effect.mapError(
      (cause) =>
        new OmpRpcError({ operation: "exit", detail: "Oh My Pi exited unexpectedly.", cause }),
    ),
  );

  const request = (record: OmpRpcRecord, timeoutMs?: number) =>
    requestGate.withPermits(1)(
      Effect.gen(function* () {
        if (terminal !== undefined) return yield* terminal;
        const id = typeof record.id === "string" ? record.id : `t3-${++requestSequence}`;
        const operation = typeof record.type === "string" ? record.type : "request";
        const deferred = yield* Deferred.make<OmpRpcResponse, OmpRpcError>();
        const entry: PendingRequest = { deferred, precedingEvents: [] };
        pending.set(id, entry);
        const budget = timeoutMs ?? (settled ? REQUEST_TIMEOUT_MS : STARTUP_TIMEOUT_MS);
        const response = yield* Effect.gen(function* () {
          yield* writeLine({ ...record, id });
          return yield* Deferred.await(deferred);
        }).pipe(
          Effect.mapError(
            (error) =>
              new OmpRpcError({
                operation: error.operation,
                detail: error.detail,
                cause: error,
                precedingEvents: entry.precedingEvents,
              }),
          ),
          Effect.timeoutOption(Duration.millis(budget)),
          Effect.ensuring(Effect.sync(() => pending.delete(id))),
        );
        if (response._tag === "None") {
          return yield* new OmpRpcTimeoutError({
            operation,
            timeoutMs: budget,
            precedingEvents: entry.precedingEvents,
          });
        }
        return response.value;
      }),
    );

  return {
    request,
    notify: writeLine,
    events,
    exited,
    terminate,
  } satisfies OmpRpcConnection;
});
