import { ProviderReplayTranscript, type ProviderReplayEntry } from "@t3tools/contracts";
import { makeReplayRecordingSpawner } from "@t3tools/provider-testing/recordingSpawner";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { OMP_PROTOCOL_VERSION } from "./identity.ts";
import { isOmpRecord } from "./records.ts";
import { makeOmpRpcConnection, OmpRpcError } from "./rpc.ts";

const encodeTranscript = Schema.encodeEffect(Schema.fromJsonString(ProviderReplayTranscript));

export const recordOmpRpcReplay = Effect.fn("OmpReplay.record")(function* (input: {
  readonly binary: string;
  readonly outPath: string;
  readonly version?: string;
  readonly model?: string;
  readonly cwd?: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const live = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cwd =
    input.cwd ?? (yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-omp-replay-" }));
  const entries: Array<ProviderReplayEntry> = [];
  yield* Effect.gen(function* () {
    const connection = yield* makeOmpRpcConnection({
      command: input.binary,
      args: [
        "--mode",
        "rpc",
        "--no-session",
        "--no-extensions",
        "--no-skills",
        "--no-tools",
        "--no-ui",
        ...(input.model === undefined ? [] : ["--model", input.model]),
      ],
      cwd,
      env: input.environment,
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        makeReplayRecordingSpawner(live, entries),
      ),
    );
    const negotiated = yield* connection.request({
      type: "negotiate_protocol",
      protocolVersion: OMP_PROTOCOL_VERSION,
    });
    if (!isOmpRecord(negotiated.data) || negotiated.data.protocolVersion !== OMP_PROTOCOL_VERSION) {
      return yield* new OmpRpcError({
        operation: "record",
        detail: "Oh My Pi did not negotiate the requested RPC protocol.",
      });
    }
    // EOF ends native startup, so keep the production connection open through every correlated reply.
    for (const type of ["get_state", "get_available_models", "get_available_commands"]) {
      yield* connection.request({ type });
    }
  }).pipe(Effect.scoped);
  entries.push({ type: "runtime_exit", status: "success" });
  const transcript: ProviderReplayTranscript = {
    provider: "omp",
    protocol: "omp-rpc",
    version: input.version ?? "unrecorded",
    scenario: "discovery",
    metadata: {
      recordsModelTurn: false,
      transport: "process",
      protocolVersion: OMP_PROTOCOL_VERSION,
    },
    entries,
  };
  const json = yield* encodeTranscript(transcript);
  yield* fileSystem.makeDirectory(path.dirname(input.outPath), { recursive: true });
  yield* fileSystem.writeFileString(input.outPath, `${json}\n`);
  return transcript;
});

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  const value = index < 0 ? undefined : argv[index + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
}

export const runOmpReplayRecorderFromArgv = Effect.fn("OmpReplay.cli")(function* (
  argv: readonly string[],
) {
  if (!argv.includes("--record") || argv.includes("--prompt")) {
    return yield* new OmpRpcError({
      operation: "record",
      detail: "Pass --record to capture discovery only. This recorder does not send prompts.",
    });
  }
  const outPath = flag(argv, "--out");
  if (outPath === undefined) {
    return yield* new OmpRpcError({ operation: "record", detail: "Pass --out <file>." });
  }
  const cwd = flag(argv, "--cwd");
  const version = flag(argv, "--version");
  const model = flag(argv, "--model");
  return yield* recordOmpRpcReplay({
    binary: flag(argv, "--binary") ?? "omp",
    outPath,
    ...(cwd === undefined ? {} : { cwd }),
    ...(version === undefined ? {} : { version }),
    ...(model === undefined ? {} : { model }),
    environment: process.env,
  });
});
