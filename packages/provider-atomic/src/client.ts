import { defineProviderClient } from "@t3tools/provider-core/client";

import { ATOMIC_BADGE_LABEL, ATOMIC_DISPLAY_NAME, ATOMIC_PROVIDER } from "./identity.ts";
import { AtomicSettings } from "./settings.ts";

/**
 * The gray mark is #45475A at 0.72 over #1E1E2E. The icon model has no
 * opacity, so the blend is baked in and stays the same on that background.
 */
const ATOMIC_MARK_GRAY = "#3A3C4E";

export const atomicClient = defineProviderClient({
  driverKind: ATOMIC_PROVIDER,
  label: ATOMIC_DISPLAY_NAME,
  badgeLabel: ATOMIC_BADGE_LABEL,
  settingsSchema: AtomicSettings,
  icon: {
    viewBox: "0 0 32 32",
    fill: { light: "#1E1E2E", dark: "#1E1E2E" },
    paths: [
      {
        d: "M7 0H25A7 7 0 0 1 32 7V25A7 7 0 0 1 25 32H7A7 7 0 0 1 0 25V7A7 7 0 0 1 7 0Z",
      },
      {
        d: "M9 9h14v5h-9v9H9V9Z",
        fill: { light: ATOMIC_MARK_GRAY, dark: ATOMIC_MARK_GRAY },
      },
      {
        d: "M14 9h9v14h-5v-9h-4V9Z",
        fill: { light: "#89B4FA", dark: "#89B4FA" },
      },
      {
        d: "M10.5 10H12.5A0.5 0.5 0 0 1 13 10.5V12.5A0.5 0.5 0 0 1 12.5 13H10.5A0.5 0.5 0 0 1 10 12.5V10.5A0.5 0.5 0 0 1 10.5 10Z",
        fill: { light: "#B4BEFE", dark: "#B4BEFE" },
      },
      {
        d: "M19.5 19H21.5A0.5 0.5 0 0 1 22 19.5V21.5A0.5 0.5 0 0 1 21.5 22H19.5A0.5 0.5 0 0 1 19 21.5V19.5A0.5 0.5 0 0 1 19.5 19Z",
        fill: { light: "#74C7EC", dark: "#74C7EC" },
      },
    ],
  },
});
