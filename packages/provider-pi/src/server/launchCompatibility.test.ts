// oxlint-disable effecttsgo/node-builtin-import -- Expected expanded paths must use the host's path separator.
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { resolvePiLaunchArgs } from "./mcpInjection.ts";
import { resolvePiEnvironment } from "./environment.ts";

it("honors imported Pi trust choices while preserving explicit launch flags and native defaults", () => {
  assert.deepEqual(resolvePiLaunchArgs("--skill review"), {
    ok: true,
    args: ["--skill", "review"],
  });
  assert.deepEqual(resolvePiLaunchArgs("--skill review", false), {
    ok: true,
    args: ["--no-approve", "--skill", "review"],
  });
  assert.deepEqual(resolvePiLaunchArgs("--skill review", true), {
    ok: true,
    args: ["--approve", "--skill", "review"],
  });
  for (const flag of ["--approve", "-a", "--no-approve", "-na"]) {
    for (const trust of [false, true]) {
      assert.deepEqual(resolvePiLaunchArgs(`${flag} --skill review`, trust), {
        ok: true,
        args: [flag, "--skill", "review"],
      });
    }
  }
  assert.deepEqual(resolvePiLaunchArgs("--system-prompt '--approve'", false), {
    ok: true,
    args: ["--no-approve", "--system-prompt", "--approve"],
  });
});

it.effect(
  "expands named and environment Pi directories under the owning home without losing a session override",
  () =>
    Effect.gen(function* () {
      const home = yield* HostProcess.HomeDirectory;
      const platform = yield* HostProcess.Platform;
      const environment = {
        ...(platform === "win32" ? { USERPROFILE: home } : { HOME: home }),
        PI_CODING_AGENT_DIR: "~/.pi/work",
        PI_CODING_AGENT_SESSION_DIR: "~/recorded-sessions",
      };
      assert.deepEqual(yield* resolvePiEnvironment(undefined, environment), {
        ...environment,
        PI_CODING_AGENT_DIR: NodePath.join(home, ".pi", "work"),
        PI_CODING_AGENT_SESSION_DIR: NodePath.join(home, "recorded-sessions"),
      });
      assert.deepEqual(yield* resolvePiEnvironment({ agentDir: "~/alternate-pi" }, environment), {
        ...environment,
        PI_CODING_AGENT_DIR: NodePath.join(home, "alternate-pi"),
        PI_CODING_AGENT_SESSION_DIR: NodePath.join(home, "recorded-sessions"),
      });
      assert.deepEqual(yield* resolvePiEnvironment({ agentDir: "" }, {}), {});
      assert.equal(environment.PI_CODING_AGENT_DIR, "~/.pi/work");
    }),
);
