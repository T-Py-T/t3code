import type {
  OrchestrationV2WorkflowAgent,
  OrchestrationV2WorkflowPhase,
} from "@t3tools/contracts";

import { isOmpRecord, ompString } from "./records.ts";

export const OMP_TODO_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "abandoned",
  "blocked",
] as const;
export type OmpTodoStatus = (typeof OMP_TODO_STATUSES)[number];

export type OmpNativeStatus =
  | "pending"
  | "running"
  | "waiting"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"
  | "abandoned";

export interface OmpWorkflowAgentExtension {
  readonly nativeTaskId: string;
  readonly dependsOnTaskIds: readonly string[];
  readonly nativeStatus: OmpNativeStatus;
  readonly blockedReason?: string;
  readonly role?: string;
  readonly lastToolName?: string;
  readonly transcriptPath?: string;
}

export type OmpWorkflowAgent = OrchestrationV2WorkflowAgent & OmpWorkflowAgentExtension;

export interface OmpTodoTask {
  readonly content: string;
  readonly status: OmpTodoStatus;
  readonly blocker?: string;
}

export interface OmpTodoPhase {
  readonly name: string;
  readonly tasks: readonly OmpTodoTask[];
}

export interface OmpWorkflowProjection {
  readonly generation: number;
  readonly snapshotSignature: string;
  readonly stoppedSnapshot?: string;
  readonly scriptPath?: string;
  readonly runId: string;
  readonly signature: string;
  readonly rootState: "idle" | "running" | "completed";
  readonly agents: readonly OmpWorkflowAgent[];
  readonly phases: readonly OrchestrationV2WorkflowPhase[];
  readonly removed: readonly OmpWorkflowAgent[];
}

export interface OmpWorkflowInput {
  readonly threadId: string;
  readonly epoch: string;
  readonly previous: OmpWorkflowProjection | undefined;
  readonly phases: readonly OmpTodoPhase[];
  readonly scriptPath?: string;
  readonly todoMutation: boolean;
  readonly nowMs: number;
}

