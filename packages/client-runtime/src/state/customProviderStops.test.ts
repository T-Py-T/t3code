import { expect, it } from "vite-plus/test";
import {
  NodeId,
  ProviderDriverKind,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import { resolveSubagentStopTarget } from "./threadSubagents.ts";

function workflow(driver: "atomic" | "omp") {
  return {
    id: NodeId.make(`${driver}:workflow`),
    threadId: ThreadId.make("provider-workspace"),
    childThreadId: null,
    status: "running",
    origin: "provider_native",
    driver: ProviderDriverKind.make(driver),
    runId: RunId.make("foreground-run"),
    nativeTaskRef: {
      driver: ProviderDriverKind.make(driver),
      nativeId: "native-workflow-run",
      strength: "strong",
    },
    workflow: { phases: [], agents: [] },
  } satisfies Pick<
    OrchestrationV2Subagent,
    | "id"
    | "threadId"
    | "childThreadId"
    | "status"
    | "origin"
    | "driver"
    | "runId"
    | "nativeTaskRef"
    | "workflow"
  >;
}

it.each(["atomic", "omp"] as const)(
  "keeps %s background workflow Stop available without interrupting a different foreground run",
  (driver) => {
    const task = workflow(driver);
    for (const status of ["running", "waiting", "pending"] as const) {
      expect(resolveSubagentStopTarget({ ...task, status })).toEqual({
        kind: "workflow",
        input: { threadId: task.threadId, subagentId: task.id },
      });
    }
  },
);

it.each(["atomic", "omp"] as const)(
  "does not offer %s workflow Stop after settlement or without native identity",
  (driver) => {
    const task = workflow(driver);
    for (const status of ["completed", "failed", "cancelled", "interrupted", "idle"] as const) {
      expect(resolveSubagentStopTarget({ ...task, status })).toBeNull();
    }
    expect(resolveSubagentStopTarget({ ...task, nativeTaskRef: null })).toBeNull();
    expect(resolveSubagentStopTarget({ ...task, origin: "app_owned" })).toBeNull();
  },
);

it.each(["atomic", "omp"] as const)("does not invent per-child Stop support for %s", (driver) => {
  const { workflow: _workflow, ...task } = workflow(driver);
  expect(resolveSubagentStopTarget(task)).toBeNull();
});
