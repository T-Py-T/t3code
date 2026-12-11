import type { ModelCapabilities, ProviderOptionChoice } from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";

import { ATOMIC_THINKING_LEVELS, type AtomicThinkingLevel } from "./protocol.ts";

const LABELS: Record<AtomicThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

export const EMPTY_ATOMIC_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

export function thinkingCapabilitiesForAtomicModel(
  model: unknown,
  currentLevel: unknown,
): ModelCapabilities {
  const levels = supportedLevels(model);
  if (levels.length <= 1) return EMPTY_ATOMIC_MODEL_CAPABILITIES;
  const selected =
    typeof currentLevel === "string" && levels.some((level) => level === currentLevel)
      ? currentLevel
      : undefined;
  return createModelCapabilities({
    optionDescriptors: [
      {
        id: "thinking",
        label: "Thinking",
        type: "select",
        options: levels.map((level): ProviderOptionChoice => ({
          id: level,
          label: LABELS[level],
          ...(level === selected ? { isDefault: true } : {}),
        })),
        ...(selected === undefined ? {} : { currentValue: selected }),
      },
    ],
  });
}

function supportedLevels(model: unknown): ReadonlyArray<AtomicThinkingLevel> {
  if (!isRecord(model) || model["reasoning"] !== true) return [];
  const map = isRecord(model["thinkingLevelMap"]) ? model["thinkingLevelMap"] : undefined;
  return ATOMIC_THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
