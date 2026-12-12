import { ProviderReplayTranscript, type ProviderReplayEntry } from "@t3tools/contracts";
import { makeReplayRecordingSpawner } from "@t3tools/provider-testing/recordingSpawner";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ATOMIC_PROTOCOL_EVIDENCE, ATOMIC_DISCOVERY_ARGS } from "./protocol.ts";
import {
  AtomicRpcError,
  makeAtomicRpcConnection,
  type AtomicRpcConnection,
  type AtomicSessionLaunch,
} from "./rpc.ts";

export const ATOMIC_RPC_REPLAY_PROTOCOL = "atomic-rpc";

/** Discovery only. A prompt would start a live model turn, so it is not in this list. */
export const ATOMIC_DISCOVERY_REQUESTS = [
  { type: "get_state" },
  { type: "get_available_models" },
  { type: "get_commands" },
] as const;

export type AtomicReplayConnect = (
  launch: AtomicSessionLaunch,
) => Effect.Effect<AtomicRpcConnection, AtomicRpcError, never>;

const decodeTranscript = Schema.decodeUnknownEffect(ProviderReplayTranscript);
const encodeTranscript = Schema.encodeEffect(Schema.fromJsonString(ProviderReplayTranscript));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function frameLabel(frame: unknown): string | undefined {
  if (!isRecord(frame) || typeof frame["type"] !== "string" || frame["type"].length === 0) {
    return undefined;
  }
  return frame["type"];
}

function readFlag(argv: ReadonlyArray<string>, name: string): string | undefined {
  const index = argv.indexOf(name);
  const value = index === -1 ? undefined : argv[index + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
}

export const recordAtomicRpcReplay = Effect.fn("AtomicReplay.record")(function* (input: {
  readonly binary: string;
  readonly outPath: string;
  readonly scenario: string;
  readonly cwd?: string;
  readonly version?: string;
  readonly model?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly commands?: ReadonlyArray<Record<string, unknown>>;
  readonly connect?: AtomicReplayConnect;
}) {
  if (
    input.commands?.some(
      (command) =>
        !ATOMIC_DISCOVERY_REQUESTS.some((discovery) => discovery.type === command["type"]),
    )
  ) {
    return yield* new AtomicRpcError({
      operation: "record",
      detail: "The Atomic recorder only sends discovery requests.",
    });
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd =
    input.cwd ?? (yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-atomic-replay-" }));
  const commands = input.commands ?? ATOMIC_DISCOVERY_REQUESTS.map((command) => ({ ...command }));
  const entries: Array<ProviderReplayEntry> = [];
  const recorded = yield* Effect.gen(function* () {
    const launch: AtomicSessionLaunch = {
      command: input.binary,
      args: [
        "--mode",
        "rpc",
        ...ATOMIC_DISCOVERY_ARGS,
        "--no-extensions",
        "--no-skills",
        "--no-context-files",
        "--no-mcp",
        ...(input.model === undefined ? [] : ["--model", input.model]),
      ],
      cwd,
      env: { ...input.environment, MISE_OFFLINE: "1" },
    };
    const connection =
      input.connect === undefined
        ? yield* Effect.service(ChildProcessSpawner.ChildProcessSpawner).pipe(
            Effect.flatMap((live) =>
              makeAtomicRpcConnection(launch).pipe(
                Effect.provideService(
                  ChildProcessSpawner.ChildProcessSpawner,
                  makeReplayRecordingSpawner(live, entries),
                ),
              ),
            ),
          )
        : yield* input.connect(launch);
    for (const command of commands) {
      if (input.connect !== undefined) {
        const label = frameLabel(command);
        entries.push({
          type: "expect_outbound",
          ...(label === undefined ? {} : { label }),
          frame: command,
        });
      }
      const response = yield* connection.request(command);
      if (input.connect !== undefined) {
        entries.push({
          type: "emit_inbound",
          label: "substituted-response",
          frame: {
            type: "response",
            command: command["type"],
            data: response.data,
            transport: "substituted",
          },
        });
      }
    }
    entries.push({ type: "runtime_exit", status: "success" });
    return entries;
  }).pipe(Effect.scoped, Effect.result);

  if (recorded._tag === "Failure") {
    return yield* recorded.failure;
  }

  const transcript = {
    provider: "atomic",
    protocol: ATOMIC_RPC_REPLAY_PROTOCOL,
    version: input.version ?? "unrecorded",
    scenario: input.scenario,
    metadata: {
      recordsModelTurn: false,
      transport: input.connect === undefined ? "process" : "substituted",
      protocolEvidence: ATOMIC_PROTOCOL_EVIDENCE,
    },
    entries: recorded.success,
  };
  const encoded = yield* decodeTranscript(transcript);
  const json = yield* encodeTranscript(encoded);
  yield* fileSystem.makeDirectory(path.dirname(input.outPath), { recursive: true });
  yield* fileSystem.writeFileString(input.outPath, `${json}\n`);
  return encoded;
});

export const runAtomicReplayRecorderFromArgv = Effect.fn("AtomicReplay.cli")(function* (
  argv: ReadonlyArray<string>,
) {
  if (argv.includes("--prompt")) {
    return yield* new AtomicRpcError({
      operation: "record",
      detail: "The Atomic recorder does not send prompts.",
    });
  }
  const binary = readFlag(argv, "--binary");
  const outPath = readFlag(argv, "--out");
  if (binary === undefined || outPath === undefined) {
    return yield* new AtomicRpcError({
      operation: "record",
      detail: "Pass --binary and --out. This recorder only runs discovery commands.",
    });
  }
  const cwd = readFlag(argv, "--cwd");
  const version = readFlag(argv, "--version");
  const model = readFlag(argv, "--model");
  return yield* recordAtomicRpcReplay({
    binary,
    outPath,
    scenario: readFlag(argv, "--scenario") ?? "discovery",
    ...(cwd === undefined ? {} : { cwd }),
    ...(version === undefined ? {} : { version }),
    ...(model === undefined ? {} : { model }),
    environment: process.env,
  });
});
