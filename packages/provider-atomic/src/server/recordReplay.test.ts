import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderReplayTranscript } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ATOMIC_PROTOCOL_EVIDENCE } from "./protocol.ts";
import { AtomicRpcError } from "./rpc.ts";
import {
  ATOMIC_RPC_REPLAY_PROTOCOL,
  recordAtomicRpcReplay,
  runAtomicReplayRecorderFromArgv,
} from "./recordReplay.ts";

const decodeTranscript = Schema.decodeEffect(Schema.fromJsonString(ProviderReplayTranscript));
const isRpcError = Schema.is(AtomicRpcError);

describe("Atomic replay recorder", () => {
  it.effect("rejects work commands before opening a connection", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "atomic-replay-" });
      const outPath = path.join(root, "forbidden.json");
      for (const type of ["prompt", "steer", "follow_up", "bash", "set_model"]) {
        let connected = false;
        const error = yield* recordAtomicRpcReplay({
          binary: "atomic",
          outPath,
          scenario: "discovery",
          commands: [{ type, message: "hello" }],
          connect: () =>
            Effect.sync(() => {
              connected = true;
            }).pipe(Effect.andThen(Effect.die("Discovery must not start work."))),
        }).pipe(Effect.flip);
        assert.strictEqual(connected, false);
        assert.strictEqual(yield* fileSystem.exists(outPath), false);
        assert.ok(isRpcError(error));
        if (isRpcError(error)) {
          assert.strictEqual(error.detail, "The Atomic recorder only sends discovery requests.");
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not write a transcript when discovery fails", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "atomic-replay-" });
      const outPath = path.join(root, "discovery.json");
      const error = yield* recordAtomicRpcReplay({
        binary: "atomic",
        outPath,
        scenario: "discovery",
        cwd: root,
        connect: () =>
          Effect.fail(
            new AtomicRpcError({ operation: "spawn", detail: "Atomic CLI is not available." }),
          ),
      }).pipe(Effect.flip);
      assert.strictEqual(yield* fileSystem.exists(outPath), false);
      assert.ok(isRpcError(error));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("labels a substituted discovery transcript as not a model turn", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "atomic-replay-" });
      const outPath = path.join(root, "discovery.json");
      const seen: string[] = [];
      const transcript = yield* recordAtomicRpcReplay({
        binary: "atomic",
        outPath,
        scenario: "discovery",
        cwd: root,
        connect: () =>
          Effect.succeed({
            pid: 999_999_999,
            request: (record) =>
              Effect.sync(() => {
                seen.push(String(record["type"]));
                return { data: { substituted: true }, precedingEventSequence: 0 };
              }),
            notify: () => Effect.void,
            events: Stream.empty,
            terminate: Effect.void,
          }),
      });
      assert.deepStrictEqual(seen, ["get_state", "get_available_models", "get_commands"]);
      assert.strictEqual(transcript.protocol, ATOMIC_RPC_REPLAY_PROTOCOL);
      assert.strictEqual(transcript.metadata?.["recordsModelTurn"], false);
      assert.strictEqual(transcript.metadata?.["transport"], "substituted");
      assert.deepStrictEqual(transcript.metadata?.["protocolEvidence"], ATOMIC_PROTOCOL_EVIDENCE);
      assert.strictEqual(
        transcript.entries.some((entry) => entry.type !== "runtime_exit" && isPrompt(entry.frame)),
        false,
      );
      const reread = yield* decodeTranscript(yield* fileSystem.readFileString(outPath));
      assert.strictEqual(reread.scenario, "discovery");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a prompt flag on the recorder command line", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "atomic-replay-" });
      const error = yield* runAtomicReplayRecorderFromArgv([
        "--binary",
        "atomic",
        "--out",
        path.join(root, "discovery.json"),
        "--prompt",
      ]).pipe(Effect.flip);
      assert.ok(isRpcError(error));
      if (isRpcError(error)) {
        assert.strictEqual(error.detail, "The Atomic recorder does not send prompts.");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

function isPrompt(frame: unknown): boolean {
  return typeof frame === "object" && frame !== null && "type" in frame && frame.type === "prompt";
}
