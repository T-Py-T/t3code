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

export const OmpApprovalMode = Schema.Literals(["always-ask", "write", "yolo"]);
export type OmpApprovalMode = typeof OmpApprovalMode.Type;

export const OmpSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("omp").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Oh My Pi binary.",
        providerSettingsForm: { placeholder: "omp", clearWhenEmpty: "omit" },
      }),
    ),
    agentDir: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Agent directory",
        description: "Expanded into PI_CODING_AGENT_DIR. Leave empty for Oh My Pi's own default.",
        providerSettingsForm: { placeholder: "~/.omp/agent", clearWhenEmpty: "omit" },
      }),
    ),
    trustProjectResources: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Trust project resources",
        description:
          "Load ambient project extensions. Off keeps discovery and sessions on --no-extensions.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
    approvalMode: OmpApprovalMode.pipe(
      Schema.withDecodingDefault(Effect.succeed("write")),
      Schema.annotateKey({
        title: "Approval mode",
        description: "Native Oh My Pi approval mode when a thread is not supervised.",
        providerSettingsForm: {
          control: "select",
          // The form clears its first option, so it must match the native default.
          options: [
            { value: "write", label: "Write" },
            { value: "always-ask", label: "Always ask" },
            { value: "yolo", label: "Yolo" },
          ],
          clearWhenEmpty: "omit",
        },
      }),
    ),
    launchArgs: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description:
          "Extra arguments for omp --mode rpc. Session-control flags and positional prompts are rejected.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "agentDir", "trustProjectResources", "approvalMode", "launchArgs"],
  },
);
export type OmpSettings = typeof OmpSettings.Type;
