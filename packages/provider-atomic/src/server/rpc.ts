// Atomic frames are LF-delimited. Readline also splits U+2028/U+2029 and would corrupt a frame.
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

import {
  emptyRpcChunkState,
  isRecord,
  makeJsonlFramer,
  noteRpcReady,
  pushRpcChunk,
  type RpcChunkState,
} from "./protocol.ts";

const STARTUP_TIMEOUT = Duration.seconds(90);
const STEADY_TIMEOUT = Duration.seconds(15);
const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL = Duration.millis(20);
const STDOUT_CLOSE_WAIT = Duration.millis(250);
const MAX_FRAME_CHARS = 64 * 1024 * 1024;

export class AtomicRpcError extends Schema.TaggedError<AtomicRpcError>()("AtomicRpcError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Atomic RPC ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
  }
}

export class AtomicRpcTimeoutError extends Schema.TaggedError<AtomicRpcTimeoutError>()(
  "AtomicRpcTimeoutError",
  {
    operation: Schema.String,
    timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  },
) {
  override get message(): string {
    return `Atomic RPC ${this.operation} timed out after ${this.timeoutMs} ms.`;
  }
}

export interface AtomicRpcResponse {
  readonly data: unknown;
  /** Events already offered on `events` before this response. */
  readonly precedingEventSequence: number;
}

export interface AtomicRpcConnection {
  readonly pid: number;
  readonly request: (
    record: Record<string, unknown>,
    timeout?: Duration.Input,
  ) => Effect.Effect<AtomicRpcResponse, AtomicRpcError | AtomicRpcTimeoutError>;
  readonly notify: (record: Record<string, unknown>) => Effect.Effect<void, AtomicRpcError>;
  readonly events: Stream.Stream<Record<string, unknown>, AtomicRpcError>;
  readonly terminate: Effect.Effect<void>;
}

