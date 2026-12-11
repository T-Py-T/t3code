import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as PlatformError from "effect/PlatformError";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ProviderInstanceId } from "@t3tools/contracts";

import { AtomicSettings } from "../settings.ts";
import { ATOMIC_PACKAGE_NAME } from "../identity.ts";
import { checkAtomicProviderStatus, unsupportedAtomicTextGeneration } from "./status.ts";

const disabled = Schema.decodeSync(AtomicSettings)({ enabled: false });
const enabled = Schema.decodeSync(AtomicSettings)({ enabled: true });

describe("Atomic status", () => {
  it.effect("reports a disabled instance without launching the CLI", () =>
    Effect.gen(function* () {
      let spawned = false;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.sync(() => {
          spawned = true;
          return undefined as never;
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
