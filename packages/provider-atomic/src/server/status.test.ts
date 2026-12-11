import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as PlatformError from "effect/PlatformError";
import * as Effect from "effect/Effect";
import * as Config from "effect/Config";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ProviderInstanceId } from "@t3tools/contracts";

import { AtomicSettings } from "../settings.ts";
import { ATOMIC_PACKAGE_NAME } from "../identity.ts";
import { checkAtomicProviderStatus, unsupportedAtomicTextGeneration } from "./status.ts";

const decodeSettings = Schema.decodeEffect(AtomicSettings);
const disabled = Schema.decodeSync(AtomicSettings)({ enabled: false });
const enabled = Schema.decodeSync(AtomicSettings)({ enabled: true });

describe("Atomic status", () => {
  it.effect("reports a disabled instance without launching the CLI", () =>
    Effect.gen(function* () {
      let spawned = false;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.suspend(() => {
          spawned = true;
          return Effect.die("Disabled Atomic discovery must not spawn a process.");
        }),
      );
      const snapshot = yield* checkAtomicProviderStatus({
        settings: disabled,
        cwd: "/workspace",
        environment: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      assert.strictEqual(spawned, false);
      assert.strictEqual(snapshot.status, "disabled");
      assert.strictEqual(snapshot.message, "Atomic is disabled in T3 Code settings.");
      assert.strictEqual(snapshot.installed, false);
    }),
  );

  it.effect("reports a missing Atomic CLI as an install error", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
          }),
        ),
      );
      const snapshot = yield* checkAtomicProviderStatus({
        settings: enabled,
        cwd: "/workspace",
        environment: {},
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(NodeServices.layer),
      );
      assert.strictEqual(snapshot.status, "error");
      assert.strictEqual(snapshot.installed, false);
      assert.strictEqual(
        snapshot.message,
        `Atomic CLI (\`atomic\`) is not installed or not on PATH. Install with \`npm install -g ${ATOMIC_PACKAGE_NAME}\`.`,
      );
    }),
  );

  it.live(
    "uses the configured agent directory for version and discovery in two isolated profiles",
    () =>
      Effect.gen(function* () {
        // The peer emits recorded empty-profile RPC shapes; ready discovery does not prove model readiness.
        const fs = yield* FileSystem.FileSystem;
        const searchPath = yield* Config.String("PATH");
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "atomic-discovery-profile-" });
        const binaryPath = path.join(root, "discovery-peer");
        const log = path.join(root, "profiles.log");
        yield* fs.writeFileString(
          binaryPath,
          `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ version: process.argv.includes("--version"), agentDir: process.env.ATOMIC_CODING_AGENT_DIR }) + "\\n");
if (process.argv.includes("--version")) { console.log("Atomic 0.10.14"); process.exit(0); }
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  const data = request.type === "get_state" ? { isStreaming: false, sessionId: "01a2645c-8be6-7415-899a-cdb9af200102" } : request.type === "get_available_models" ? { models: [] } : { commands: [] };
  console.log(JSON.stringify({ type: "response", id: request.id, command: request.type, success: true, data }));
}
`,
        );
        yield* fs.chmod(binaryPath, 0o700);
        for (const profile of ["profile-a", "profile-b"]) {
          const agentDir = path.join(root, profile);
          yield* fs.makeDirectory(agentDir);
          const snapshot = yield* checkAtomicProviderStatus({
            settings: yield* decodeSettings({
              enabled: true,
              binaryPath,
              agentDir,
            }),
            cwd: root,
            environment: {
              PATH: searchPath,
              ATOMIC_CODING_AGENT_DIR: path.join(root, "ambient"),
            },
          });
          assert.strictEqual(snapshot.status, "ready");
          assert.strictEqual(snapshot.auth.status, "unknown");
        }
        const lines = (yield* fs.readFileString(log)).trim().split("\n");
        assert.deepStrictEqual(
          lines.map((line): unknown => JSON.parse(line)),
          [
            { version: true, agentDir: path.join(root, "profile-a") },
            { version: false, agentDir: path.join(root, "profile-a") },
            { version: true, agentDir: path.join(root, "profile-b") },
            { version: false, agentDir: path.join(root, "profile-b") },
          ],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails closed for application text generation", () =>
    Effect.gen(function* () {
      const error = yield* unsupportedAtomicTextGeneration
        .generateThreadTitle({
          cwd: "/workspace",
          message: "hello",
          modelSelection: { instanceId: ProviderInstanceId.make("atomic"), model: "default" },
        })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "TextGenerationError");
      assert.strictEqual(error.detail, "Atomic does not provide application text generation.");
    }),
  );
});
