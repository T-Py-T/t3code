import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { PiSettings } from "./settings.ts";

const decode = Schema.decodeSync(PiSettings);

it("retains the fork's saved Pi agent directory and explicit trust choice without changing native defaults", () => {
  const imported = decode({
    agentDir: "/workspace/pi-work",
    trustProjectResources: false,
    launchArgs: "--skill review",
    customModels: ["xai/grok-4.6"],
  });
  assert.deepInclude(imported, {
    agentDir: "/workspace/pi-work",
    trustProjectResources: false,
    launchArgs: "--skill review",
    customModels: ["xai/grok-4.6"],
  });
  assert.notProperty(decode({}), "trustProjectResources");
});
