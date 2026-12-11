import type {
  ProviderInstanceEnvironment,
  ResolvedProviderInstanceEnvironment,
  RuntimeMode,
} from "@t3tools/contracts";

type OmpInstanceEnvironment = ProviderInstanceEnvironment | ResolvedProviderInstanceEnvironment;
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import type { OmpApprovalMode, OmpSettings } from "../settings.ts";
import { OMP_AGENT_DIR_ENV } from "./identity.ts";

const VALUE_FLAGS = new Set([
  "--approval-mode",
  "--extension",
  "--provider",
  "--model",
  "--thinking",
  "--session",
  "--resume",
  "--fork",
  "--name",
  "--mode",
]);

const RESERVED_FLAGS = new Set([
  "--mode",
  "--session",
  "--resume",
  "--fork",
  "--name",
  "--continue",
  "--no-session",
  "-p",
  "--prompt",
]);

/**
 * Inherited credentials the instance did not configure must not reach Oh My Pi.
 * An explicit instance value, including an empty string, is kept.
 */
const CREDENTIAL_ENV_PATTERN = /(?:^|_)(?:API_KEY|API_TOKEN|ACCESS_TOKEN|SECRET|PASSWORD|TOKEN)$/u;

export interface OmpLaunchPlan {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

export type OmpLaunchResult =
  | { readonly ok: true; readonly plan: OmpLaunchPlan }
  | { readonly ok: false; readonly message: string };

export function ompSessionFileId(nativeId: string | null | undefined): string | undefined {
  if (nativeId === undefined || nativeId === null || nativeId.trim().length === 0) {
    return undefined;
  }
  const trimmed = nativeId.trim();
  // switch_session expects a session file path, never a display UUID.
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.endsWith(".jsonl")) {
    return trimmed;
  }
  return undefined;
}

export function resolveOmpApprovalMode(input: {
  readonly runtimeMode: RuntimeMode;
  readonly configured: OmpApprovalMode;
}): OmpApprovalMode | undefined {
  if (input.runtimeMode === "approval-required") return "always-ask";
  if (input.runtimeMode === "full-access") return input.configured;
  return undefined;
}

function walkArgs(
  tokens: readonly string[],
):
  | { readonly ok: true; readonly flags: ReadonlyMap<string, string | true> }
  | { readonly ok: false; readonly message: string } {
  const flags = new Map<string, string | true>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (!token.startsWith("-")) {
      return {
        ok: false,
        message: "Oh My Pi launch arguments cannot include a positional prompt.",
      };
    }
    const inline = token.indexOf("=");
    const flag = inline > 0 ? token.slice(0, inline) : token;
    if (RESERVED_FLAGS.has(flag)) {
      return {
        ok: false,
        message: `Oh My Pi launch arguments cannot override session control (${flag}).`,
      };
    }
    if (inline > 0) {
      flags.set(token.slice(0, inline), token.slice(inline + 1));
      continue;
    }
    if (VALUE_FLAGS.has(token)) {
      const value = tokens[index + 1];
      if (value === undefined || value.startsWith("-")) {
        return { ok: false, message: `Oh My Pi launch argument ${token} needs a value.` };
      }
      flags.set(token, value);
      index += 1;
      continue;
    }
    flags.set(token, true);
  }
  return { ok: true, flags };
}

function supervisedConflict(flags: ReadonlyMap<string, string | true>): string | undefined {
  if (flags.has("--yolo") || flags.has("--auto-approve")) {
    return "A supervised Oh My Pi thread cannot launch with --yolo or --auto-approve.";
  }
  const mode = flags.get("--approval-mode");
  if (typeof mode === "string" && mode !== "always-ask") {
    return "A supervised Oh My Pi thread cannot launch with an approval mode other than always-ask.";
  }
  return undefined;
}

export function buildOmpSessionLaunch(input: {
  readonly settings: OmpSettings;
  readonly runtimeMode: RuntimeMode;
  readonly environment: NodeJS.ProcessEnv;
  readonly instanceEnvironment?: OmpInstanceEnvironment;
  readonly home: string;
}): OmpLaunchResult {
  const approval = resolveOmpApprovalMode({
    runtimeMode: input.runtimeMode,
    configured: input.settings.approvalMode,
  });
  if (approval === undefined) {
    return {
      ok: false,
      message: `Oh My Pi does not support runtime mode ${input.runtimeMode}. Use approval-required or full-access.`,
    };
  }
  const tokens = tokenizeCliArgs(input.settings.launchArgs);
  const walked = walkArgs(tokens);
  if (!walked.ok) return walked;
  if (input.runtimeMode === "approval-required") {
    const conflict = supervisedConflict(walked.flags);
    if (conflict !== undefined) return { ok: false, message: conflict };
  }
  const args = ["--mode", "rpc", ...tokens];
  if (!input.settings.trustProjectResources && !walked.flags.has("--no-extensions")) {
    args.push("--no-extensions");
  }
  if (
    !walked.flags.has("--approval-mode") &&
    !walked.flags.has("--yolo") &&
    !walked.flags.has("--auto-approve")
  ) {
    args.push("--approval-mode", approval);
  }
  return {
    ok: true,
    plan: {
      args,
      env: ompProcessEnvironment({
        base: input.environment,
        ...(input.instanceEnvironment === undefined
          ? {}
          : { instanceEnvironment: input.instanceEnvironment }),
        agentDir: input.settings.agentDir,
        home: input.home,
      }),
    },
  };
}

export function buildOmpDiscoveryArgs(
  settings: Pick<OmpSettings, "trustProjectResources" | "approvalMode">,
): readonly string[] {
  const args = ["--no-session", "--approval-mode", settings.approvalMode];
  if (!settings.trustProjectResources) args.push("--no-extensions");
  return args;
}

export function ompProcessEnvironment(input: {
  readonly base: NodeJS.ProcessEnv;
  readonly instanceEnvironment?: OmpInstanceEnvironment;
  readonly agentDir: string;
  readonly home: string;
}): NodeJS.ProcessEnv {
  const configured = new Set((input.instanceEnvironment ?? []).map((variable) => variable.name));
  const env: NodeJS.ProcessEnv = { ...input.base };
  for (const name of Object.keys(env)) {
    if (configured.has(name) || !CREDENTIAL_ENV_PATTERN.test(name)) continue;
    delete env[name];
  }
  for (const variable of input.instanceEnvironment ?? []) {
    if (typeof variable.value !== "string") continue;
    env[variable.name] = variable.value;
  }
  const agentDir = input.agentDir.trim();
  if (agentDir.length > 0) {
    env[OMP_AGENT_DIR_ENV] = expandHomePath(agentDir, input.home);
  }
  return env;
}
