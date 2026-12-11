// @effect-diagnostics nodeBuiltinImport:off
// The open spy swaps real directories at the syscall boundary instead of relying on timing.
import * as NodeFSP from "node:fs/promises";
import { vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  ATOMIC_WORKFLOW_SOURCE_MAX_BYTES,
  AtomicWorkflowSourceError,
  readAtomicWorkflowSource,
} from "./workflowSource.ts";

vi.mock("node:fs/promises", { spy: true });

const isSourceError = Schema.is(AtomicWorkflowSourceError);

function setup() {
  vi.mocked(NodeFSP.open).mockClear();
}

describe("readAtomicWorkflowSource", () => {
  it.effect("rejects a workflow root linked outside its workspace", () =>
    Effect.gen(function* () {
      setup();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "atomic-workflow-source-" });
      const atomic = path.join(root, ".atomic");
      const outside = path.join(root, "outside");
      yield* fileSystem.makeDirectory(atomic);
      yield* fileSystem.makeDirectory(outside);
      yield* fileSystem.writeFileString(
        path.join(outside, "stage.ts"),
        "export const outside = true;\n",
      );
      const workflows = path.join(atomic, "workflows");
      yield* fileSystem.symlink(outside, workflows);
      const error = yield* readAtomicWorkflowSource({
        workspaceCwd: root,
        scriptPath: path.join(workflows, "stage.ts"),
      }).pipe(Effect.flip);
      assert.ok(isSourceError(error));
      if (isSourceError(error)) assert.strictEqual(error.reason, "outside-workspace");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects an intermediate directory swapped between validation and open", () =>
    Effect.gen(function* () {
      setup();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "atomic-workflow-source-" });
      const workflows = path.join(root, ".atomic", "workflows");
      const outside = path.join(root, "outside");
      yield* fileSystem.makeDirectory(workflows, { recursive: true });
      yield* fileSystem.makeDirectory(outside);
      const script = path.join(workflows, "stage.ts");
      yield* fileSystem.writeFileString(script, "export const inside = true;\n");
      yield* fileSystem.writeFileString(
        path.join(outside, "stage.ts"),
        "export const outside = true;\n",
      );
      const resolvedScript = yield* fileSystem.realPath(script);
      const real = yield* Effect.promise(() => vi.importActual<typeof NodeFSP>("node:fs/promises"));
      using _open = vi.spyOn(NodeFSP, "open").mockImplementation(async (file, flags, mode) => {
        if (String(file) === resolvedScript) {
          await real.rename(workflows, path.join(root, "original-workflows"));
          await real.symlink(outside, workflows);
        }
        return real.open(file, flags, mode);
      });
      const error = yield* readAtomicWorkflowSource({
        workspaceCwd: root,
        scriptPath: script,
      }).pipe(Effect.flip);
      assert.ok(isSourceError(error));
      if (isSourceError(error)) assert.strictEqual(error.reason, "changed-during-read");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads a regular script inside the workspace workflow directory", () =>
    Effect.gen(function* () {
      setup();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "atomic-workflow-source-" });
      const workflows = path.join(root, ".atomic", "workflows");
      yield* fileSystem.makeDirectory(workflows, { recursive: true });
      const script = path.join(workflows, "stage.ts");
      yield* fileSystem.writeFileString(script, "export const stage = 1;\n");
      const source = yield* readAtomicWorkflowSource({ workspaceCwd: root, scriptPath: script });
      assert.strictEqual(source, "export const stage = 1;\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects paths that are not a contained regular script", () =>
    Effect.gen(function* () {
      setup();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "atomic-workflow-source-" });
      const workflows = path.join(root, ".atomic", "workflows");
      yield* fileSystem.makeDirectory(workflows, { recursive: true });
      const outside = path.join(root, "outside.ts");
      yield* fileSystem.writeFileString(outside, "export const outside = true;\n");
      const linked = path.join(workflows, "linked.ts");
      const target = path.join(workflows, "target.ts");
      yield* fileSystem.writeFileString(target, "export const target = true;\n");
      yield* fileSystem.symlink(target, linked);
      const directory = path.join(workflows, "directory.ts");
      yield* fileSystem.makeDirectory(directory);
      const huge = path.join(workflows, "huge.ts");
      yield* fileSystem.writeFileString(huge, "x".repeat(ATOMIC_WORKFLOW_SOURCE_MAX_BYTES + 1));

      const cases = [
        { scriptPath: "stage.ts", reason: "invalid-path" },
        { scriptPath: path.join(workflows, "stage.md"), reason: "wrong-extension" },
        { scriptPath: outside, reason: "outside-workspace" },
        { scriptPath: linked, reason: "symlink" },
        { scriptPath: path.join(workflows, "missing.ts"), reason: "not-found" },
        { scriptPath: huge, reason: "too-large" },
        { scriptPath: directory, reason: "not-regular-file" },
      ] as const;
      for (const entry of cases) {
        const error = yield* readAtomicWorkflowSource({
          workspaceCwd: root,
          scriptPath: entry.scriptPath,
        }).pipe(Effect.flip);
        assert.strictEqual(isSourceError(error), true);
        if (isSourceError(error)) assert.strictEqual(error.reason, entry.reason);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
