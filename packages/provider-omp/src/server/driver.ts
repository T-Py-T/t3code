import { TextGenerationError, type ServerProvider } from "@t3tools/contracts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
  type ProviderWorkspaceSnapshot,
} from "@t3tools/provider-core/server/driver";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  buildServerProvider,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { OmpSettings } from "../settings.ts";
import { OmpAdapterV2Driver, type OmpAdapterV2DriverEnv } from "./adapter.ts";
import { withOmpBuiltinSlashCommands } from "./commands.ts";
import {
  OMP_BADGE_LABEL,
  OMP_DISPLAY_NAME,
  OMP_MAINTENANCE_PACKAGE,
  OMP_PROVIDER,
} from "./identity.ts";
import { buildOmpDiscoveryArgs, ompProcessEnvironment } from "./launch.ts";
import { makeOmpRpcConnection } from "./rpc.ts";
import { checkOmpProviderStatus, discoverOmpCatalog, type OmpCatalog } from "./status.ts";

const FALLBACK_MODEL = {
  slug: "default",
  name: "Default",
  isCustom: false,
  isDefault: true,
  capabilities: { optionDescriptors: [] },
} as const;

const unsupportedText = (operation: string) =>
  Effect.fail(
    new TextGenerationError({
      operation,
      detail: "Oh My Pi is not an auxiliary text-generation provider.",
    }),
  );

/**
 * The snapshot probe treats a missing flag as supported. Leave it false so
 * commit messages and titles are not sent to Oh My Pi.
 */
export const ompTextGeneration: ProviderTextGeneration = {
  generateTranscriptionPostProcessing: () => unsupportedText("generateTranscriptionPostProcessing"),
  generateCommitMessage: () => unsupportedText("generateCommitMessage"),
  generatePrContent: () => unsupportedText("generatePrContent"),
  generateBranchName: () => unsupportedText("generateBranchName"),
  generateThreadTitle: () => unsupportedText("generateThreadTitle"),
  generateReviewGuide: () => unsupportedText("generateReviewGuide"),
};

function stamp(
  draft: ServerProviderDraft,
  identity: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  },
): ServerProvider {
  return {
    ...draft,
    instanceId: identity.instanceId,
    driver: OMP_PROVIDER,
    supportsTextGeneration: false,
    continuation: { groupKey: identity.continuationGroupKey },
    ...(identity.displayName === undefined ? {} : { displayName: identity.displayName }),
    ...(identity.accentColor === undefined ? {} : { accentColor: identity.accentColor }),
  };
}

const draftFrom = (input: {
  readonly settings: OmpSettings;
  readonly checkedAt: string;
  readonly catalog?: OmpCatalog;
  readonly probe: Parameters<typeof buildServerProvider>[0]["probe"];
}) =>
  buildServerProvider({
    driver: OMP_PROVIDER,
    presentation: {
      displayName: OMP_DISPLAY_NAME,
      badgeLabel: OMP_BADGE_LABEL,
      supportsConversationRollback: false,
      showInteractionModeToggle: false,
      supportedRuntimeModes: ["approval-required", "full-access"],
    },
    enabled: input.settings.enabled,
    checkedAt: input.checkedAt,
    models: input.catalog?.models ?? [FALLBACK_MODEL],
    slashCommands: withOmpBuiltinSlashCommands(input.catalog?.commands.slashCommands ?? []),
    skills: input.catalog?.commands.skills ?? [],
    probe: input.probe,
  });

export type OmpDriverEnv = OmpAdapterV2DriverEnv;

