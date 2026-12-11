import { ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  interruptOmpWorkflow,
  parseOmpTodoPhases,
  projectOmpWorkflow,
  type OmpWorkflowProjection,
} from "./workflow.ts";

const threadId = ThreadId.make("thread-omp-plan");

function project(
  phases: ReturnType<typeof parseOmpTodoPhases>,
  previous: OmpWorkflowProjection | undefined,
): OmpWorkflowProjection | undefined {
  return projectOmpWorkflow({
    threadId,
    epoch: "runtime-1",
    previous,
    phases: phases ?? [],
    todoMutation: true,
    nowMs: 1_700_000_000_000,
  });
}

describe("Oh My Pi todo projection", () => {
  it("keeps a blocker and gives a later plan a new run", () => {
    const blocked = project(
      parseOmpTodoPhases([
        {
          name: "Plan",
          tasks: [{ content: "Read the log", status: "blocked", blocker: "missing file" }],
        },
      ]),
      undefined,
    );
    assert.equal(blocked?.agents[0]?.blockedReason, "missing file");
    assert.equal(blocked?.agents[0]?.nativeStatus, "waiting");
    assert.equal(blocked?.agents[0]?.nativeTaskId.startsWith(`${blocked?.runId}:`), true);

    const removed = project(parseOmpTodoPhases([]), blocked);
    assert.equal(removed?.agents[0]?.nativeStatus, "cancelled");
    assert.equal(removed?.agents[0]?.result, "Removed from the Oh My Pi plan.");

    const later = project(
      parseOmpTodoPhases([
        { name: "Plan", tasks: [{ content: "Write the note", status: "pending" }] },
      ]),
      removed,
    );
    assert.notEqual(later?.runId, blocked?.runId);
  });
  it("does not revive a stopped snapshot and keeps fresh runtime generations distinct", () => {
    const phases =
      parseOmpTodoPhases([
        { name: "Plan", tasks: [{ content: "Read README.md", status: "in_progress" }] },
      ]) ?? [];
    const first = project(phases, undefined);
    assert.ok(first);
    if (first === undefined) return;
    const stopped = interruptOmpWorkflow(first);
    const read = projectOmpWorkflow({
      threadId,
      epoch: "runtime-1",
      previous: stopped,
      phases,
      todoMutation: false,
      nowMs: 1_700_000_000_100,
    });
    assert.equal(read?.rootState, "completed");
    assert.equal(read?.agents[0]?.nativeStatus, "cancelled");
    assert.equal(read?.runId, first.runId);
    const next = projectOmpWorkflow({
      threadId,
      epoch: "runtime-1",
      previous: stopped,
      phases,
      todoMutation: true,
      nowMs: 1_700_000_000_200,
    });
    assert.notEqual(next?.runId, first.runId);
    const restarted = projectOmpWorkflow({
      threadId,
      epoch: "runtime-2",
      previous: undefined,
      phases,
      todoMutation: false,
      nowMs: 1_700_000_000_300,
    });
    assert.notEqual(restarted?.runId, first.runId);
    const changed = projectOmpWorkflow({
      threadId,
      epoch: "runtime-1",
      previous: stopped,
      phases: [{ name: "Plan", tasks: [{ content: "Read README.md", status: "completed" }] }],
      todoMutation: false,
      nowMs: 1_700_000_000_400,
    });
    assert.equal(changed?.agents[0]?.nativeStatus, "completed");
  });
});
