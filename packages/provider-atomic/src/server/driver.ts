import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
} from "@t3tools/provider-core/server/driver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";

import { ATOMIC_DISPLAY_NAME, ATOMIC_PACKAGE_NAME, ATOMIC_PROVIDER } from "../identity.ts";
import { AtomicSettings } from "../settings.ts";
import { makeAtomicAdapterV2 } from "./adapter.ts";
import {
  buildInitialAtomicSnapshot,
  checkAtomicProviderStatus,
  unsupportedAtomicTextGeneration,
} from "./status.ts";

const decodeAtomicSettings = Schema.decodeSync(AtomicSettings);

export type AtomicDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | ProviderHost.ProviderHost
  | IdAllocator.IdAllocatorV2;

export const AtomicDriver: ProviderDriver<AtomicSettings, AtomicDriverEnv> = {
  driverKind: ATOMIC_PROVIDER,
  metadata: {
    displayName: ATOMIC_DISPLAY_NAME,
    supportsMultipleInstances: true,
  },
  configSchema: AtomicSettings,
  defaultConfig: () => decodeAtomicSettings({}),
  create: Effect.fn("AtomicDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const home = yield* HostProcess.HomeDirectory;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: ATOMIC_PROVIDER,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: ATOMIC_PROVIDER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, home),
      agentDir: expandHomePath(config.agentDir, home),
    } satisfies AtomicSettings;
    const maintenance = makeManualOnlyProviderMaintenanceCapabilities({
      provider: ATOMIC_PROVIDER,
      packageName: ATOMIC_PACKAGE_NAME,
      manualCommand: `npm install -g ${ATOMIC_PACKAGE_NAME}`,
    });
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<AtomicSettings>>({
      resolveMaintenance: () => Effect.succeed(maintenance),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialAtomicSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkAtomicProviderStatus({
        settings: effectiveConfig,
        cwd: host.paths.cwd,
        environment: processEnv,
      }).pipe(
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: ATOMIC_PROVIDER,
            instanceId,
            detail: "Failed to build the Atomic provider snapshot.",
            cause,
          }),
      ),
    );
    const orchestrationAdapter = yield* makeAtomicAdapterV2({
      instanceId,
      settings: effectiveConfig,
      environment: processEnv,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: ATOMIC_PROVIDER,
            instanceId,
            detail: "Failed to build the Atomic orchestration adapter.",
            cause,
          }),
      ),
    );
    return {
      instanceId,
      driverKind: ATOMIC_PROVIDER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedAtomicTextGeneration,
    };
  }),
};