export const OmpDriver: ProviderDriver<OmpSettings, OmpDriverEnv> = {
  driverKind: OMP_PROVIDER,
  metadata: {
    displayName: OMP_DISPLAY_NAME,
    supportsMultipleInstances: true,
  },
  configSchema: OmpSettings,
  defaultConfig: () => OmpAdapterV2Driver.defaultConfig(),
  create: Effect.fn("OmpDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const host = yield* ProviderHost.ProviderHost;
    const home = yield* HostProcess.HomeDirectory;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const processEnv = yield* mergeProviderInstanceEnvironment(environment);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: OMP_PROVIDER,
      instanceId,
    });
    const identity = {
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    };
    const effectiveConfig = { ...config, enabled } satisfies OmpSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({
          provider: OMP_PROVIDER,
          packageName: OMP_MAINTENANCE_PACKAGE,
        }),
      ),
    );
    const orchestrationAdapter = yield* OmpAdapterV2Driver.create({
      instanceId,
      displayName,
      accentColor,
      environment,
      enabled,
      config,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: OMP_PROVIDER,
            instanceId,
            detail: "Could not build the Oh My Pi adapter.",
            cause,
          }),
      ),
    );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const now = () => DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const snapshot = yield* makeManagedServerProvider({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: Effect.fn("OmpDriver.initialSnapshot")(function* (settings) {
        const checkedAt = yield* now();
        return stamp(
          draftFrom({
            settings: settings.provider,
            checkedAt,
            probe: {
              installed: false,
              version: null,
              status: "warning",
              auth: { status: "unknown", canLogout: false },
              message: settings.provider.enabled
                ? `${OMP_DISPLAY_NAME} has not been checked.`
                : `${OMP_DISPLAY_NAME} is off.`,
            },
          }),
          identity,
        );
      }),
      checkProvider: Effect.gen(function* () {
        const checkedAt = yield* now();
        const probe = yield* checkOmpProviderStatus({
          settings: effectiveConfig,
          env: ompProcessEnvironment({
            base: processEnv,
            instanceEnvironment: environment,
            agentDir: effectiveConfig.agentDir,
            home,
          }),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        return stamp(draftFrom({ settings: effectiveConfig, checkedAt, probe }), identity);
      }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: OMP_PROVIDER,
            instanceId,
            detail: "Could not build the Oh My Pi snapshot.",
            cause,
          }),
      ),
    );

    const readWorkspaceSnapshot = Effect.fn("OmpDriver.snapshotForCwd")(function* (
      workspaceCwd: string,
    ) {
      const current = yield* snapshot.getSnapshot;
      if (!effectiveConfig.enabled) return { ...current, slashCommandsPending: false };
      const catalog = yield* Effect.scoped(
        makeOmpRpcConnection({
          command: effectiveConfig.binaryPath,
          args: [...buildOmpDiscoveryArgs(effectiveConfig)],
          cwd: workspaceCwd,
          env: ompProcessEnvironment({
            base: processEnv,
            instanceEnvironment: environment,
            agentDir: effectiveConfig.agentDir,
            home,
          }),
        }).pipe(
          Effect.flatMap((connection) =>
            discoverOmpCatalog(connection, effectiveConfig.customModels),
          ),
        ),
      ).pipe(Effect.result);
      if (catalog._tag === "Failure") {
        return { ...current, slashCommandsPending: true, workspaceModelsPending: true };
      }
      const checkedAt = yield* now();
      return {
        ...stamp(
          draftFrom({
            settings: effectiveConfig,
            checkedAt,
            catalog: catalog.success,
            probe: {
              installed: current.installed,
              version: current.version,
              status: current.status === "disabled" ? "warning" : current.status,
              auth: current.auth,
              ...(current.message === undefined ? {} : { message: current.message }),
            },
          }),
          identity,
        ),
        slashCommandsPending: false,
        workspaceModels: catalog.success.models,
      };
    });

    const snapshotForCwd = (
      workspaceCwd: string,
    ): Effect.Effect<ProviderWorkspaceSnapshot, ProviderDriverError> =>
      readWorkspaceSnapshot(workspaceCwd).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(ProviderHost.ProviderHost, host),
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: OMP_PROVIDER,
              instanceId,
              detail: "Could not discover Oh My Pi workspace commands.",
              cause,
            }),
        ),
      );

    return {
      instanceId,
      driverKind: OMP_PROVIDER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd,
      orchestrationAdapter,
      textGeneration: ompTextGeneration,
    } satisfies ProviderInstance;
  }),
};