export interface AtomicSessionLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonLine = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function parseRecord(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = decodeJsonLine(line);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function decodedTimeout(timeout: Duration.Input): Duration.Duration {
  return Duration.fromInputUnsafe(timeout);
}

function timeoutMillis(timeout: Duration.Duration): number | undefined {
  if (!Duration.isFinite(timeout)) return undefined;
  const millis = Duration.toMillis(timeout);
  return Number.isSafeInteger(millis) && millis >= 0 ? millis : undefined;
}

function describeStdoutClosure(status: unknown): string {
  if (!isRecord(status)) return "Atomic closed stdout before reporting an exit status.";
  if (status["_tag"] === "Signaled" && typeof status["signal"] === "string") {
    return `Atomic exited after signal ${status["signal"]}.`;
  }
  if (status["_tag"] === "Exited" && typeof status["code"] === "number") {
    return `Atomic exited with code ${status["code"]}.`;
  }
  return "Atomic closed stdout before reporting an exit status.";
}

/**
 * `hasExited` is checked before each signal. Once the child is gone its pid
 * can be reused, so a later signal could hit an unrelated process.
 */
const terminateAtomicProcess = Effect.fn("AtomicRpc.terminate")(function* (input: {
  readonly kill: (signal: NodeJS.Signals) => boolean;
  readonly hasExited: () => boolean;
  readonly groupGone: () => boolean;
}) {
  if (input.hasExited()) return;
  if (!input.kill("SIGTERM")) return;
  yield* Effect.sleep(TERMINATION_POLL).pipe(
    Effect.repeat({ until: input.groupGone }),
    Effect.timeoutOption(TERMINATION_GRACE),
  );
  if (input.hasExited()) return;
  input.kill("SIGKILL");
});

export const makeAtomicRpcConnection = Effect.fn("AtomicRpc.connect")(function* (
  launch: AtomicSessionLaunch,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;
  const spawnCommand = yield* resolveSpawnCommand(launch.command, [...launch.args], {
    env: launch.env,
  }).pipe(Effect.mapError((cause) => new AtomicRpcError({ operation: "spawn", cause })));
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: launch.cwd,
        env: launch.env,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
        // Stdin EOF makes Atomic quit before its SIGTERM handler runs.
        stdin: { stream: "pipe", endOnDone: false },
      }),
    )
    .pipe(Effect.mapError((cause) => new AtomicRpcError({ operation: "spawn", cause })));

  const pid = Number(child.pid);
  const safePid = Number.isSafeInteger(pid) && pid > 1;
  let childExited = false;
  let diagnosingStdoutClose = false;
  const exitStatus = yield* Deferred.make<unknown, AtomicRpcError>();
  const transportDown = yield* Deferred.make<never, AtomicRpcError>();
  const events = yield* Queue.unbounded<Record<string, unknown>, AtomicRpcError>();
  const outgoing = yield* Queue.unbounded<Uint8Array, never>();
  const pending = new Map<string, Deferred.Deferred<AtomicRpcResponse, AtomicRpcError>>();
  let eventSequence = 0;
  let nextRequestId = 1;
  let seenResponse = false;
  let chunks: RpcChunkState = emptyRpcChunkState();
  const frame = makeJsonlFramer(MAX_FRAME_CHARS);

  const failTransport = Effect.fn("AtomicRpc.failTransport")(function* (error: AtomicRpcError) {
    if (yield* Deferred.isDone(transportDown)) return;
    yield* Deferred.fail(transportDown, error);
    yield* Queue.fail(events, error);
    yield* Queue.shutdown(outgoing);
    for (const deferred of pending.values()) {
      yield* Deferred.fail(deferred, error);
    }
    pending.clear();
  });

  const kill = (signal: NodeJS.Signals): boolean => {
    if (!safePid || childExited) return false;
    try {
      if (platform === "win32") process.kill(pid, signal);
      else signalProcessGroup(pid, signal);
      return true;
    } catch {
      return false;
    }
  };

  const hasExited = (): boolean => {
    if (childExited || !safePid) return true;
    try {
      if (platform === "win32") process.kill(pid, 0);
      else signalProcessGroup(pid, 0);
      return false;
    } catch {
      return true;
    }
  };

  const groupGone = (): boolean => {
    if (!safePid) return true;
    try {
      signalProcessGroup(pid, 0);
      return false;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
    }
  };

  const terminateWindowsTree = Effect.gen(function* () {
    if (hasExited() || !safePid) return;
    const taskkill = yield* spawner
      .spawn(
        ChildProcess.make(
          windowsSystem32Path(yield* HostProcess.Environment, "taskkill.exe"),
          ["/PID", String(pid), "/T", "/F"],
          { extendEnv: false },
        ),
      )
      .pipe(Effect.orElseSucceed(() => undefined));
    if (taskkill !== undefined) {
      yield* taskkill.exitCode.pipe(Effect.ignore, Effect.timeoutOption(TERMINATION_GRACE));
    }
  });

  const terminate =
    platform === "win32"
      ? terminateWindowsTree.pipe(Effect.scoped, Effect.ignore, Effect.uninterruptible)
      : terminateAtomicProcess({ kill, hasExited, groupGone }).pipe(
          Effect.ignore,
          Effect.uninterruptible,
        );

  yield* Effect.addFinalizer(() => terminate);
  yield* child.exitStatus.pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        Deferred.fail(exitStatus, new AtomicRpcError({ operation: "exit", cause })),
      onSuccess: (status) =>
        Effect.sync(() => {
          childExited = true;
        }).pipe(Effect.andThen(Deferred.succeed(exitStatus, status))),
    }),
    Effect.forkIn(scope),
  );

  // consume owns the per-line span, including recursive chunk routing.
  const route = Effect.fnUntraced(function* (
    record: Record<string, unknown>,
  ): Effect.fn.Return<void> {
    if (record["type"] === "ready") {
      chunks = noteRpcReady(chunks, record["maxReassembledFrameBytes"]);
      return;
    }
    if (record["type"] === "rpc_chunk") {
      const pushed = pushRpcChunk(chunks, record);
      chunks = pushed.state;
      if (pushed.error !== undefined) {
        return yield* failTransport(
          new AtomicRpcError({ operation: "read", detail: pushed.error }),
        );
      }
      if (pushed.json === undefined) return;
      const decoded = parseRecord(pushed.json);
      if (decoded === undefined) {
        return yield* failTransport(
          new AtomicRpcError({
            operation: "read",
            detail: "Atomic RPC chunk did not reassemble to JSON.",
          }),
        );
      }
      return yield* route(decoded);
    }
    if (record["type"] === "response" && chunks.pending.size > 0) {
      const chunkId = chunks.pending.keys().next().value ?? "unknown";
      return yield* failTransport(
        new AtomicRpcError({
          operation: "read",
          detail: `Received an RPC response before chunk sequence '${chunkId}' completed.`,
        }),
      );
    }
    if (record["type"] === "response" && typeof record["id"] === "string") {
      seenResponse = true;
      const deferred = pending.get(record["id"]);
      if (deferred === undefined) return;
      pending.delete(record["id"]);
      if (record["success"] === false) {
        yield* Deferred.fail(
          deferred,
          new AtomicRpcError({
            operation: typeof record["command"] === "string" ? record["command"] : "response",
            detail:
              typeof record["error"] === "string"
                ? record["error"]
                : "Atomic returned an unsuccessful response.",
          }),
        );
        return;
      }
      yield* Deferred.succeed(deferred, {
        data: record["data"],
        precedingEventSequence: eventSequence,
      });
      return;
    }
    eventSequence += 1;
    yield* Queue.offer(events, record);
  });

  const consume = Effect.fn("AtomicRpc.consume")(function* (line: string) {
    const record = parseRecord(line);
    if (record === undefined) {
      yield* Effect.logDebug("Dropping non-JSON Atomic stdout line.", { lineLength: line.length });
      return;
    }
    yield* route(record);
  });

  yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) => Effect.forEach(frame(chunk), consume, { discard: true })),
    Effect.matchCauseEffect({
      onFailure: (cause) => failTransport(new AtomicRpcError({ operation: "read", cause })),
      onSuccess: Effect.fnUntraced(function* () {
        diagnosingStdoutClose = true;
        const flushed = frame("\n");
        yield* Effect.forEach(flushed, consume, { discard: true });
        const polled = yield* Deferred.poll(exitStatus);
        const status = Option.isSome(polled)
          ? yield* polled.value.pipe(
              Effect.asSome,
              Effect.orElseSucceed(() => Option.none<unknown>()),
            )
          : yield* Deferred.await(exitStatus).pipe(
              Effect.timeoutOption(STDOUT_CLOSE_WAIT),
              Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
              Effect.orElseSucceed(() => Option.none<unknown>()),
            );
        return yield* failTransport(
          new AtomicRpcError({
            operation: "read",
            detail: describeStdoutClosure(Option.isSome(status) ? status.value : undefined),
          }),
        );
      }),
    }),
    Effect.forkIn(scope),
  );

  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      chunk.trim().length === 0
        ? Effect.void
        : Effect.logDebug("Atomic stderr", { stderrLength: chunk.length }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catchCause((cause) =>
      diagnosingStdoutClose
        ? Effect.void
        : failTransport(new AtomicRpcError({ operation: "write", cause })),
    ),
    Effect.forkIn(scope),
  );

  const send = Effect.fn("AtomicRpc.send")(function* (record: Record<string, unknown>) {
    const accepted = yield* Queue.offer(
      outgoing,
      new TextEncoder().encode(`${encodeJsonLine(record)}\n`),
    );
    if (!accepted) return yield* Deferred.await(transportDown);
  });

  const request = Effect.fn("AtomicRpc.request")(function* (
    record: Record<string, unknown>,
    timeout?: Duration.Input,
  ) {
    const budget = decodedTimeout(timeout ?? (seenResponse ? STEADY_TIMEOUT : STARTUP_TIMEOUT));
    const millis = timeoutMillis(budget);
    if (millis === undefined && Duration.isFinite(budget)) {
      return yield* new AtomicRpcError({
        operation: String(record["type"] ?? "request"),
        detail: "Atomic RPC timeout is not a safe integer.",
      });
    }
    const id = `t3-${nextRequestId++}`;
    const deferred = yield* Deferred.make<AtomicRpcResponse, AtomicRpcError>();
    pending.set(id, deferred);
    yield* send({ ...record, id }).pipe(
      Effect.tapError(() => Effect.sync(() => pending.delete(id))),
    );
    const waiting = Effect.raceFirst(Deferred.await(deferred), Deferred.await(transportDown));
    return yield* (
      millis === undefined
        ? waiting
        : waiting.pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(millis),
              orElse: () =>
                Effect.fail(
                  new AtomicRpcTimeoutError({
                    operation: String(record["type"] ?? "request"),
                    timeoutMs: millis,
                  }),
                ),
            }),
          )
    ).pipe(
      Effect.onInterrupt(() => Effect.sync(() => pending.delete(id))),
      Effect.onError(() => Effect.sync(() => pending.delete(id))),
    );
  });

  return {
    pid,
    request,
    notify: send,
    events: Stream.fromQueue(events),
    terminate,
  } satisfies AtomicRpcConnection;
});
