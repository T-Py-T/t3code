import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { OmpRpcRecord } from "./records.ts";
import { makeOmpRpcConnection } from "./rpc.ts";

// The native binary can consult the OS keychain, so these tests replace only the process boundary.
const openTransport = Effect.fnUntraced(function* () {
  const frames = yield* Queue.unbounded<{
    readonly bytes: Uint8Array;
    readonly read: Deferred.Deferred<void>;
  }>();
  const received = yield* Queue.unbounded<OmpRpcRecord>();
  const stdout = Stream.fromQueue(frames).pipe(
    Stream.flatMap((frame) =>
      Stream.concat(
        Stream.make(frame.bytes),
        Stream.fromEffect(Deferred.succeed(frame.read, undefined)).pipe(Stream.drain),
      ),
    ),
  );
  const handle = ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(2_147_483_647),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.die("No real process belongs to this transport fixture."),
    stdin: Sink.forEach((bytes: Uint8Array) =>
      Queue.offer(received, JSON.parse(new TextDecoder().decode(bytes))),
    ),
    stdout,
    stderr: Stream.never,
    all: stdout,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
  const connection = yield* makeOmpRpcConnection({
    command: "omp",
    args: ["--mode", "rpc"],
    cwd: "/sandbox",
    env: {},
  }).pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.succeed(handle)),
    ),
  );
  const emit = Effect.fnUntraced(function* (records: readonly OmpRpcRecord[]) {
    const read = yield* Deferred.make<void>();
    yield* Queue.offer(frames, {
      bytes: new TextEncoder().encode(
        records.map((record) => JSON.stringify(record)).join("\n") + "\n",
      ),
      read,
    });
    yield* Deferred.await(read);
  });
  return { connection, received, emit };
});

describe("Oh My Pi response event barriers", () => {
  // An optional query can fail while its preceding child completion is the only settlement signal.
  it.effect("retains ordered native events through failed responses and request timeouts", () =>
    Effect.gen(function* () {
      const { connection, received, emit } = yield* openTransport();
      const child = {
        type: "subagent_lifecycle",
        payload: { id: "child-1", status: "completed", index: 0, agent: "explore" },
      };
      const dialog = {
        type: "extension_ui_request",
        id: "confirm-1",
        method: "confirm",
        title: "Continue?",
      };
      const failed = yield* connection
        .request({ type: "get_subagents" })
        .pipe(Effect.flip, Effect.forkScoped);
      const query = yield* Queue.take(received);
      yield* emit([
        child,
        dialog,
        {
          type: "response",
          id: query.id,
          command: "get_subagents",
          success: false,
          error: "Query unavailable",
        },
      ]);
      const error = yield* Fiber.join(failed);
      assert.equal(error._tag, "OmpRpcError");
      assert.deepEqual(error.precedingEvents, [child, dialog]);

      const timedOut = yield* connection
        .request({ type: "get_state" }, 500)
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Queue.take(received);
      yield* emit([child]);
      yield* TestClock.adjust(500);
      const timeout = yield* Fiber.join(timedOut);
      assert.equal(timeout._tag, "OmpRpcTimeoutError");
      assert.deepEqual(timeout.precedingEvents, [child]);

      const next = yield* connection.request({ type: "get_state" }).pipe(Effect.forkScoped);
      const nextQuery = yield* Queue.take(received);
      yield* emit([
        { type: "response", id: nextQuery.id, command: "get_state", success: true, data: {} },
      ]);
      assert.deepEqual((yield* Fiber.join(next)).precedingEvents, []);
      yield* emit([{ type: "command_output", text: "after timeout" }]);
      assert.deepEqual(yield* Queue.take(connection.events), {
        type: "command_output",
        text: "after timeout",
      });
    }),
  );
});
