/**
 * Shared by the server driver and the client settings form, so it holds only
 * browser-safe schema code.
 */
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const AtomicSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("atomic").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Atomic CLI binary used by this instance.",
        providerSettingsForm: { placeholder: "atomic", clearWhenEmpty: "omit" },
      }),
    ),
    agentDir: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Atomic agent directory",
        description: "Optional ATOMIC_CODING_AGENT_DIR for isolated Atomic configuration.",
        providerSettingsForm: { placeholder: "~/.atomic/agent", clearWhenEmpty: "omit" },
      }),
    ),
    trustProjectResources: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Trust project resources",
        description:
          "Load project-local Atomic workflows, skills, extensions, prompts, and settings for this instance.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
    launchArgs: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description:
          "Additional CLI arguments passed to Atomic RPC sessions. An explicit --approve or --no-approve overrides the project trust switch.",
        providerSettingsForm: { placeholder: "e.g. --offline", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["binaryPath", "agentDir", "trustProjectResources", "launchArgs"] },
);
export type AtomicSettings = typeof AtomicSettings.Type;
