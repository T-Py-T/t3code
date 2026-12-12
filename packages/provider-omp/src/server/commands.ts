import type { ServerProviderSkill, ServerProviderSlashCommand } from "@t3tools/contracts";

import { isOmpRecord, ompString } from "./records.ts";

export const OMP_STEER_COMMAND: ServerProviderSlashCommand = {
  name: "steer",
  description: "Steer the active Oh My Pi turn",
  input: { hint: "Message" },
};

export const OMP_FOLLOW_UP_COMMAND: ServerProviderSlashCommand = {
  name: "follow-up",
  description: "Queue a follow-up on the active Oh My Pi turn",
  input: { hint: "Message" },
};

export interface OmpDiscoveredCatalog {
  readonly slashCommands: readonly ServerProviderSlashCommand[];
  readonly skills: readonly ServerProviderSkill[];
}

export type OmpPromptIntent =
  | { readonly kind: "steer"; readonly message: string }
  | { readonly kind: "followUp"; readonly message: string }
  | { readonly kind: "prompt"; readonly message: string };

export function parseOmpPromptIntent(text: string): OmpPromptIntent {
  const trimmed = text.trim();
  const steer = stripSlash(trimmed, "/steer");
  if (steer !== undefined) return { kind: "steer", message: steer };
  const followUp = stripSlash(trimmed, "/follow-up");
  if (followUp !== undefined) return { kind: "followUp", message: followUp };
  return { kind: "prompt", message: text };
}

function stripSlash(text: string, command: string): string | undefined {
  if (text === command) return "";
  if (!text.startsWith(command)) return undefined;
  const rest = text.slice(command.length);
  if (!/^\s/u.test(rest)) return undefined;
  return rest.trim();
}

export function withOmpBuiltinSlashCommands(
  commands: readonly ServerProviderSlashCommand[],
): readonly ServerProviderSlashCommand[] {
  const names = new Set(commands.map((command) => command.name));
  return [
    ...(names.has("steer") ? [] : [OMP_STEER_COMMAND]),
    ...(names.has("follow-up") ? [] : [OMP_FOLLOW_UP_COMMAND]),
    ...commands,
  ];
}

/**
 * Skill paths of the form omp://skill/<name> are identifiers, not files.
 * A missing filesystem path must not be turned into a local path.
 */
export function synthesizeOmpSkillPath(name: string): string {
  return `omp://skill/${encodeURIComponent(name)}`;
}

export function parseOmpDiscoveredCommands(data: unknown): OmpDiscoveredCatalog {
  const commands = isOmpRecord(data) ? data.commands : data;
  const slashCommands: ServerProviderSlashCommand[] = [];
  const skills: ServerProviderSkill[] = [];
  if (!Array.isArray(commands)) {
    return { slashCommands: withOmpBuiltinSlashCommands([]), skills };
  }
  for (const entry of commands) {
    if (!isOmpRecord(entry)) continue;
    const name = (ompString(entry, "name") ?? ompString(entry, "command") ?? "").replace(
      /^\//u,
      "",
    );
    if (name.length === 0) continue;
    const description = ompString(entry, "description");
    const hint =
      ompString(entry, "input.hint") ??
      ompString(isOmpRecord(entry.input) ? entry.input : undefined, "hint");
    slashCommands.push({
      name,
      ...(description === undefined ? {} : { description }),
      ...(hint === undefined ? {} : { input: { hint } }),
    });
    const skillName = ompString(entry, "skill") ?? (entry.kind === "skill" ? name : undefined);
    if (skillName === undefined) continue;
    const scope = ompString(entry, "scope");
    skills.push({
      name: skillName,
      path: ompString(entry, "path") ?? synthesizeOmpSkillPath(skillName),
      enabled: entry.enabled !== false,
      ...(description === undefined ? {} : { description }),
      ...(scope === undefined ? {} : { scope }),
    });
  }
  return { slashCommands: withOmpBuiltinSlashCommands(slashCommands), skills };
}

export function mergeWorkspaceCatalog<T>(
  previous: T | undefined,
  next: { readonly ok: true; readonly catalog: T } | { readonly ok: false },
): T | undefined {
  return next.ok ? next.catalog : previous;
}
