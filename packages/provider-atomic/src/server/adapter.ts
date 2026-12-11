import {
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderRef,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2WorkflowAgent,
  type ProviderInstanceId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RuntimeRequestId,
  type ThreadTokenUsageSnapshot,
  type TurnItemId,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";

import {
  ATOMIC_AGENT_DIR_ENV,
  ATOMIC_IMAGE_PROMPT_FALLBACK,
  ATOMIC_PROVIDER,
} from "../identity.ts";
import type { AtomicSettings } from "../settings.ts";
import { ATOMIC_CAPABILITIES } from "./capabilities.ts";
import {
  ATOMIC_PROTOCOL_EVIDENCE,
  atomicPromptRecord,
  atomicSessionArgs,
  extensionUiResponse,
  isComputerUseApprovalTitle,
  isComputerUseToolName,
  isRecord,
  parseAtomicModelSlug,
  promptText,
  recordString,
  sessionFileFromStateRecord,
  streamingFromStateRecord,
  thinkingLevelFromSelection,
  workflowActionCommand,
  workflowActionResultFromRecord,
  workflowNoticeFromRecord,
  type WorkflowLifecycleNotice,
} from "./protocol.ts";
import {
  makeAtomicRpcConnection,
  type AtomicRpcConnection,
  type AtomicRpcError,
  type AtomicSessionLaunch,
} from "./rpc.ts";
import {
  ATOMIC_WORKFLOW_EXTENSION_PREPARE_ERROR,
  ATOMIC_WORKFLOW_EXTENSION_SOURCE,
} from "./workflowExtension.ts";

export type AtomicSessionConnect = (
  launch: AtomicSessionLaunch,
) => Effect.Effect<AtomicRpcConnection, AtomicRpcError, Scope.Scope>;

export interface AtomicAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: AtomicSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly connect?: AtomicSessionConnect;
}

type AtomicWorkflowAgent = OrchestrationV2WorkflowAgent;
type AtomicSubagent = OrchestrationV2Subagent;

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurnId: ProviderTurnId;
  readonly startedAt: DateTime.Utc;
  itemOrdinal: number;
  readonly itemMetadata: Map<
    string,
    { readonly ordinal: number; readonly startedAt: DateTime.Utc }
  >;
  readonly tools: Map<string, { readonly name: string; readonly input: unknown }>;
  assistantText: string;
  reasoningText: string;
  assistantKey?: string;
  reasoningKey?: string;
  pendingError?: string;
  interruptRequested?: boolean;
  controlPrompt: boolean;
  sawProviderActivity: boolean;
  settled: boolean;
}

interface PendingUi {
  readonly requestId: RuntimeRequestId;
  readonly atomicRequestId: string;
  readonly method: "confirm" | "select" | "input" | "editor";
  readonly workflow: boolean;
}

interface WorkflowRun {
  readonly runId: string;
  readonly nodeId: OrchestrationV2Subagent["id"];
  readonly startedAt: DateTime.Utc;
  agents: Map<string, AtomicWorkflowAgent>;
  signatures: Set<string>;
  scriptPath?: string;
  transcriptDir?: string;
}

const GAP_DETAIL =
  "Atomic did not report whether the turn settled. Missing isStreaming is a protocol gap, not a completed turn.";

function nonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function positiveOrdinal(value: number): number {
  return Number.isSafeInteger(value) && value >= 1 ? value : 1;
}

