// @effect-diagnostics nodeBuiltinImport:off
// Native open flags and inode checks bind source reads to the validated file despite directory swaps.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const ATOMIC_WORKFLOW_SOURCE_MAX_BYTES = 256 * 1024;

export class AtomicWorkflowSourceError extends Schema.TaggedError<AtomicWorkflowSourceError>()(
  "AtomicWorkflowSourceError",
  {
    reason: Schema.Literals([
      "invalid-path",
      "wrong-extension",
      "outside-workspace",
      "symlink",
      "not-regular-file",
      "too-large",
      "changed-during-read",
      "not-found",
    ]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const ALLOWED_EXTENSIONS = new Set([".js", ".ts"]);
const isSourceError = Schema.is(AtomicWorkflowSourceError);

export const readAtomicWorkflowSource = Effect.fn("AtomicWorkflowSource.read")(function* (input: {
  readonly workspaceCwd: string;
  readonly scriptPath: string;
}) {
  if (!NodePath.isAbsolute(input.workspaceCwd) || !NodePath.isAbsolute(input.scriptPath)) {
    return yield* new AtomicWorkflowSourceError({
      reason: "invalid-path",
      path: input.scriptPath,
    });
  }
  const extension = NodePath.extname(input.scriptPath);
  if (!ALLOWED_EXTENSIONS.has(extension)) {
    return yield* new AtomicWorkflowSourceError({
      reason: "wrong-extension",
      path: input.scriptPath,
    });
  }
  const requested = yield* Effect.tryPromise({
    try: () => NodeFSP.lstat(input.scriptPath),
    catch: (cause) =>
      new AtomicWorkflowSourceError({ reason: "not-found", path: input.scriptPath, cause }),
  });
  if (requested.isSymbolicLink()) {
    return yield* new AtomicWorkflowSourceError({ reason: "symlink", path: input.scriptPath });
  }
  if (!requested.isFile()) {
    return yield* new AtomicWorkflowSourceError({
      reason: "not-regular-file",
      path: input.scriptPath,
    });
  }
  const workspace = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(input.workspaceCwd),
    catch: (cause) =>
      new AtomicWorkflowSourceError({
        reason: "outside-workspace",
        path: input.scriptPath,
        cause,
      }),
  });
  const root = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(NodePath.join(input.workspaceCwd, ".atomic", "workflows")),
    catch: (cause) =>
      new AtomicWorkflowSourceError({
        reason: "outside-workspace",
        path: input.scriptPath,
        cause,
      }),
  });
  if (root !== NodePath.join(workspace, ".atomic", "workflows")) {
    return yield* new AtomicWorkflowSourceError({
      reason: "outside-workspace",
      path: input.scriptPath,
    });
  }
  const resolved = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(input.scriptPath),
    catch: (cause) =>
      new AtomicWorkflowSourceError({ reason: "not-found", path: input.scriptPath, cause }),
  });
  if (resolved !== root && !resolved.startsWith(`${root}${NodePath.sep}`)) {
    return yield* new AtomicWorkflowSourceError({ reason: "outside-workspace", path: resolved });
  }
  if (!ALLOWED_EXTENSIONS.has(NodePath.extname(resolved))) {
    return yield* new AtomicWorkflowSourceError({ reason: "wrong-extension", path: resolved });
  }
  return yield* Effect.tryPromise({
    try: async () => {
      const noFollow = "O_NOFOLLOW" in NodeFS.constants ? NodeFS.constants.O_NOFOLLOW : 0;
      const handle = await NodeFSP.open(
        resolved,
        NodeFS.constants.O_RDONLY | noFollow | (NodeFS.constants.O_NONBLOCK ?? 0),
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
          throw new AtomicWorkflowSourceError({ reason: "not-regular-file", path: resolved });
        }
        if (stat.size > ATOMIC_WORKFLOW_SOURCE_MAX_BYTES) {
          throw new AtomicWorkflowSourceError({ reason: "too-large", path: resolved });
        }
        const again = await NodeFSP.lstat(resolved);
        if (
          stat.ino !== requested.ino ||
          stat.dev !== requested.dev ||
          again.isSymbolicLink() ||
          again.ino !== stat.ino ||
          again.dev !== stat.dev
        ) {
          throw new AtomicWorkflowSourceError({ reason: "changed-during-read", path: resolved });
        }
        const buffer = Buffer.alloc(Math.min(stat.size, ATOMIC_WORKFLOW_SOURCE_MAX_BYTES) + 1);
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
          const next = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
          if (next.bytesRead === 0) break;
          bytesRead += next.bytesRead;
        }
        if (bytesRead > ATOMIC_WORKFLOW_SOURCE_MAX_BYTES) {
          throw new AtomicWorkflowSourceError({ reason: "too-large", path: resolved });
        }
        const after = await handle.stat();
        if (
          bytesRead !== stat.size ||
          after.size !== stat.size ||
          after.mtimeMs !== stat.mtimeMs ||
          after.ctimeMs !== stat.ctimeMs
        ) {
          throw new AtomicWorkflowSourceError({ reason: "changed-during-read", path: resolved });
        }
        return buffer.subarray(0, bytesRead).toString("utf8");
      } finally {
        await handle.close();
      }
    },
    catch: (cause) =>
      isSourceError(cause)
        ? cause
        : new AtomicWorkflowSourceError({ reason: "not-found", path: resolved, cause }),
  });
});
