import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";

import { makeManagedProviders } from "./managedProviders.ts";

it("keeps custom-provider profiles and project trust under the upstream runtime ceiling", () => {
  // Preserved profiles can choose permission hooks, so they must obey the existing launch-setting boundary.
  const managed = makeManagedProviders({}, "approval-required", "darwin");
  const unmanaged = makeManagedProviders({}, undefined, "darwin");
  assert.equal(managed._tag, "Valid");
  assert.equal(unmanaged._tag, "Valid");
  if (managed._tag !== "Valid" || unmanaged._tag !== "Valid") return;

  for (const name of ["atomic", "omp", "pi"]) {
    const driver = ProviderDriverKind.make(name);
    const instanceId = ProviderInstanceId.make(name);
    const instance = { driver, config: { agentDir: "", trustProjectResources: false } };
    const current: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: instance },
    };
    for (const [field, value] of [
      ["agentDir", "~/.custom-profile/agent"],
      ["trustProjectResources", true],
    ] as const) {
      const next: ServerSettings = {
        ...current,
        providerInstances: {
          [instanceId]: { ...instance, config: { ...instance.config, [field]: value } },
        },
      };
      assert.deepEqual(managed.providers.vetWrite(current, next), {
        _tag: "Locked",
        path: `providerInstances.${instanceId}.config.${field}`,
      });
      assert.equal(unmanaged.providers.vetWrite(current, next)._tag, "Allowed");
    }
  }
});

it("keeps native agent-directory overrides from replacing an administrator-pinned profile", () => {
  for (const [name, variable] of [
    ["atomic", "ATOMIC_CODING_AGENT_DIR"],
    ["omp", "PI_CODING_AGENT_DIR"],
    ["pi", "PI_CODING_AGENT_DIR"],
  ] as const) {
    const driver = ProviderDriverKind.make(name);
    const instanceId = ProviderInstanceId.make(name);
    const managed = makeManagedProviders(
      {
        instances: {
          [driver]: {
            locked: true,
            environment: [{ name: variable, value: "/opt/managed-agent-profile" }],
          },
        },
      },
      undefined,
      "darwin",
    );
    assert.equal(managed._tag, "Valid");
    if (managed._tag !== "Valid") return;
    const instance = { driver, config: { agentDir: "~/.personal-profile/agent" } };
    const current: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: instance },
    };
    const effective = managed.providers.applyLimits(current).providerInstances[instanceId];
    assert.deepEqual(effective?.config, {});
    assert.deepEqual(effective?.environment, [
      { name: variable, value: "/opt/managed-agent-profile", sensitive: false },
    ]);
    assert.deepEqual(
      managed.providers.vetWrite(current, {
        ...current,
        providerInstances: {
          [instanceId]: { ...instance, config: { agentDir: "~/.other-profile/agent" } },
        },
      }),
      { _tag: "Locked", path: `providerInstances.${instanceId}.config.agentDir` },
    );
  }
});
