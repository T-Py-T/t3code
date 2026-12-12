import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ATOMIC_WORKFLOW_EXTENSION_SOURCE } from "./workflowExtension.ts";

interface SentMessage {
  readonly customType?: string;
  readonly details?: {
    readonly actionId?: string;
    readonly result?: {
      readonly status?: string;
      readonly action?: string;
      readonly error?: string;
    };
  };
}

describe("Atomic workflow extension", () => {
  it.effect("captures only a bundled workflow executor and correlates the action id", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "atomic-workflow-extension-",
      });
      const bundleDir = path.join(root, "builtin", "workflows");
      yield* fileSystem.makeDirectory(bundleDir, { recursive: true });
      const bundle = path.join(bundleDir, "index.bundle.mjs");
      yield* fileSystem.writeFileString(
        bundle,
        `export default function register(pi) {
          pi.registerTool({
            name: "workflow",
            async execute(_id, request, signal, onUpdate, ctx) {
              if (signal !== undefined || onUpdate !== undefined || ctx.cwd !== "/workspace") throw new Error("Incompatible tool invocation");
              return { details: { status: "ok", action: request.action } };
            },
          });
        }
`,
      );
      const extension = path.join(root, "workflow-extension.mjs");
      yield* fileSystem.writeFileString(extension, ATOMIC_WORKFLOW_EXTENSION_SOURCE);
      const sent: SentMessage[] = [];
      const commands = new Map<
        string,
        { handler: (encoded: string, ctx: unknown) => Promise<void> }
      >();
      const pi = {
        getAllTools: () => [
          {
            name: "workflow",
            sourceInfo: { configurationOrigin: "bundled", path: bundle },
          },
        ],
        registerCommand: (
          name: string,
          command: { handler: (encoded: string, ctx: unknown) => Promise<void> },
        ) => {
          commands.set(name, command);
        },
        sendMessage: async (message: SentMessage) => {
          sent.push(message);
        },
      };
      const url = yield* path.toFileUrl(extension);
      const loaded: unknown = yield* Effect.promise(() => import(url.href));
      assert.ok(typeof loaded === "object" && loaded !== null && "default" in loaded);
      assert.ok(typeof loaded.default === "function");
      loaded.default(pi);
      const handler = commands.get("t3-workflow-action")?.handler;
      assert.ok(handler);
      const encoded = Buffer.from(
        JSON.stringify({ actionId: "act-1", request: { action: "status" } }),
        "utf8",
      ).toString("base64url");
      yield* Effect.promise(() => handler(encoded, { cwd: "/workspace" }));
      assert.strictEqual(sent[0]?.customType, "t3:workflow-action");
      assert.strictEqual(sent[0]?.details?.actionId, "act-1");
      assert.strictEqual(sent[0]?.details?.result?.status, "ok");
      assert.strictEqual(sent[0]?.details?.result?.action, "status");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails closed when the workflow tool is not the bundled controller", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "atomic-workflow-extension-",
      });
      const extension = path.join(root, "unbundled-extension.mjs");
      yield* fileSystem.writeFileString(extension, ATOMIC_WORKFLOW_EXTENSION_SOURCE);
      const sent: SentMessage[] = [];
      const commands = new Map<
        string,
        { handler: (encoded: string, ctx: unknown) => Promise<void> }
      >();
      const pi = {
        getAllTools: () => [
          {
            name: "workflow",
            sourceInfo: { configurationOrigin: "user", path: path.join(root, "workflow.mjs") },
          },
        ],
        registerCommand: (
          name: string,
          command: { handler: (encoded: string, ctx: unknown) => Promise<void> },
        ) => {
          commands.set(name, command);
        },
        sendMessage: async (message: SentMessage) => {
          sent.push(message);
        },
      };
      const url = yield* path.toFileUrl(extension);
      const loaded: unknown = yield* Effect.promise(() => import(url.href));
      assert.ok(typeof loaded === "object" && loaded !== null && "default" in loaded);
      assert.ok(typeof loaded.default === "function");
      loaded.default(pi);
      const handler = commands.get("t3-workflow-action")?.handler;
      assert.ok(handler);
      const encoded = Buffer.from(
        JSON.stringify({ actionId: "act-2", request: { action: "status" } }),
        "utf8",
      ).toString("base64url");
      yield* Effect.promise(() => handler(encoded, {}));
      assert.strictEqual(sent[0]?.details?.result?.status, "failed");
      assert.strictEqual(
        sent[0]?.details?.result?.error,
        "Atomic's bundled workflow controller is unavailable.",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
