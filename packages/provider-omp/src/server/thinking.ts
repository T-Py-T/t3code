import type { ModelCapabilities, ModelSelection, ProviderOptionChoice } from "@t3tools/contracts";
import { createModelCapabilities, getModelSelectionStringOptionValue } from "@t3tools/shared/model";

import { isOmpRecord } from "./records.ts";

const OMP_THINKING_LEVELS = [
  "off",
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type OmpThinkingLevel = (typeof OMP_THINKING_LEVELS)[number];

const LABELS: Record<OmpThinkingLevel, string> = {
  off: "Off",
  auto: "Auto",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

export const EMPTY_OMP_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

/**
 * Saved effort may be either reasoningEffort or thinking. A level the live
 * model does not advertise is not sent, so an unsupported xhigh/max cannot
 * fail set_thinking_level.
 */
export function requestedOmpThinkingLevel(
  selection: ModelSelection | null | undefined,
): string | undefined {
  return (
    getModelSelectionStringOptionValue(selection, "reasoningEffort") ??
    getModelSelectionStringOptionValue(selection, "thinking")
  );
}

export function supportedOmpThinkingLevel(
  requested: string | undefined,
  advertised: readonly string[],
): OmpThinkingLevel | undefined {
  if (requested === undefined) return undefined;
  if (!OMP_THINKING_LEVELS.some((level) => level === requested)) return undefined;
  return advertised.find((level): level is OmpThinkingLevel => level === requested);
}

export function advertisedOmpThinkingLevels(
  model: unknown,
  selectors?: unknown,
): readonly OmpThinkingLevel[] {
  if (Array.isArray(selectors))
    return OMP_THINKING_LEVELS.filter((level) => selectors.includes(level));
  if (!isOmpRecord(model) || model.reasoning !== true) return [];
  const thinking = isOmpRecord(model.thinking) ? model.thinking : undefined;
  if (Array.isArray(thinking?.efforts)) {
    const efforts = thinking.efforts;
    return OMP_THINKING_LEVELS.filter(
      (level) => level === "off" || level === "auto" || efforts.includes(level),
    );
  }
  const map = isOmpRecord(model.thinkingLevelMap) ? model.thinkingLevelMap : undefined;
  return OMP_THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level];
    if (mapped === null || (level === "auto" && mapped === undefined)) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

export function thinkingCapabilitiesForOmpModel(
  model: unknown,
  selectors?: unknown,
): ModelCapabilities {
  const levels = advertisedOmpThinkingLevels(model, selectors);
  if (levels.length === 0) return EMPTY_OMP_MODEL_CAPABILITIES;
  return createModelCapabilities({
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Thinking",
        type: "select",
        options: levels.map((level): ProviderOptionChoice => ({
          id: level,
          label: LABELS[level],
          ...(level === "medium" && levels.includes("medium") ? { isDefault: true } : {}),
        })),
      },
    ],
  });
}
