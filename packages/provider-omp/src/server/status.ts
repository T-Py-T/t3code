import type { ServerProviderModel } from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { providerModelsFromSettings } from "@t3tools/provider-core/server/snapshotProbe";
import {
  parseGenericCliVersion,
  spawnAndCollect,
  type ProviderProbeResult,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";

import type { OmpSettings } from "../settings.ts";
import { parseOmpDiscoveredCommands, type OmpDiscoveredCatalog } from "./commands.ts";
import { OMP_DISPLAY_NAME, OMP_MINIMUM_VERSION } from "./identity.ts";
import type { OmpRpcConnection } from "./rpc.ts";
import { isOmpRecord, ompString } from "./records.ts";
import { thinkingCapabilitiesForOmpModel } from "./thinking.ts";

export interface OmpCatalog {
  readonly models: readonly ServerProviderModel[];
  readonly commands: OmpDiscoveredCatalog;
}

const UNKNOWN_AUTH = { status: "unknown" as const, canLogout: false };

export function classifyOmpVersion(
  version: string | null,
): Pick<ProviderProbeResult, "status" | "message"> {
  if (version === null) {
    return {
      status: "warning",
      message: `${OMP_DISPLAY_NAME} version was not reported. ${OMP_MINIMUM_VERSION} or newer is required.`,
    };
  }
  if (compareSemverVersions(version, OMP_MINIMUM_VERSION) < 0) {
    return {
      status: "error",
      message: `${OMP_DISPLAY_NAME} ${version} is older than ${OMP_MINIMUM_VERSION}.`,
    };
  }
  return {
    status: "ready",
    message: `${OMP_DISPLAY_NAME} ${version} meets ${OMP_MINIMUM_VERSION}.`,
  };
}

export const checkOmpProviderStatus = Effect.fn("checkOmpProviderStatus")(function* (input: {
  readonly settings: Pick<OmpSettings, "enabled" | "binaryPath">;
  readonly env: NodeJS.ProcessEnv;
}) {
  if (!input.settings.enabled) {
    return {
      installed: false,
      version: null,
      status: "warning",
      auth: UNKNOWN_AUTH,
      message: `${OMP_DISPLAY_NAME} is off.`,
    } satisfies ProviderProbeResult;
  }
  const collected = yield* spawnAndCollect(
    input.settings.binaryPath,
    ChildProcess.make(input.settings.binaryPath, ["--version"], {
      env: input.env,
      extendEnv: false,
    }),
  ).pipe(Effect.result);
  if (collected._tag === "Failure") {
    return {
      installed: false,
      version: null,
      status: "error",
      auth: UNKNOWN_AUTH,
      message: `${OMP_DISPLAY_NAME} binary was not found or could not be started.`,
    } satisfies ProviderProbeResult;
  }
  const version = parseGenericCliVersion(
    `${collected.success.stdout}\n${collected.success.stderr}`,
  );
  const classified = classifyOmpVersion(version);
  return {
    installed: collected.success.code === 0 || version !== null,
    version,
    auth: UNKNOWN_AUTH,
    ...classified,
  } satisfies ProviderProbeResult;
});

function modelFromRecord(
  value: unknown,
  fallbackDefault: boolean,
): ServerProviderModel | undefined {
  if (!isOmpRecord(value)) return undefined;
  const provider = ompString(value, "provider");
  const id = ompString(value, "id") ?? ompString(value, "modelId");
  if (provider === undefined || id === undefined) return undefined;
  const slug = `${provider}/${id}`;
  const name = ompString(value, "name") ?? slug;
  return {
    slug,
    name,
    isCustom: false,
    ...(value.isDefault === true || fallbackDefault ? { isDefault: true } : {}),
    capabilities: thinkingCapabilitiesForOmpModel(value),
  };
}

/**
 * Negotiation is first. A scripted connection can prove the order; the model
 * list itself is not a recorded catalog until a real binary is captured.
 */
export const discoverOmpCatalog = Effect.fn("discoverOmpCatalog")(function* (
  connection: OmpRpcConnection,
  customModels: OmpSettings["customModels"],
) {
  const negotiated = yield* connection.request({ type: "negotiate_protocol", protocolVersion: 2 });
  if (!negotiated.success) {
    return yield* Effect.fail(negotiated.error ?? "Oh My Pi refused protocol v2.");
  }
  const state = yield* connection.request({ type: "get_state" });
  const modelsResponse = yield* connection.request({ type: "get_available_models" });
  const commandsResponse = yield* connection.request({ type: "get_available_commands" });
  const rawModels = isOmpRecord(modelsResponse.data)
    ? modelsResponse.data.models
    : modelsResponse.data;
  const listed = Array.isArray(rawModels) ? rawModels : [];
  const selected = isOmpRecord(state.data) ? state.data.model : undefined;
  const provider = ompString(selected, "provider");
  const id = ompString(selected, "id") ?? ompString(selected, "modelId");
  const defaultSlug =
    provider !== undefined && id !== undefined
      ? `${provider}/${id}`
      : typeof selected === "string"
        ? selected
        : undefined;
  const discovered = listed.flatMap((entry, index) => {
    const model = modelFromRecord(entry, listed.length === 1 && index === 0);
    return model === undefined ? [] : [model];
  });
  const models = providerModelsFromSettings(
    discovered.length === 0
      ? [
          {
            slug: "default",
            name: "Default",
            isCustom: false,
            isDefault: true,
            capabilities: thinkingCapabilitiesForOmpModel(
              selected,
              isOmpRecord(state.data) ? state.data.thinkingLevels : undefined,
            ),
          },
        ]
      : discovered.map((model) =>
          defaultSlug !== undefined && model.slug === defaultSlug
            ? {
                ...model,
                isDefault: true,
                capabilities: thinkingCapabilitiesForOmpModel(
                  selected,
                  isOmpRecord(state.data) ? state.data.thinkingLevels : undefined,
                ),
              }
            : model,
        ),
    customModels,
    { optionDescriptors: [] },
  );
  return {
    models,
    commands: parseOmpDiscoveredCommands(commandsResponse.data),
  } satisfies OmpCatalog;
});