function visibleText(message: Record<string, unknown>): string {
  const content = message["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return recordString(message, "text") ?? "";
  return content
    .flatMap((part) => {
      if (typeof part === "string") return [part];
      if (!isRecord(part) || part["type"] === "thinking") return [];
      const text = recordString(part, "text");
      return text === undefined ? [] : [text];
    })
    .join("");
}

function usageFromState(data: unknown): ThreadTokenUsageSnapshot | undefined {
  if (!isRecord(data)) return undefined;
  const context = isRecord(data["contextUsage"]) ? data["contextUsage"] : undefined;
  const tokens = isRecord(data["tokens"]) ? data["tokens"] : undefined;
  const used = nonNegative(context?.["tokens"]) ?? nonNegative(tokens?.["total"]);
  if (used === undefined) return undefined;
  const max = nonNegative(context?.["contextWindow"]);
  const input = nonNegative(tokens?.["input"]);
  const cached = nonNegative(tokens?.["cacheRead"]);
  const output = nonNegative(tokens?.["output"]);
  const total = nonNegative(tokens?.["total"]);
  const toolUses = nonNegative(data["toolCalls"]);
  return {
    usedTokens: used,
    ...(max !== undefined && max > 0 ? { maxTokens: max } : {}),
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(cached === undefined ? {} : { cachedInputTokens: cached }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(total === undefined ? {} : { totalProcessedTokens: total }),
    ...(toolUses === undefined ? {} : { toolUses }),
  };
}

function turnUsage(snapshot: ThreadTokenUsageSnapshot | undefined): TurnTokenUsage | undefined {
  if (snapshot?.inputTokens === undefined || snapshot.outputTokens === undefined) return undefined;
  return {
    usageStatus: "complete",
    usageScope: "main_agent",
    hasSubagents: false,
    inputTokens: snapshot.inputTokens,
    outputTokens: snapshot.outputTokens,
    ...(snapshot.cachedInputTokens === undefined
      ? {}
      : { cachedInputTokens: snapshot.cachedInputTokens }),
  };
}

function providerRef(
  nativeId: string,
  strength: "weak" | "strong" = "weak",
): OrchestrationV2ProviderRef {
  return { driver: ATOMIC_PROVIDER, nativeId, strength };
}

function fallbackState(
  status: WorkflowLifecycleNotice["nativeStatus"],
): AtomicWorkflowAgent["state"] {
  if (status === "completed") return "completed";
  if (status === "failed" || status === "cancelled" || status === "abandoned") return "failed";
  if (status === "pending") return "queued";
  return "running";
}

export const makeAtomicAdapterV2 = Effect.fn("AtomicAdapter.make")(function* (
  options: AtomicAdapterOptions,
) {
  const ids = yield* IdAllocator.IdAllocatorV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const home = yield* HostProcess.HomeDirectory;
  const protocolError = (
    detail: string,
    reason?: "previous_turn_active" | "attachment_unreadable",
  ) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: ATOMIC_PROVIDER,
      detail,
      ...(reason === undefined ? {} : { reason }),
    });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: ATOMIC_PROVIDER,
    getCapabilities: Effect.fn("AtomicAdapter.getCapabilities")(function () {
      return Effect.succeed(ATOMIC_CAPABILITIES);
    }),
    planSelectionTransition: Effect.fn("AtomicAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("AtomicAdapter.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      if (!options.settings.enabled) {
        return yield* protocolError("Atomic is disabled in T3 Code settings.");
      }
      if (input.runtimePolicy.interactionMode === "plan") {
        return yield* protocolError("Atomic does not expose a plan interaction mode.");
      }
      if (input.runtimePolicy.runtimeMode !== "full-access") {
        return yield* protocolError("Atomic only runs in full-access mode.");
      }
      const scope = yield* Effect.scope;
      const now = yield* DateTime.now;
      const cwd = input.runtimePolicy.cwd ?? host.paths.cwd;
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error
      >();
      const handled = yield* Ref.make(0);
      const progressed = yield* Queue.unbounded<number>();
      const threads = new Map<ProviderThreadId, OrchestrationV2ProviderThread>();
      const workflows = new Map<string, WorkflowRun>();
      const pendingUi = new Map<string, PendingUi>();
      const workflowSignatures = new Set<string>();
      let connection: AtomicRpcConnection | undefined;
      let active: ActiveTurn | undefined;
      let sessionFile: string | undefined;
      let contextUsage: ThreadTokenUsageSnapshot | undefined;
      let session: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: ATOMIC_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "starting",
        cwd,
        model: input.modelSelection.model,
        capabilities: ATOMIC_CAPABILITIES,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };

      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offer(events, event).pipe(Effect.asVoid);
      const noteHandled = Ref.updateAndGet(handled, (count) => count + 1).pipe(
        Effect.flatMap((count) => Queue.offer(progressed, count)),
        Effect.asVoid,
      );
      const waitFor = Effect.fn("AtomicAdapter.waitFor")(function* (sequence: number) {
        if ((yield* Ref.get(handled)) >= sequence) return;
        yield* Queue.take(progressed).pipe(Effect.repeat({ until: (seen) => seen >= sequence }));
      });
      const touchSession = Effect.fn("AtomicAdapter.touchSession")(function* (
        status: OrchestrationV2ProviderSession["status"],
        error?: string,
      ) {
        const updatedAt = yield* DateTime.now;
        session = { ...session, status, updatedAt, lastError: error ?? null };
        yield* emit({
          type: "provider_session.updated",
          driver: ATOMIC_PROVIDER,
          providerSession: session,
        });
      });
      const publishThread = Effect.fn("AtomicAdapter.publishThread")(function* (
        thread: OrchestrationV2ProviderThread,
        pendingBackgroundWork: boolean,
      ) {
        threads.set(thread.id, thread);
        yield* emit({
          type: "provider_thread.updated",
          driver: ATOMIC_PROVIDER,
          providerThread: thread,
          pendingBackgroundWork,
        });
      });

      const extensionPath = yield* Effect.gen(function* () {
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-atomic-workflow-",
        });
        const target = path.join(directory, "workflow-extension.mjs");
        yield* fileSystem.writeFileString(target, ATOMIC_WORKFLOW_EXTENSION_SOURCE);
        yield* fileSystem.chmod(target, 0o600);
        return target;
      }).pipe(
        Effect.mapError(
          () =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: ATOMIC_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause: new Error(ATOMIC_WORKFLOW_EXTENSION_PREPARE_ERROR),
            }),
        ),
      );

      const connect = (launch: AtomicSessionLaunch) => {
        const opened =
          options.connect === undefined
            ? makeAtomicRpcConnection(launch).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(Scope.Scope, scope),
              )
            : options.connect(launch).pipe(Effect.provideService(Scope.Scope, scope));
        return opened.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: ATOMIC_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        );
      };

      const failStream = (detail: string) =>
        Queue.fail(
          events,
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: ATOMIC_PROVIDER,
            providerSessionId: input.providerSessionId,
            cause: new Error(detail),
          }),
        );

      const itemBase = (
        turn: ActiveTurn,
        key: string,
        at: DateTime.Utc,
        completedAt: DateTime.Utc | null,
        nativeId?: string,
      ) => {
        let metadata = turn.itemMetadata.get(key);
        if (metadata === undefined) {
          metadata = { ordinal: ++turn.itemOrdinal, startedAt: at };
          turn.itemMetadata.set(key, metadata);
        }
        return {
          id: ids.derive.turnItemFromProviderItem({ driver: ATOMIC_PROVIDER, nativeItemId: key }),
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: ids.derive.nodeFromProviderItem({ driver: ATOMIC_PROVIDER, nativeItemId: key }),
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurnId,
          nativeItemRef: nativeId === undefined ? null : providerRef(nativeId),
          parentItemId: null as TurnItemId | null,
          ordinal: metadata.ordinal,
          title: null as string | null,
          startedAt: metadata.startedAt,
          completedAt,
          updatedAt: at,
        };
      };

      const emitNode = (
        turn: ActiveTurn,
        key: string,
        kind: OrchestrationV2ExecutionNode["kind"],
        status: OrchestrationV2ExecutionNode["status"],
        at: DateTime.Utc,
        completedAt: DateTime.Utc | null,
        nativeId?: string,
      ) =>
        emit({
          type: "node.updated",
          driver: ATOMIC_PROVIDER,
          node: {
            id: ids.derive.nodeFromProviderItem({ driver: ATOMIC_PROVIDER, nativeItemId: key }),
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            parentNodeId: turn.input.rootNodeId,
            rootNodeId: turn.input.rootNodeId,
            kind,
            status,
            countsForRun: false,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurnId,
            nativeItemRef: nativeId === undefined ? null : providerRef(nativeId),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: at,
            completedAt,
          },
        });

      const emitTextItem = Effect.fn("AtomicAdapter.emitTextItem")(function* (
        turn: ActiveTurn,
        kind: "assistant_message" | "reasoning",
        text: string,
        streaming: boolean,
      ) {
        const at = yield* DateTime.now;
        const suffix = kind === "assistant_message" ? "assistant" : "reasoning";
        const existing = kind === "assistant_message" ? turn.assistantKey : turn.reasoningKey;
        const minted = existing ?? `local:${yield* randomUuidV4}:${suffix}`;
        if (kind === "assistant_message") turn.assistantKey = minted;
        else turn.reasoningKey = minted;
        const completedAt = streaming ? null : at;
        const base = {
          ...itemBase(turn, minted, at, completedAt),
          updatedAt: at,
          completedAt,
        };
        yield* emitNode(
          turn,
          minted,
          kind === "assistant_message" ? "assistant_message" : "reasoning",
          streaming ? "running" : "completed",
          base.startedAt,
          completedAt,
        );
        if (kind === "assistant_message") {
          const messageId = ids.derive.messageFromProviderItem({
            driver: ATOMIC_PROVIDER,
            nativeItemId: minted,
          });
          yield* emit({
            type: "turn_item.updated",
            driver: ATOMIC_PROVIDER,
            turnItem: {
              ...base,
              status: streaming ? "running" : "completed",
              type: "assistant_message",
              messageId,
              text,
              streaming,
            },
          });
          yield* emit({
            type: "message.updated",
            driver: ATOMIC_PROVIDER,
            message: {
              id: messageId,
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              nodeId: base.nodeId,
              role: "assistant",
              text,
              attachments: [],
              streaming,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: base.startedAt,
              updatedAt: at,
            },
          });
          return;
        }
        yield* emit({
          type: "turn_item.updated",
          driver: ATOMIC_PROVIDER,
          turnItem: {
            ...base,
            status: streaming ? "running" : "completed",
            type: "reasoning",
            text,
            streaming,
          },
        });
      });

      const settle = Effect.fn("AtomicAdapter.settle")(function* (
        status: "completed" | "interrupted" | "failed",
        detail?: string,
      ) {
        const turn = active;
        if (turn === undefined || turn.settled || turn.controlPrompt) return;
        turn.settled = true;
        active = undefined;
        const at = yield* DateTime.now;
        if (turn.assistantText.length > 0) {
          yield* emitTextItem(turn, "assistant_message", turn.assistantText, false);
        }
        if (turn.reasoningText.length > 0) {
          yield* emitTextItem(turn, "reasoning", turn.reasoningText, false);
        }
        const failure =
          status === "failed"
            ? makeProviderFailure({
                message: detail ?? turn.pendingError ?? "Atomic turn failed.",
                class: "provider_error",
              })
            : undefined;
        const thread = threads.get(turn.input.providerThread.id);
        yield* emit({
          type: "provider_turn.updated",
          driver: ATOMIC_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: {
            id: turn.providerTurnId,
            providerThreadId: turn.input.providerThread.id,
            nodeId: turn.input.rootNodeId,
            runAttemptId: turn.input.attemptId,
            nativeTurnRef: null,
            ordinal: positiveOrdinal(turn.input.providerTurnOrdinal),
            status: status === "failed" ? "failed" : status,
            startedAt: turn.startedAt,
            completedAt: at,
            ...(contextUsage === undefined ? {} : { turnTokenUsage: turnUsage(contextUsage) }),
          },
          retainedRuntimeRequestIds: [...pendingUi.values()]
            .filter((pending) => pending.workflow)
            .map((pending) => pending.requestId),
        });
        if (status === "failed") {
          yield* emit({
            type: "turn.terminal",
            driver: ATOMIC_PROVIDER,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurnId,
            runOrdinal: positiveOrdinal(turn.input.runOrdinal),
            failureItemOrdinal: 1,
            status: "failed",
            failure:
              failure ??
              makeProviderFailure({
                message: "Atomic turn failed.",
                class: "provider_error",
              }),
            threadDisposition: "reusable",
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver: ATOMIC_PROVIDER,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurnId,
            runOrdinal: positiveOrdinal(turn.input.runOrdinal),
            status,
            failure: null,
            threadDisposition: "reusable",
          });
        }
        if (thread !== undefined) {
          yield* publishThread(
            {
              ...thread,
              status: "idle",
              updatedAt: at,
              ...(contextUsage === undefined ? {} : { contextUsage }),
            },
            workflows.size > 0,
          );
        }
        yield* touchSession(pendingUi.size > 0 ? "waiting" : "ready", detail);
      });

      const publishWorkflow = Effect.fn("AtomicAdapter.publishWorkflow")(function* (
        notice: WorkflowLifecycleNotice,
      ) {
        if (workflowSignatures.has(`${notice.target}\u0000${notice.signature}`)) return;
        workflowSignatures.add(`${notice.target}\u0000${notice.signature}`);
        const at = yield* DateTime.now;
        const existing = workflows.get(notice.runId);
        const run: WorkflowRun = existing ?? {
          runId: notice.runId,
          nodeId: ids.derive.nodeFromProviderItem({
            driver: ATOMIC_PROVIDER,
            nativeItemId: `workflow:${notice.runId}`,
          }),
          startedAt: at,
          agents: new Map(),
          signatures: new Set(),
        };
        workflows.set(notice.runId, run);
        const stageKey = notice.stageId ?? notice.runId;
        const previous = run.agents.get(stageKey);
        const agent: AtomicWorkflowAgent = {
          index: previous?.index ?? run.agents.size,
          label: notice.workflowName ?? notice.stageId ?? "Workflow",
          state: fallbackState(notice.nativeStatus),
          ...(notice.stageId === undefined ? {} : { nativeTaskId: notice.stageId }),
          ...(notice.dependsOnTaskIds === undefined
            ? {}
            : { dependsOnTaskIds: notice.dependsOnTaskIds }),
          nativeStatus: notice.nativeStatus,
          ...(notice.blockedReason === undefined ? {} : { blockedReason: notice.blockedReason }),
          ...(notice.role === undefined ? {} : { role: notice.role }),
          ...(notice.lastToolName === undefined ? {} : { lastToolName: notice.lastToolName }),
          ...(notice.transcriptPath === undefined ? {} : { transcriptPath: notice.transcriptPath }),
          ...(notice.promptMessage === undefined ? {} : { prompt: notice.promptMessage }),
          ...(notice.resultText === undefined ? {} : { result: notice.resultText }),
        };
        run.agents.set(stageKey, agent);
        const thread = active?.input.providerThread ?? [...threads.values()][0];
        if (thread === undefined) return;
        const terminal = agent.state === "completed" || agent.state === "failed";
        if (
          terminal &&
          [...run.agents.values()].every(
            (entry) => entry.state !== "running" && entry.state !== "queued",
          )
        ) {
          workflows.delete(notice.runId);
        }
        const subagent: AtomicSubagent = {
          id: run.nodeId,
          threadId: thread.appThreadId ?? input.threadId,
          runId: active?.input.runId ?? null,
          parentNodeId: active?.input.rootNodeId ?? run.nodeId,
          origin: "provider_native",
          createdBy: "agent",
          driver: ATOMIC_PROVIDER,
          providerInstanceId: options.instanceId,
          providerThreadId: thread.id,
          // Stage and run ids are workflow handles, not Atomic conversation ids.
          childThreadId: null,
          nativeTaskRef: providerRef(notice.runId),
          prompt: notice.promptMessage ?? "",
          title: notice.workflowName ?? null,
          model: null,
          status: terminal ? (agent.state === "failed" ? "failed" : "completed") : "running",
          workflow: {
            ...(notice.workflowName === undefined ? {} : { name: notice.workflowName }),
            runHandles: {
              runId: notice.runId,
              ...(run.scriptPath === undefined ? {} : { scriptPath: run.scriptPath }),
              ...(run.transcriptDir === undefined ? {} : { transcriptDir: run.transcriptDir }),
            },
            phases: [],
            agents: [...run.agents.values()],
          },
          result: notice.resultText ?? null,
          startedAt: run.startedAt,
          completedAt: terminal ? at : null,
          updatedAt: at,
          activity: {
            agentIndex: notice.agentIndex ?? agent.index,
            ...(notice.role === undefined ? {} : { role: notice.role }),
            ...(notice.lastToolName === undefined ? {} : { lastToolName: notice.lastToolName }),
            ...(notice.totalTokens === undefined ? {} : { totalTokens: notice.totalTokens }),
            ...(notice.inputTokens === undefined ? {} : { inputTokens: notice.inputTokens }),
            ...(notice.cachedInputTokens === undefined
              ? {}
              : { cachedInputTokens: notice.cachedInputTokens }),
            ...(notice.outputTokens === undefined ? {} : { outputTokens: notice.outputTokens }),
            ...(notice.toolCalls === undefined ? {} : { toolCalls: notice.toolCalls }),
            ...(notice.durationMs === undefined ? {} : { durationMs: notice.durationMs }),
            ...(notice.transcriptPath === undefined
              ? {}
              : { transcriptPath: notice.transcriptPath }),
            ...(notice.stageId === undefined ? {} : { parentTaskId: notice.runId }),
          },
        };
        yield* emit({ type: "subagent.updated", driver: ATOMIC_PROVIDER, subagent });
        if (thread !== undefined) {
          yield* publishThread(
            { ...thread, updatedAt: at },
            [...workflows.values()].some((entry) =>
              [...entry.agents.values()].some(
                (item) => item.state === "running" || item.state === "queued",
              ),
            ),
          );
        }
      });

      const handle = Effect.fn("AtomicAdapter.handleEvent")(function* (
        record: Record<string, unknown>,
      ) {
        const type = recordString(record, "type");
        if (type === undefined) return;
        const toolName = recordString(record, "toolName");
        if (toolName !== undefined && isComputerUseToolName(toolName)) return;
        const title = recordString(record, "title");
        if (title !== undefined && isComputerUseApprovalTitle(title)) return;
        const file = sessionFileFromStateRecord(record);
        if (file.kind === "path") sessionFile = file.path;
        const usage = usageFromState(record["data"] ?? record);
        if (usage !== undefined) contextUsage = usage;

        if (type === "extension_error") {
          const turn = active;
          const at = yield* DateTime.now;
          const message =
            recordString(record, "error") ??
            recordString(record, "message") ??
            "Atomic extension failed.";
          if (turn === undefined) {
            yield* touchSession(session.status, message);
            return;
          }
          const errorId = yield* randomUuidV4;
          const key = `local:${errorId}:extension-error`;
          yield* emit({
            type: "turn_item.updated",
            driver: ATOMIC_PROVIDER,
            turnItem: {
              ...itemBase(turn, key, at, at),
              status: "completed",
              type: "system_notice",
              message,
              level: "warning",
            },
          });
          return;
        }

        const action = workflowActionResultFromRecord(record);
        if (action !== undefined) return;
        const notice = workflowNoticeFromRecord(record);
        if (notice !== undefined) {
          yield* publishWorkflow(notice);
          if (type === "entry_appended") return;
        }
        if (active === undefined) return;
        const turn = active;
        turn.sawProviderActivity = true;

        if (type === "extension_ui_request") {
          const method = recordString(record, "method");
          const atomicRequestId = recordString(record, "id");
          if (
            atomicRequestId === undefined ||
            (method !== "confirm" &&
              method !== "select" &&
              method !== "input" &&
              method !== "editor")
          ) {
            return;
          }
          if (method === "select" && title !== undefined && isComputerUseApprovalTitle(title))
            return;
          const requestId = yield* ids.allocate.runtimeRequest({
            driver: ATOMIC_PROVIDER,
            providerTurnId: turn.providerTurnId,
            nativeRequestId: atomicRequestId,
          });
          const at = yield* DateTime.now;
          const header = title ?? "Atomic needs input";
          const question =
            recordString(record, "message") ?? recordString(record, "placeholder") ?? header;
          const options = Array.isArray(record["options"])
            ? record["options"].filter(
                (entry): entry is string => typeof entry === "string" && entry.length > 0,
              )
            : [];
          const questions =
            method === "confirm"
              ? [
                  {
                    id: `${atomicRequestId}:answer`,
                    header,
                    question,
                    options: [
                      { label: "Yes", description: "Confirm this action." },
                      { label: "No", description: "Decline this action." },
                    ],
                  },
                ]
              : [
                  {
                    id: `${atomicRequestId}:answer`,
                    header,
                    question,
                    options: options.map((label) => ({
                      label,
                      description: `Choose ${label}.`,
                    })),
                    ...(method === "input" || method === "editor"
                      ? { allowCustomAnswer: true }
                      : {}),
                    ...(method === "editor" && typeof record["prefill"] === "string"
                      ? { initialAnswer: record["prefill"] }
                      : {}),
                  },
                ];
          const nodeId = ids.derive.approvalNode({ requestId });
          const runtimeRequest: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: turn.providerTurnId,
            nativeRequestRef: providerRef(atomicRequestId, "strong"),
            kind: "user_input",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: input.providerSessionId,
            },
            createdAt: at,
            resolvedAt: null,
          };
          pendingUi.set(String(requestId), {
            requestId,
            atomicRequestId,
            method,
            workflow: notice !== undefined,
          });
          yield* emit({
            type: "runtime_request.updated",
            driver: ATOMIC_PROVIDER,
            threadId: turn.input.threadId,
            runtimeRequest,
          });
          yield* emit({
            type: "turn_item.updated",
            driver: ATOMIC_PROVIDER,
            turnItem: {
              ...itemBase(turn, `ui:${atomicRequestId}`, at, null, atomicRequestId),
              nodeId,
              status: "waiting",
              type: "user_input_request",
              requestId,
              questions,
            },
          });
          yield* touchSession("waiting");
          return;
        }

        if (
          type === "message_start" &&
          isRecord(record["message"]) &&
          record["message"]["role"] === "assistant"
        ) {
          delete turn.assistantKey;
          delete turn.reasoningKey;
          turn.assistantText = "";
          turn.reasoningText = "";
          return;
        }

        if (type === "message_update" && isRecord(record["assistantMessageEvent"])) {
          const event = record["assistantMessageEvent"];
          const eventType = recordString(event, "type");
          if (eventType === "error") {
            turn.pendingError =
              recordString(event, "error") ??
              recordString(event, "errorMessage") ??
              "Atomic assistant message failed.";
            return;
          }
          const delta = recordString(event, "delta") ?? "";
          if (eventType === "text_delta") {
            turn.assistantText += delta;
            yield* emitTextItem(turn, "assistant_message", turn.assistantText, true);
          } else if (eventType === "thinking_delta") {
            turn.reasoningText += delta;
            yield* emitTextItem(turn, "reasoning", turn.reasoningText, true);
          }
          return;
        }

        if (type === "message_end" && isRecord(record["message"])) {
          const message = record["message"];
          const role = recordString(message, "role");
          if (role === "custom" && message["display"] !== false) {
            const text = visibleText(message);
            if (text.length > 0) {
              turn.assistantText = text;
              yield* emitTextItem(turn, "assistant_message", text, false);
            }
            return;
          }
          if (role !== "assistant") return;
          if (recordString(message, "stopReason") === "error") {
            turn.pendingError =
              recordString(message, "errorMessage") ?? "Atomic assistant message failed.";
          } else {
            delete turn.pendingError;
          }
          const text = visibleText(message);
          if (text.length > 0) {
            turn.assistantText = text;
            yield* emitTextItem(turn, "assistant_message", text, false);
          }
          if (turn.reasoningText.length > 0)
            yield* emitTextItem(turn, "reasoning", turn.reasoningText, false);
          return;
        }

        if (
          type === "tool_execution_start" ||
          type === "tool_execution_update" ||
          type === "tool_execution_end"
        ) {
          const toolCallId = recordString(record, "toolCallId") ?? recordString(record, "id");
          if (toolCallId === undefined)
            return yield* protocolError("Atomic tool event did not identify its call.");
          const toolId = `${turn.providerTurnId}:tool:${toolCallId}`;
          const previous = turn.tools.get(toolId);
          const name = toolName ?? previous?.name ?? "Atomic tool";
          if (isComputerUseToolName(name)) return;
          const toolInput = record["args"] ?? previous?.input ?? {};
          turn.tools.set(toolId, { name, input: toolInput });
          const at = yield* DateTime.now;
          const done = type === "tool_execution_end";
          const failed = record["isError"] === true;
          const base = itemBase(turn, toolId, at, done ? at : null, toolCallId);
          yield* emitNode(
            turn,
            toolId,
            "tool_call",
            done ? (failed ? "failed" : "completed") : "running",
            base.startedAt,
            done ? at : null,
            toolCallId,
          );
          yield* emit({
            type: "turn_item.updated",
            driver: ATOMIC_PROVIDER,
            turnItem: {
              ...base,
              status: done ? (failed ? "failed" : "completed") : "running",
              title: name,
              completedAt: done ? at : null,
              type: "dynamic_tool",
              toolName: name,
              input: toolInput,
              ...(record["result"] === undefined && record["partialResult"] === undefined
                ? {}
                : { output: record["result"] ?? record["partialResult"] }),
            },
          });
          return;
        }

        if (type === "command_output") {
          const text = recordString(record, "text");
          if (text === undefined) return;
          turn.assistantText += text;
          yield* emitTextItem(turn, "assistant_message", turn.assistantText, false);
          return;
        }

        if (type === "agent_start") return;
        if (type === "prompt_result" && record["agentInvoked"] === false && !turn.controlPrompt) {
          yield* settle(
            turn.pendingError === undefined ? "completed" : "failed",
            turn.pendingError,
          );
          return;
        }
        if (type === "auto_retry_end" && record["success"] === true) {
          delete turn.pendingError;
          return;
        }
        if (type === "agent_settled" && !turn.controlPrompt) {
          yield* settle(
            record["aborted"] === true || turn.interruptRequested === true
              ? "interrupted"
              : turn.pendingError === undefined
                ? "completed"
                : "failed",
            turn.pendingError,
          );
          return;
        }
        if (
          type === "compaction_start" ||
          type === "compaction_end" ||
          type === "auto_compaction_start" ||
          type === "auto_compaction_end"
        ) {
          const at = yield* DateTime.now;
          const done = type.endsWith("_end");
          yield* emit({
            type: "turn_item.updated",
            driver: ATOMIC_PROVIDER,
            turnItem: {
              ...itemBase(turn, `local:${turn.providerTurnId}:compaction`, at, done ? at : null),
              status: done ? "completed" : "running",
              completedAt: done ? at : null,
              type: "compaction",
              driver: ATOMIC_PROVIDER,
            },
          });
        }
      });

      const ensureConnection = Effect.fn("AtomicAdapter.ensureConnection")(function* (
        title?: string,
      ) {
        if (connection !== undefined) return connection;
        const agentDir =
          options.settings.agentDir.length === 0
            ? undefined
            : expandHomePath(options.settings.agentDir, home);
        const current = yield* connect({
          command: options.settings.binaryPath.length > 0 ? options.settings.binaryPath : "atomic",
          args: [
            "--mode",
            "rpc",
            ...atomicSessionArgs(options.settings, title),
            "--extension",
            extensionPath,
          ],
          cwd,
          env: {
            ...options.environment,
            ...(agentDir === undefined ? {} : { [ATOMIC_AGENT_DIR_ENV]: agentDir }),
          },
        });
        connection = current;
        yield* current.events.pipe(
          Stream.runForEach((record) =>
            handle(record).pipe(
              Effect.catch((error) =>
                touchSession(
                  session.status,
                  error instanceof Error ? error.message : "Atomic event failed.",
                ),
              ),
              Effect.ensuring(noteHandled),
            ),
          ),
          Effect.catch((error) => failStream(error.message)),
          Effect.forkIn(scope),
        );
        yield* touchSession("ready");
        return current;
      });

      const request = Effect.fn("AtomicAdapter.request")(function* (
        record: Record<string, unknown>,
        timeout?: Duration.Input,
      ) {
        const current = connection;
        if (current === undefined) return yield* protocolError("Atomic RPC is not connected.");
        const response = yield* current
          .request(record, timeout)
          .pipe(Effect.mapError((cause) => protocolError(cause.message)));
        yield* waitFor(response.precedingEventSequence);
        return response;
      });

      const applySelection = Effect.fn("AtomicAdapter.applySelection")(function* (
        selection: ProviderAdapter.ProviderAdapterV2OpenSessionInput["modelSelection"],
      ) {
        const parsed = parseAtomicModelSlug(selection.model);
        if (parsed !== undefined) {
          yield* request({ type: "set_model", provider: parsed.provider, modelId: parsed.modelId });
        }
        const level = thinkingLevelFromSelection(selection);
        if (level !== undefined) yield* request({ type: "set_thinking_level", level });
        session = { ...session, model: selection.model, updatedAt: yield* DateTime.now };
      });

      const makeThread = Effect.fn("AtomicAdapter.makeThread")(function* (
        threadId: ProviderAdapter.ProviderAdapterV2EnsureThreadInput["threadId"],
        title?: string,
      ) {
        const at = yield* DateTime.now;
        const localKey = `local:${yield* randomUuidV4}`;
        const thread: OrchestrationV2ProviderThread = {
          id: ids.derive.providerThread({
            driver: ATOMIC_PROVIDER,
            nativeThreadId: localKey,
            providerInstanceId: options.instanceId,
          }),
          driver: ATOMIC_PROVIDER,
          providerInstanceId: options.instanceId,
          providerSessionId: input.providerSessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: at,
          updatedAt: at,
          ...(title === undefined ? {} : { nativeMetadata: { title } }),
        };
        yield* publishThread(thread, false);
        return thread;
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: ATOMIC_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: session,
        canResumeAfterRestart: false,
        backgroundTasksEndWithProcess: true,
        events: Stream.fromQueue(events),
        hasPendingBackgroundWork: Effect.sync(() => workflows.size > 0),
        hasPendingBackgroundWorkForThread: (thread) =>
          Effect.sync(
            () =>
              threads.has(thread.id) &&
              [...workflows.values()].some((run) =>
                [...run.agents.values()].some(
                  (agent) => agent.state === "running" || agent.state === "queued",
                ),
              ),
          ),
        ensureThread: Effect.fn("AtomicAdapter.ensureThread")(function* (
          turnInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
        ) {
          if (turnInput.forceNewNativeThread && threads.size > 0) {
            return yield* new ProviderAdapter.ProviderAdapterEnsureThreadError({
              driver: ATOMIC_PROVIDER,
              threadId: turnInput.threadId,
              cause: new Error(
                "Atomic keeps one native session per process. A new native thread needs a new session.",
              ),
            });
          }
          const existing = turnInput.existingProviderThread;
          if (existing !== undefined && !turnInput.forceNewNativeThread) {
            threads.set(existing.id, existing);
            yield* ensureConnection(turnInput.title);
            const nativeId = existing.nativeThreadRef?.nativeId;
            if (
              typeof nativeId === "string" &&
              (nativeId.includes("/") || nativeId.endsWith(".jsonl"))
            ) {
              sessionFile = nativeId;
              yield* request({ type: "switch_session", sessionPath: nativeId });
            }
            return existing;
          }
          yield* ensureConnection(turnInput.title);
          return yield* makeThread(turnInput.threadId, turnInput.title);
        }),
        resumeThread: Effect.fn("AtomicAdapter.resumeThread")(function* (
          turnInput: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]>[0],
        ) {
          yield* ensureConnection();
          const nativeId = turnInput.providerThread.nativeThreadRef?.nativeId;
          const file =
            typeof nativeId === "string" && (nativeId.includes("/") || nativeId.endsWith(".jsonl"))
              ? nativeId
              : sessionFile;
          if (turnInput.importedNativeSession && file === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterResumeThreadError({
              driver: ATOMIC_PROVIDER,
              providerSessionId: input.providerSessionId,
              providerThreadId: turnInput.providerThread.id,
              cause: new Error(ATOMIC_PROTOCOL_EVIDENCE.nativeHistoryWithoutSessionFile),
            });
          }
          if (file !== undefined) {
            sessionFile = file;
            yield* request({ type: "switch_session", sessionPath: file });
          }
          threads.set(turnInput.providerThread.id, turnInput.providerThread);
          return turnInput.providerThread;
        }),
        injectHistory: () => Effect.succeed(false),
        resumeTurn: (turnInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderResumeUnsupportedError({
              driver: ATOMIC_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
            }),
          ),
        // ProviderCompactionUnsupportedError is outside ProviderAdapterV2Error, so the
        // method stays absent and the caller fails closed instead of a succeeding compact.
        applyModelSelection: Effect.fn("AtomicAdapter.applyModelSelection")(function* (turnInput: {
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly modelSelection: ProviderAdapter.ProviderAdapterV2OpenSessionInput["modelSelection"];
        }) {
          if (connection === undefined) return;
          yield* applySelection(turnInput.modelSelection);
        }),
        stopTask: Effect.fn("AtomicAdapter.stopTask")(function* (turnInput: {
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly taskId: string;
        }) {
          const known = [...workflows.values()].find((run) => run.agents.has(turnInput.taskId));
          if (known === undefined || connection === undefined) {
            return yield* protocolError("Atomic has no running workflow stage with that id.");
          }
          const turn = active;
          if (turn !== undefined) turn.controlPrompt = true;
          yield* request(
            atomicPromptRecord({
              message: workflowActionCommand("interrupt", {
                action: "interrupt",
                runId: known.runId,
                stageId: turnInput.taskId,
              }),
            }),
            Duration.infinity,
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (turn !== undefined) turn.controlPrompt = false;
              }),
            ),
          );
        }),
        startTurn: Effect.fn("AtomicAdapter.startTurn")(function* (
          turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
        ) {
          if (active !== undefined && !active.settled) {
            return yield* protocolError(
              "Atomic already has an active turn.",
              "previous_turn_active",
            );
          }
          yield* ensureConnection(turnInput.appThread.title);
          yield* applySelection(turnInput.modelSelection).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: ATOMIC_PROVIDER,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause,
                  refusedBeforePrompt: true,
                }),
            ),
          );
          const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
          for (const attachment of turnInput.message.attachments) {
            if (!isProviderNativeImageAttachment(attachment)) continue;
            const attachmentPath = host.resolveAttachmentPath(attachment);
            if (attachmentPath === null) {
              return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: ATOMIC_PROVIDER,
                threadId: turnInput.threadId,
                providerThreadId: turnInput.providerThread.id,
                runId: turnInput.runId,
                refusedBeforePrompt: true,
                cause: protocolError(
                  "Atomic could not read an image attachment.",
                  "attachment_unreadable",
                ),
              });
            }
            const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: ATOMIC_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    refusedBeforePrompt: true,
                    cause: protocolError(cause.message, "attachment_unreadable"),
                  }),
              ),
            );
            images.push({
              type: "image",
              data: Buffer.from(bytes).toString("base64"),
              mimeType: attachment.mimeType,
            });
          }
          const noted = yield* providerMessageTextWithAttachmentPaths({
            text:
              turnInput.message.text.trim().length === 0 && images.length > 0
                ? ATOMIC_IMAGE_PROMPT_FALLBACK
                : turnInput.message.text,
            attachments: turnInput.message.attachments,
            resolveAttachmentPath: host.resolveAttachmentPath,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: ATOMIC_PROVIDER,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  refusedBeforePrompt: true,
                  cause,
                }),
            ),
          );
          const message = promptText({
            text: noted,
            hasImages: images.length > 0,
            context: turnInput.appContext,
            fileNotes: [],
          });
          const startedAt = yield* DateTime.now;
          const providerTurnId = ids.derive.providerTurn({
            driver: ATOMIC_PROVIDER,
            nativeTurnId: `${turnInput.providerThread.id}:${turnInput.runId}`,
          });
          active = {
            input: turnInput,
            providerTurnId,
            startedAt,
            itemOrdinal: 0,
            itemMetadata: new Map(),
            tools: new Map(),
            assistantText: "",
            reasoningText: "",
            controlPrompt: false,
            sawProviderActivity: false,
            settled: false,
          };
          const userItemId = ids.derive.userTurnItem({ messageId: turnInput.message.messageId });
          yield* emit({
            type: "turn_item.updated",
            driver: ATOMIC_PROVIDER,
            turnItem: {
              id: userItemId,
              threadId: turnInput.threadId,
              runId: turnInput.runId,
              nodeId: turnInput.rootNodeId,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: null,
              startedAt,
              completedAt: startedAt,
              updatedAt: startedAt,
              type: "user_message",
              messageId: turnInput.message.messageId,
              inputIntent: "turn_start",
              text: turnInput.message.text,
              attachments: [...turnInput.message.attachments],
              createdBy: turnInput.message.createdBy,
              creationSource: turnInput.message.creationSource,
            },
          });
          yield* emit({
            type: "provider_turn.updated",
            driver: ATOMIC_PROVIDER,
            threadId: turnInput.threadId,
            providerTurn: {
              id: providerTurnId,
              providerThreadId: turnInput.providerThread.id,
              nodeId: turnInput.rootNodeId,
              runAttemptId: turnInput.attemptId,
              nativeTurnRef: null,
              ordinal: positiveOrdinal(turnInput.providerTurnOrdinal),
              status: "running",
              startedAt,
              completedAt: null,
            },
          });
          yield* publishThread(
            {
              ...turnInput.providerThread,
              status: "active",
              updatedAt: startedAt,
              firstRunOrdinal:
                turnInput.providerThread.firstRunOrdinal ?? positiveOrdinal(turnInput.runOrdinal),
              lastRunOrdinal: positiveOrdinal(turnInput.runOrdinal),
            },
            false,
          );
          yield* touchSession("running");
          const prompted = yield* request(
            atomicPromptRecord({ message, ...(images.length === 0 ? {} : { images }) }),
            Duration.infinity,
          ).pipe(Effect.result);
          if (prompted._tag === "Failure") {
            // A failed RPC after writing a prompt cannot prove that the provider never received it.
            if (active?.sawProviderActivity !== true) {
              if (active !== undefined && !active.settled) {
                yield* settle("failed", "Atomic rejected the prompt.");
              }
              return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: ATOMIC_PROVIDER,
                threadId: turnInput.threadId,
                providerThreadId: turnInput.providerThread.id,
                runId: turnInput.runId,
                refusedBeforePrompt: false,
                cause: prompted.failure,
              });
            }
            if (active !== undefined && !active.settled) {
              active.pendingError = "Atomic rejected the prompt.";
              yield* settle("failed", "Atomic rejected the prompt.");
            }
            return;
          }
          if (active !== undefined && !active.settled) {
            const state = yield* request({ type: "get_state" });
            const usage = usageFromState(state.data);
            if (usage !== undefined) contextUsage = usage;
            const file = sessionFileFromStateRecord(state.data);
            if (file.kind === "path") {
              sessionFile = file.path;
              const thread = threads.get(turnInput.providerThread.id);
              if (thread !== undefined) {
                yield* publishThread(
                  {
                    ...thread,
                    nativeThreadRef: providerRef(file.path),
                    updatedAt: yield* DateTime.now,
                  },
                  workflows.size > 0,
                );
              }
            }
            const streaming = streamingFromStateRecord(state.data);
            if (streaming === "settled") yield* settle("completed");
            else if (streaming === "gap") yield* settle("failed", GAP_DETAIL);
          }
        }),
        steerTurn: Effect.fn("AtomicAdapter.steerTurn")(function* (
          turnInput: ProviderAdapter.ProviderAdapterV2SteerInput,
        ) {
          if (
            active === undefined ||
            active.settled ||
            active.providerTurnId !== turnInput.providerTurnId
          ) {
            return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
              driver: ATOMIC_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
            });
          }
          if (connection === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver: ATOMIC_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
            });
          }
          yield* emit({
            type: "steer.updated",
            driver: ATOMIC_PROVIDER,
            threadId: turnInput.threadId,
            runId: turnInput.runId,
            messageId: turnInput.message.messageId,
            status: "pending",
          });
          const steered = yield* request(
            atomicPromptRecord({
              message: turnInput.message.text,
              streamingBehavior: "steer",
            }),
            Duration.infinity,
          ).pipe(Effect.result);
          if (steered._tag === "Failure") {
            yield* emit({
              type: "steer.updated",
              driver: ATOMIC_PROVIDER,
              threadId: turnInput.threadId,
              runId: turnInput.runId,
              messageId: turnInput.message.messageId,
              status: "cancelled",
            });
            return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
              driver: ATOMIC_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
              cause: steered.failure,
            });
          }
          yield* emit({
            type: "steer.updated",
            driver: ATOMIC_PROVIDER,
            threadId: turnInput.threadId,
            runId: turnInput.runId,
            messageId: turnInput.message.messageId,
            status: "completed",
            atPromptStart: true,
          });
        }),
        interruptTurn: Effect.fn("AtomicAdapter.interruptTurn")(function* (
          turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput,
        ) {
          if (connection === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterInterruptError({
              driver: ATOMIC_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
            });
          }
          const turn = active;
          if (turn === undefined) return;
          if (turn.providerTurnId !== turnInput.providerTurnId) {
            return yield* new ProviderAdapter.ProviderAdapterInterruptError({
              driver: ATOMIC_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
            });
          }
          turn.interruptRequested = true;
          yield* request({ type: "abort" }).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                delete turn.interruptRequested;
              }),
            ),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterInterruptError({
                  driver: ATOMIC_PROVIDER,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                  cause,
                }),
            ),
          );
          if (active?.providerTurnId === turnInput.providerTurnId) yield* settle("interrupted");
        }),
        respondToRuntimeRequest: Effect.fn("AtomicAdapter.respondToRuntimeRequest")(function* (
          turnInput: ProviderAdapter.ProviderAdapterV2RuntimeRequestResponseInput,
        ) {
          const pending = pendingUi.get(String(turnInput.requestId));
          if (pending === undefined || connection === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
              driver: ATOMIC_PROVIDER,
              requestId: turnInput.requestId,
              cause: new Error(`Unknown Atomic UI request: ${turnInput.requestId}`),
            });
          }
          const answer = turnInput.answers?.[`${pending.atomicRequestId}:answer`];
          yield* connection
            .notify({
              type: "extension_ui_response",
              id: pending.atomicRequestId,
              ...extensionUiResponse({
                method: pending.method,
                ...(turnInput.decision === undefined ? {} : { decision: turnInput.decision }),
                value: answer,
              }),
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: ATOMIC_PROVIDER,
                    requestId: turnInput.requestId,
                    cause,
                  }),
              ),
            );
          pendingUi.delete(String(turnInput.requestId));
          const at = yield* DateTime.now;
          yield* emit({
            type: "runtime_request.updated",
            driver: ATOMIC_PROVIDER,
            runtimeRequest: {
              id: pending.requestId,
              nodeId: ids.derive.approvalNode({ requestId: pending.requestId }),
              providerTurnId: active?.providerTurnId ?? null,
              nativeRequestRef: providerRef(pending.atomicRequestId, "strong"),
              kind: "user_input",
              status: "resolved",
              responseCapability: {
                type: "live",
                providerSessionId: input.providerSessionId,
              },
              createdAt: at,
              resolvedAt: at,
              ...(turnInput.decision === undefined ? {} : { decision: turnInput.decision }),
              ...(turnInput.answers === undefined ? {} : { answers: turnInput.answers }),
            },
          });
        }),
        readThreadSnapshot: (turnInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
              driver: ATOMIC_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
              cause: new Error(ATOMIC_PROTOCOL_EVIDENCE.nativeHistoryWithoutSessionFile),
            }),
          ),
        rollbackThread: (turnInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: ATOMIC_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
              cause: new Error(ATOMIC_PROTOCOL_EVIDENCE.rollback),
            }),
          ),
        forkThread: (turnInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterForkThreadError({
              driver: ATOMIC_PROVIDER,
              providerThreadId: turnInput.sourceProviderThread.id,
              cause: new Error(ATOMIC_PROTOCOL_EVIDENCE.fork),
            }),
          ),
      };

      yield* touchSession("ready");
      return runtime;
    }),
  });
});
