import {
  type ServerProviderModel,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
  TextGenerationError,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

import {
  buildServerProvider,
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  providerProbeEnvironment,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";

import { ATOMIC_DISPLAY_NAME, ATOMIC_PACKAGE_NAME, ATOMIC_PROVIDER } from "../identity.ts";
import type { AtomicSettings } from "../settings.ts";
import { ATOMIC_CAPABILITIES } from "./capabilities.ts";
import { ATOMIC_DISCOVERY_ARGS, isRecord } from "./protocol.ts";
import { makeAtomicRpcConnection } from "./rpc.ts";
import { EMPTY_ATOMIC_MODEL_CAPABILITIES, thinkingCapabilitiesForAtomicModel } from "./thinking.ts";

const VERSION_TIMEOUT = Duration.seconds(4);

const AtomicModel = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  provider: Schema.String,
  reasoning: Schema.optional(Schema.Boolean),
  thinkingLevelMap: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const AtomicModelsData = Schema.Struct({ models: Schema.Array(AtomicModel) });
const AtomicStateData = Schema.Struct({
  model: Schema.optional(Schema.NullOr(AtomicModel)),
  thinkingLevel: Schema.optional(Schema.String),
});
const AtomicCommand = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  source: Schema.optional(Schema.String),
  location: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  input: Schema.optional(Schema.Struct({ hint: Schema.optional(Schema.String) })),
});
const AtomicCommandsData = Schema.Struct({ commands: Schema.Array(AtomicCommand) });

const decodeModels = Schema.decodeUnknownOption(AtomicModelsData);
const decodeState = Schema.decodeUnknownOption(AtomicStateData);
const decodeCommands = Schema.decodeUnknownOption(AtomicCommandsData);

export const ATOMIC_PRESENTATION = {
  displayName: ATOMIC_DISPLAY_NAME,
  badgeLabel: "Early Access" as const,
  showInteractionModeToggle: false,
  supportedRuntimeModes: ["full-access" as const],
  supportsConversationRollback: false,
};

const FALLBACK_MODEL: ServerProviderModel = {
  slug: "default",
  name: "Atomic default",
  isCustom: false,
  supportsTextGeneration: false,
  capabilities: EMPTY_ATOMIC_MODEL_CAPABILITIES,
};

function withoutTextGeneration(model: ServerProviderModel): ServerProviderModel {
  return { ...model, supportsTextGeneration: false };
}

function modelsFromRpc(input: {
  readonly models: ReadonlyArray<typeof AtomicModel.Type>;
  readonly defaultModel?: typeof AtomicModel.Type | null;
  readonly thinkingLevel?: string;
}): ReadonlyArray<ServerProviderModel> {
  const defaultSlug =
    input.defaultModel === undefined || input.defaultModel === null
      ? undefined
      : `${input.defaultModel.provider}/${input.defaultModel.id}`;
  const seen = new Set<string>();
  const models: ServerProviderModel[] = [];
  for (const model of input.models) {
    const slug = `${model.provider}/${model.id}`;
    if (seen.has(slug)) continue;
    seen.add(slug);
    const name = model.name?.trim();
    models.push(
      withoutTextGeneration({
        slug,
        name: name !== undefined && name.length > 0 ? name : model.id,
        subProvider: model.provider,
        isCustom: false,
        ...(slug === defaultSlug ? { isDefault: true } : {}),
        capabilities: thinkingCapabilitiesForAtomicModel(model, input.thinkingLevel),
      }),
    );
  }
  return models;
}

function commandsFromRpc(commands: ReadonlyArray<typeof AtomicCommand.Type>): {
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
} {
  const slashCommands = commands.flatMap((command) => {
    const name = command.name.trim();
    if (name.length === 0 || name === "t3-workflow-action") return [];
    const description = command.description?.trim();
    const hint = command.input?.hint?.trim();
    return [
      {
        name,
        ...(description !== undefined && description.length > 0 ? { description } : {}),
        ...(hint !== undefined && hint.length > 0 ? { input: { hint } } : {}),
      },
    ];
  });
  const skills = commands.flatMap((command) => {
    if (command.source !== "skill" || command.path === undefined || command.path.length === 0) {
      return [];
    }
    const name = command.name.replace(/^skill:/u, "").trim();
    if (name.length === 0) return [];
    const description = command.description?.trim();
    return [
      {
        name,
        path: command.path,
        enabled: true,
        ...(description !== undefined && description.length > 0 ? { description } : {}),
        ...(command.location !== undefined && command.location.length > 0
          ? { scope: command.location }
          : {}),
      },
    ];
  });
  return { slashCommands, skills };
}

function snapshot(input: {
  readonly settings: AtomicSettings;
  readonly checkedAt: string;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly slashCommands?: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills?: ReadonlyArray<ServerProviderSkill>;
  readonly installed: boolean;
  readonly version: string | null;
  readonly status: "ready" | "warning" | "error";
  readonly message?: string;
}): ServerProviderDraft {
  return buildServerProvider({
    driver: ATOMIC_PROVIDER,
    presentation: ATOMIC_PRESENTATION,
    enabled: input.settings.enabled,
    checkedAt: input.checkedAt,
    models: input.models.map(withoutTextGeneration),
    ...(input.slashCommands === undefined ? {} : { slashCommands: input.slashCommands }),
    ...(input.skills === undefined ? {} : { skills: input.skills }),
    probe: {
      installed: input.installed,
      version: input.version,
      status: input.status,
      auth: { status: "unknown" },
      ...(input.message === undefined ? {} : { message: input.message }),
    },
  });
}