function stableToken(value: string): string {
  let hash = 2166136261;
  for (const char of value) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function signatureOf(phases: readonly OmpTodoPhase[]): string {
  return phases
    .map(
      (phase) =>
        `${phase.name.length}:${phase.name}${phase.tasks.map((task) => `${task.content.length}:${task.content}`).join("")}`,
    )
    .join("|");
}

function fallbackState(status: OmpTodoStatus): OrchestrationV2WorkflowAgent["state"] {
  if (status === "in_progress") return "running";
  if (status === "completed") return "completed";
  if (status === "abandoned") return "failed";
  return "queued";
}

function nativeStatus(status: OmpTodoStatus): OmpNativeStatus {
  if (status === "in_progress") return "running";
  if (status === "blocked") return "waiting";
  if (status === "abandoned") return "abandoned";
  if (status === "completed") return "completed";
  return "pending";
}

export function parseOmpTodoPhases(value: unknown): readonly OmpTodoPhase[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const phases: OmpTodoPhase[] = [];
  for (const phase of value) {
    if (!isOmpRecord(phase) || !Array.isArray(phase.tasks)) continue;
    const tasks: OmpTodoTask[] = [];
    for (const task of phase.tasks) {
      if (!isOmpRecord(task)) continue;
      const content = ompString(task, "content");
      const status = ompString(task, "status");
      if (content === undefined || !OMP_TODO_STATUSES.some((known) => known === status)) continue;
      const blocker = ompString(task, "blocker");
      tasks.push({
        content,
        status: status as OmpTodoStatus,
        ...(blocker === undefined ? {} : { blocker }),
      });
    }
    phases.push({ name: ompString(phase, "name") ?? "Phase", tasks });
  }
  return phases;
}

/**
 * Dependencies are the previous flat todo, not a native DAG. nativeTaskId
 * includes the plan generation and content so a replaced description is a new
 * task, and a later plan does not reuse the previous run.
 */
export function projectOmpWorkflow(input: OmpWorkflowInput): OmpWorkflowProjection | undefined {
  if (input.phases.length === 0) {
    if (input.previous === undefined || input.previous.rootState !== "running") return undefined;
    return {
      ...input.previous,
      rootState: "completed",
      removed: input.previous.agents.filter(
        (agent) => agent.nativeStatus !== "completed" && agent.nativeStatus !== "abandoned",
      ),
      agents: input.previous.agents.map((agent) =>
        agent.nativeStatus === "completed" || agent.nativeStatus === "abandoned"
          ? agent
          : {
              ...agent,
              state: "failed",
              nativeStatus: "cancelled",
              result: "Removed from the Oh My Pi plan.",
            },
      ),
    };
  }
  const signature = signatureOf(input.phases);
  const snapshotSignature = JSON.stringify(input.phases);
  if (input.previous?.stoppedSnapshot === snapshotSignature && !input.todoMutation)
    return input.previous;
  const hasNonTerminal = input.phases.some((phase) =>
    phase.tasks.some((task) => task.status !== "completed" && task.status !== "abandoned"),
  );
  const needsGeneration =
    input.previous === undefined ||
    (input.previous.rootState === "completed" &&
      (hasNonTerminal || signature !== input.previous.signature || input.todoMutation));
  const generation = needsGeneration
    ? (input.previous?.generation ?? 0) + 1
    : input.previous.generation;
  const runId = needsGeneration
    ? `omp-plan:${input.threadId}:${input.epoch}:${generation}`
    : input.previous.runId;
  const scriptPath = input.scriptPath ?? (needsGeneration ? undefined : input.previous?.scriptPath);
  const previousById = new Map(
    (needsGeneration ? [] : (input.previous?.agents ?? [])).map((agent) => [
      agent.nativeTaskId,
      agent,
    ]),
  );
  const phases = input.phases.map((phase, index) => ({
    index,
    title: phase.name.trim() || `Phase ${index + 1}`,
  }));
  const agents: OmpWorkflowAgent[] = [];
  let flatIndex = 0;
  let previousTaskId: string | undefined;
  for (const [phaseIndex, phase] of input.phases.entries()) {
    for (const task of phase.tasks) {
      const nativeTaskId = `${runId}:${flatIndex}:${stableToken(task.content)}`;
      const existing = previousById.get(nativeTaskId);
      const startedAt =
        existing?.startedAt ??
        (task.status === "in_progress" || task.status === "completed" || task.status === "abandoned"
          ? input.nowMs
          : undefined);
      const completedAt =
        task.status === "completed" || task.status === "abandoned"
          ? (existing?.completedAt ?? input.nowMs)
          : undefined;
      const agent: OmpWorkflowAgent = {
        index: flatIndex,
        label: task.content,
        state: fallbackState(task.status),
        phaseIndex,
        phaseTitle: phases[phaseIndex]?.title ?? phase.name,
        nativeTaskId,
        dependsOnTaskIds: previousTaskId === undefined ? [] : [previousTaskId],
        nativeStatus: nativeStatus(task.status),
        role: "todo",
        ...(task.blocker === undefined ? {} : { blockedReason: task.blocker }),
        ...(scriptPath === undefined ? {} : { transcriptPath: scriptPath }),
        ...(existing?.queuedAt === undefined
          ? { queuedAt: input.nowMs }
          : { queuedAt: existing.queuedAt }),
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(completedAt === undefined ? {} : { completedAt }),
        ...(task.status === "abandoned" ? { result: "Abandoned." } : {}),
        ...(task.status === "completed" ? { result: "Completed." } : {}),
      };
      agents.push(agent);
      previousById.delete(nativeTaskId);
      previousTaskId = nativeTaskId;
      flatIndex += 1;
    }
  }
  const removed = [...previousById.values()]
    .filter((agent) => agent.nativeStatus !== "completed" && agent.nativeStatus !== "abandoned")
    .map((agent) => ({
      ...agent,
      state: "failed" as const,
      nativeStatus: "cancelled" as const,
      result: "Removed from the Oh My Pi plan.",
    }));
  const allTerminal =
    agents.length > 0 &&
    agents.every(
      (agent) => agent.nativeStatus === "completed" || agent.nativeStatus === "abandoned",
    );
  return {
    generation,
    snapshotSignature,
    ...(scriptPath === undefined ? {} : { scriptPath }),
    runId,
    signature,
    rootState: allTerminal ? "completed" : "running",
    agents,
    phases,
    removed,
  };
}

export function interruptOmpWorkflow(previous: OmpWorkflowProjection): OmpWorkflowProjection {
  return {
    ...previous,
    rootState: "completed",
    stoppedSnapshot: previous.snapshotSignature,
    agents: previous.agents.map((agent) =>
      agent.nativeStatus === "completed" || agent.nativeStatus === "abandoned"
        ? agent
        : {
            ...agent,
            state: "failed",
            nativeStatus: "cancelled",
            result: "Oh My Pi plan was interrupted.",
          },
    ),
  };
}
