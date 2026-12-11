import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { OmpSettings } from "../settings.ts";
import { OMP_AGENT_DIR_ENV } from "./identity.ts";
import { buildOmpDiscoveryArgs, buildOmpSessionLaunch, ompProcessEnvironment } from "./launch.ts";
import { classifyOmpVersion } from "./status.ts";

const settings = Schema.decodeSync(OmpSettings)({
  enabled: true,
  trustProjectResources: false,
  approvalMode: "write",
});

describe("Oh My Pi launch", () => {
  it("keeps an untrusted session off extensions and rejects supervised yolo", () => {
    const launched = buildOmpSessionLaunch({
      settings,
      runtimeMode: "approval-required",
      environment: {},
      home: "/home/dev",
    });
    assert.equal(launched.ok, true);
    if (launched.ok) {
      assert.include(launched.plan.args, "--no-extensions");
      assert.deepEqual(
        launched.plan.args.filter((arg) => arg === "--approval-mode" || arg === "always-ask"),
        ["--approval-mode", "always-ask"],
      );
    }
    const yolo = buildOmpSessionLaunch({
      settings: { ...settings, launchArgs: "--yolo" },
      runtimeMode: "approval-required",
      environment: {},
      home: "/home/dev",
    });
    assert.equal(yolo.ok, false);
    assert.deepEqual(buildOmpDiscoveryArgs(settings), [
      "--no-session",
      "--approval-mode",
      "write",
      "--no-extensions",
    ]);
  });

  it("rejects inline session-control overrides without exposing their values", () => {
    for (const launchArgs of [
      "--mode=text",
      "--session=private-session",
      "--resume=private-session",
      "private-prompt",
    ]) {
      const result = buildOmpSessionLaunch({
        settings: { ...settings, launchArgs },
        runtimeMode: "full-access",
        environment: {},
        home: "/home/dev",
      });
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.notInclude(result.message, "private-session");
        assert.notInclude(result.message, "private-prompt");
      }
    }
  });

  it("drops inherited credentials and expands the agent directory", () => {
    const env = ompProcessEnvironment({
      base: { PATH: "/usr/bin", OPENAI_API_KEY: "inherited-credential" },
      instanceEnvironment: [{ name: "OMP_API_KEY", value: "kept", sensitive: false }],
      agentDir: "~/.omp/agent",
      home: "/home/dev",
    });
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.OMP_API_KEY, "kept");
    assert.equal(env[OMP_AGENT_DIR_ENV], "/home/dev/.omp/agent");
    assert.equal(env.PATH, "/usr/bin");
  });

  it("refuses a binary older than the historical minimum", () => {
    assert.equal(classifyOmpVersion("18.0.7").status, "error");
    assert.equal(classifyOmpVersion("18.0.8").status, "ready");
  });
});