export const buildInitialAtomicSnapshot = (settings: AtomicSettings) =>
  Effect.map(DateTime.now, (now) =>
    snapshot({
      settings,
      checkedAt: DateTime.formatIso(now),
      models: providerModelsFromSettings(
        [FALLBACK_MODEL],
        settings.customModels,
        EMPTY_ATOMIC_MODEL_CAPABILITIES,
      ),
      installed: settings.enabled,
      version: null,
      status: "warning",
      message: settings.enabled
        ? "Checking Atomic CLI availability."
        : "Atomic is disabled in T3 Code settings.",
    }),
  );

export const checkAtomicProviderStatus = Effect.fn("AtomicStatus.check")(function* (input: {
  readonly settings: AtomicSettings;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = providerModelsFromSettings(
    [FALLBACK_MODEL],
    input.settings.customModels,
    EMPTY_ATOMIC_MODEL_CAPABILITIES,
  );
  if (!input.settings.enabled) {
    return snapshot({
      settings: input.settings,
      checkedAt,
      models: fallbackModels,
      installed: false,
      version: null,
      status: "warning",
      message: "Atomic is disabled in T3 Code settings.",
    });
  }

  const binaryPath = input.settings.binaryPath.length > 0 ? input.settings.binaryPath : "atomic";
  const probeEnv = providerProbeEnvironment({
    ...input.environment,
    ...(input.settings.agentDir.trim().length === 0
      ? {}
      : { ATOMIC_CODING_AGENT_DIR: input.settings.agentDir }),
  });
  const versionResult = yield* spawnAndCollect(
    binaryPath,
    ChildProcess.make(binaryPath, ["--version"], {
      cwd: input.cwd,
      env: probeEnv,
      extendEnv: false,
    }),
  ).pipe(Effect.timeoutOption(VERSION_TIMEOUT), Effect.result);

  if (versionResult._tag === "Failure") {
    const missing = isCommandMissingCause(versionResult.failure);
    return snapshot({
      settings: input.settings,
      checkedAt,
      models: fallbackModels,
      installed: false,
      version: null,
      status: "error",
      message: missing
        ? `Atomic CLI (\`atomic\`) is not installed or not on PATH. Install with \`npm install -g ${ATOMIC_PACKAGE_NAME}\`.`
        : "Failed to execute Atomic CLI health check.",
    });
  }
  if (Option.isNone(versionResult.success)) {
    return snapshot({
      settings: input.settings,
      checkedAt,
      models: fallbackModels,
      installed: false,
      version: null,
      status: "error",
      message: "Atomic CLI timed out while running --version.",
    });
  }
  const version = parseGenericCliVersion(
    `${versionResult.success.value.stdout}\n${versionResult.success.value.stderr}`,
  );
  if (versionResult.success.value.code !== 0) {
    return snapshot({
      settings: input.settings,
      checkedAt,
      models: fallbackModels,
      installed: true,
      version,
      status: "error",
      message: "Atomic CLI --version failed.",
    });
  }

  const discovered = yield* Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* makeAtomicRpcConnection({
        command: binaryPath,
        args: ["--mode", "rpc", ...ATOMIC_DISCOVERY_ARGS],
        cwd: input.cwd,
        env: probeEnv,
      });
      return yield* Effect.all(
        [
          connection.request({ type: "get_state" }),
          connection.request({ type: "get_available_models" }),
          connection.request({ type: "get_commands" }),
        ],
        { concurrency: 3 },
      );
    }),
  ).pipe(Effect.result);

  if (discovered._tag === "Failure") {
    return snapshot({
      settings: input.settings,
      checkedAt,
      models: fallbackModels,
      installed: true,
      version,
      status: "error",
      message: "Atomic RPC model discovery failed.",
    });
  }
  const [stateResponse, modelsResponse, commandsResponse] = discovered.success;
  const state = Option.getOrUndefined(decodeState(stateResponse.data));
  const models = Option.getOrUndefined(decodeModels(modelsResponse.data));
  const commands = Option.getOrUndefined(decodeCommands(commandsResponse.data));
  const mapped = commandsFromRpc(commands?.commands ?? []);
  const reported = modelsFromRpc({
    models: models?.models ?? [],
    ...(state?.model === undefined ? {} : { defaultModel: state.model }),
    ...(state?.thinkingLevel === undefined ? {} : { thinkingLevel: state.thinkingLevel }),
  });
  return snapshot({
    settings: input.settings,
    checkedAt,
    models:
      reported.length > 0
        ? providerModelsFromSettings(
            reported,
            input.settings.customModels,
            EMPTY_ATOMIC_MODEL_CAPABILITIES,
          )
        : fallbackModels,
    slashCommands: mapped.slashCommands,
    skills: mapped.skills,
    installed: true,
    version,
    status: "ready",
  });
});

export const ATOMIC_CAPABILITIES_FOR_STATUS = ATOMIC_CAPABILITIES;

export const unsupportedAtomicTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Atomic does not provide application text generation.",
      }),
    );
  return {
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
  };
})();

export function atomicRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}
