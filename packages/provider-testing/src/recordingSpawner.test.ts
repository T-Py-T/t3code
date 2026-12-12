import type { ProviderReplayEntry } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeReplayRecordingSpawner } from "./recordingSpawner.ts";

// OMP discovery emits a greeting before its correlated reply; replay must retain that order.
const REQUEST = { type: "negotiate_protocol", protocolVersion: 2, id: "discovery-1" };
const READY = {
  type: "ready",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true,
};
const RESPONSE = {
  id: "discovery-1",
  type: "response",
  command: "negotiate_protocol",
  success: true,
  data: { protocolVersion: 2 },
};

describe("makeReplayRecordingSpawner", () => {
  it.effect("records outbound arguments and split native frames in stream order", () =>
    Effect.gen(function* () {
      const entries: Array<ProviderReplayEntry> = [];
      const encoder = new TextEncoder();
      const stdout = encoder.encode(`${JSON.stringify(READY)}\n${JSON.stringify(RESPONSE)}\n`);
      const live = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(999_999_999),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(0),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(stdout.subarray(0, 17), stdout.subarray(17)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
      const args = ["--mode", "rpc", "--no-session"];
      const child = yield* makeReplayRecordingSpawner(live, entries).spawn(
        ChildProcess.make("omp", args),
      );
      const stdin = encoder.encode(`${JSON.stringify(REQUEST)}\n`);
      yield* Stream.run(Stream.make(stdin.subarray(0, 9), stdin.subarray(9)), child.stdin);
      yield* Stream.runDrain(child.stdout);
      assert.deepStrictEqual(entries, [
        {
          type: "expect_outbound",
          label: "process_start",
          frame: { type: "process_start", args },
        },
        { type: "expect_outbound", label: "negotiate_protocol", frame: REQUEST },
        { type: "emit_inbound", label: "ready", frame: READY },
        { type: "emit_inbound", label: "response", frame: RESPONSE },
      ]);
    }),
  );
});
