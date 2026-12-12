import {
  PlanId,
  type RuntimeRequestId,
  type ChatAttachment,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ProviderApprovalDecision,
  type ProviderInstanceEnvironment,
  type ProviderInstanceId,
  type ProviderThreadId,
  type ProviderTurnId,
  type ResolvedProviderInstanceEnvironment,
  type TurnItemId,
} from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import type { ProviderAdapterDriver } from "@t3tools/provider-core/server/adapterDriver";
import { ProviderAdapterDriverCreateError } from "@t3tools/provider-core/server/adapterDriver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { OmpSettings } from "../settings.ts";
import { parseOmpPromptIntent } from "./commands.ts";
import { OMP_PROTOCOL_VERSION, OMP_PROVIDER, OmpProviderCapabilitiesV2 } from "./identity.ts";
import { buildOmpSessionLaunch, ompSessionFileId } from "./launch.ts";
import {
  isOmpRecord,
  ompBoolean,
  ompNumber,
  ompString,
  parseOmpModelSlug,
  type OmpRpcRecord,
} from "./records.ts";
import {
  makeOmpRpcConnection,
  OmpRpcError,
  type OmpRpcConnection,
  type OmpRpcResponse,
  type OmpRpcSpawnOptions,
} from "./rpc.ts";
import {
  beginOmpPrompt,
  idleOmpSettlement,
  interruptOmpSettlement,
  noteOmpAgentEnd,
  noteOmpAgentStart,
  noteOmpChildSettled,
  noteOmpChildStart,
  type OmpSettlementDecision,
  type OmpSettlementState,
} from "./settlement.ts";
import { ompWorkflowScriptPath } from "./transcript.ts";
import {
  advertisedOmpThinkingLevels,
  requestedOmpThinkingLevel,
  supportedOmpThinkingLevel,
} from "./thinking.ts";
import {
  interruptOmpWorkflow,
  parseOmpTodoPhases,
  projectOmpWorkflow,
  type OmpWorkflowProjection,
} from "./workflow.ts";

const isProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isSteerDeclined = Schema.is(ProviderAdapter.ProviderAdapterSteerDeclinedError);
const isInterruptError = Schema.is(ProviderAdapter.ProviderAdapterInterruptError);
const isRuntimeResponseError = Schema.is(
  ProviderAdapter.ProviderAdapterRuntimeRequestResponseError,
);

const CHILD_INTERRUPTED = "Oh My Pi child was interrupted.";
const COMPUTER_TOOL = /^(?:computer_|preview_)/u;

type OmpSubagentActivity = NonNullable<OrchestrationV2Subagent["activity"]>;
type OmpSubagent = OrchestrationV2Subagent;

export interface OmpAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: OmpSettings;
  readonly instanceEnvironment?: ProviderInstanceEnvironment | ResolvedProviderInstanceEnvironment;
  readonly connect?: (
    options: OmpRpcSpawnOptions,
  ) => Effect.Effect<OmpRpcConnection, OmpRpcError, Scope.Scope>;
}

type AdapterError = ProviderAdapter.ProviderAdapterV2Error;
type Event = ProviderAdapter.ProviderAdapterV2Event;

interface Dialog {
  readonly requestId: RuntimeRequestId;
  readonly nativeId: string;
  readonly method: string;
  readonly itemId: TurnItemId;
  readonly nodeId: NodeId;
  request: OrchestrationV2RuntimeRequest;
}

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurnId: ProviderTurnId;
  providerTurn: OrchestrationV2ProviderTurn;
  ordinal: number;
  readonly itemMetadata: Map<
    TurnItemId,
    { readonly ordinal: number; readonly startedAt: DateTime.Utc }
  >;
  readonly tools: Map<string, { readonly name: string; readonly input: unknown }>;
  messageOrdinal: number;
  currentMessageId: string | undefined;
  failure: OrchestrationV2ProviderFailure | undefined;
  outcome: "completed" | "cancelled" | "failed";
  rootResultReceived: boolean;
  readonly prompts: Map<
    string,
    {
      readonly root: boolean;
      readonly steer:
        | Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["steerTurn"]>[0]
        | undefined;
    }
  >;
  usage: unknown;
}

interface ChildState {
  readonly id: string;
  readonly nodeId: NodeId;
  subagent: OmpSubagent;
  settled: boolean;
}

interface SessionState {
  closed: boolean;
  suppressUntilNextTurn: boolean;
  settlement: OmpSettlementState;
  thread: OrchestrationV2ProviderThread | undefined;
  turn: ActiveTurn | undefined;
  lastTurn: ActiveTurn | undefined;
  pendingChildFrames: OmpRpcRecord[];
  pendingTodoPhases: ReturnType<typeof parseOmpTodoPhases>;
  sessionFile: string | undefined;
  appliedModel: string | undefined;
  baselineModel: string | undefined;
  baselineThinking: string | undefined;
  liveModel: unknown;
  contextUsage: unknown;
  advertised: Map<string, readonly string[]>;
  dialogs: Map<string, Dialog>;
  children: Map<string, ChildState>;
  settledChildIds: Set<string>;
  lateChildIds: Set<string>;
  workflow: OmpWorkflowProjection | undefined;
  workflowOwner: ActiveTurn | undefined;
  scriptPath: string | undefined;
  messages: OrchestrationV2ConversationMessage[];
  requests: OrchestrationV2RuntimeRequest[];
  providerSession: OrchestrationV2ProviderSession;
  anchorNodeId: NodeId;
}

function textOf(value: unknown, kind: "text" | "thinking" = "text"): string {
  if (typeof value === "string") return kind === "text" ? value : "";
  if (!Array.isArray(value)) return "";
  return value
    .flatMap((block) => {
      if (!isOmpRecord(block) || block.type !== kind) return [];
      const text = kind === "thinking" ? block.thinking : block.text;
      return typeof text === "string" ? [text] : [];
    })
    .join("");
}

function nativeRef(nativeId: string | null, strength: "strong" | "weak" | "none" = "strong") {
  return { driver: OMP_PROVIDER, nativeId, strength } as const;
}

function childStatus(status: string): OrchestrationV2Subagent["status"] {
  if (status === "completed") return "completed";
  if (status === "failed" || status === "error") return "failed";
  if (status === "aborted" || status === "cancelled") return "cancelled";
  if (status === "interrupted") return "interrupted";
  if (status === "blocked" || status === "waiting") return "waiting";
  if (status === "pending") return "pending";
  return "running";
}

function isTerminalChild(status: string): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "error" ||
    status === "aborted" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

export const makeOmpAdapterV2 = Effect.fn("makeOmpAdapterV2")(function* (
  options: OmpAdapterV2Options,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const host = yield* ProviderHost.ProviderHost;
  const continuations = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const home = yield* HostProcess.HomeDirectory;
  const baseEnvironment = yield* HostProcess.Environment;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const connect = options.connect ?? makeOmpRpcConnection;
  const activeThreadIds = new Set<ProviderThreadId>();

  const protocol = (
    detail: string,
    cause?: unknown,
    reason?: "previous_turn_active" | "attachment_unreadable",
  ) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: OMP_PROVIDER,
      detail,
      ...(cause === undefined ? {} : { cause }),
      ...(reason === undefined ? {} : { reason }),
    });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: OMP_PROVIDER,
    getCapabilities: Effect.fn("OmpAdapter.getCapabilities")(function () {
      return Effect.succeed(OmpProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("OmpAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    needsOwnTurn: Effect.fn("OmpAdapter.needsOwnTurn")(function (input) {
      return Effect.succeed(
        !activeThreadIds.has(input.providerThreadId) ||
          parseOmpPromptIntent(input.text).kind === "prompt",
      );
    }),
    openSession: Effect.fn("OmpAdapter.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      if (input.runtimePolicy.interactionMode === "plan") {
        return yield* protocol("Oh My Pi does not support dedicated Plan mode.");
      }
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? host.paths.cwd;
      const launch = buildOmpSessionLaunch({
        settings: options.settings,
        runtimeMode: input.runtimePolicy.runtimeMode,
        environment: baseEnvironment,
        ...(options.instanceEnvironment === undefined
          ? {}
          : { instanceEnvironment: options.instanceEnvironment }),
        home,
      });
      if (!launch.ok) return yield* protocol(launch.message);
      const initialSessionFile = ompSessionFileId(input.initialNativeThreadId);
      const openedAt = yield* DateTime.now;
      const anchorNodeId = IdAllocator.derive.nodeFromProviderItem({
        driver: OMP_PROVIDER,
        nativeItemId: `session:${input.providerSessionId}`,
      });
      const state: SessionState = {
        closed: false,
        suppressUntilNextTurn: false,
        settlement: idleOmpSettlement(),
        thread: undefined,
        turn: undefined,
        lastTurn: undefined,
        pendingChildFrames: [],
        pendingTodoPhases: undefined,
        sessionFile: undefined,
        appliedModel: undefined,
        baselineModel: undefined,
        baselineThinking: undefined,
        liveModel: undefined,
        contextUsage: undefined,
        advertised: new Map(),
        dialogs: new Map(),
        children: new Map(),
        settledChildIds: new Set(),
        lateChildIds: new Set(),
        workflow: undefined,
        workflowOwner: undefined,
        scriptPath: undefined,
        messages: [],
        requests: [],
        anchorNodeId,
        providerSession: {
          id: input.providerSessionId,
          driver: OMP_PROVIDER,
          providerInstanceId: options.instanceId,
          status: "starting",
          cwd,
          model: input.modelSelection.model,
          capabilities: OmpProviderCapabilitiesV2,
          createdAt: openedAt,
          updatedAt: openedAt,
          lastError: null,
        },
      };
      const workflowEpoch = yield* ids.allocate
        .plan({ threadId: input.threadId, driver: OMP_PROVIDER })
        .pipe(
          Effect.mapError((cause) => protocol("Could not allocate an Oh My Pi plan epoch.", cause)),
        );
      let promptSequence = 0;
      const outgoing = yield* Queue.unbounded<Event, AdapterError>();
      const connection = yield* connect({
        command: options.settings.binaryPath,
        args: launch.plan.args,
        cwd,
        env: launch.plan.env,
      }).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: OMP_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );
      const gate = yield* Semaphore.make(1);
      const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) => gate.withPermits(1)(effect);
      const publish = (event: Event) => Queue.offer(outgoing, event).pipe(Effect.asVoid);

      // These helpers run inside an already spanned session operation, including one span per RPC event.
      const publishSession = Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null,
      ) {
        const updatedAt = yield* DateTime.now;
        state.providerSession = {
          ...state.providerSession,
          status,
          updatedAt,
          lastError,
          model: state.appliedModel ?? state.providerSession.model,
        };
        yield* publish({
          type: "provider_session.updated",
          driver: OMP_PROVIDER,
          providerSession: state.providerSession,
        });
      });

      const pendingTasks = () =>
        [...state.children.values()].flatMap((child) =>
          child.settled
            ? []
            : [
                {
                  kind: "subagent" as const,
                  taskId: child.id,
                  ...(child.subagent.title === null ? {} : { description: child.subagent.title }),
                },
              ],
        );

      const publishThread = Effect.fnUntraced(function* () {
        if (state.thread === undefined) return;
        const updatedAt = yield* DateTime.now;
        state.thread = {
          ...state.thread,
          updatedAt,
          status: state.closed ? "error" : state.turn === undefined ? "idle" : "active",
          pendingBackgroundTasks: pendingTasks(),
          nativeThreadRef: nativeRef(
            state.sessionFile ?? state.thread.nativeThreadRef?.nativeId ?? null,
            state.sessionFile === undefined ? "weak" : "strong",
          ),
        };
        yield* publish({
          type: "provider_thread.updated",
          driver: OMP_PROVIDER,
          providerThread: state.thread,
          pendingBackgroundWork: pendingTasks().length > 0 || state.lateChildIds.size > 0,
        });
      });

      const failStream = Effect.fnUntraced(function* (cause: unknown) {
        if (state.closed) return;
        state.closed = true;
        if (state.turn !== undefined) {
          state.turn.failure = makeProviderFailure({
            message: "Oh My Pi event stream closed.",
            class: "provider_error",
          });
          yield* settleDependents("failed", "Oh My Pi event stream closed.");
          yield* applyDecision(
            {
              _tag: "settle",
              state: interruptOmpSettlement(state.settlement).state,
              status: "failed",
            },
            "broken",
          );
        } else yield* settleDependents("failed", "Oh My Pi event stream closed.");
        yield* publishSession("error", "Oh My Pi event stream closed.");
        yield* connection.terminate;
        yield* Queue.fail(
          outgoing,
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: OMP_PROVIDER,
            providerSessionId: input.providerSessionId,
            cause,
          }),
        );
      });

      const request = (record: OmpRpcRecord) =>
        connection.request(record).pipe(
          Effect.catch((cause) =>
            Effect.gen(function* () {
              // Drain inline: an event handler cannot await a barrier advanced by that same handler.
              yield* applyMany(cause.precedingEvents ?? [], false);
              return yield* protocol(cause.message, cause);
            }),
          ),
        );

      const applyDecision = Effect.fnUntraced(function* (
        decision: OmpSettlementDecision,
        disposition: "reusable" | "broken" = "reusable",
      ) {
        state.settlement = decision.state;
        if (decision._tag !== "settle" || state.turn === undefined || state.thread === undefined)
          return;
        const turn = state.turn;
        yield* cancelDialogs("");
        const completedAt = yield* DateTime.now;
        turn.providerTurn = {
          ...turn.providerTurn,
          status: decision.status === "cancelled" ? "cancelled" : decision.status,
          completedAt,
        };
        activeThreadIds.delete(state.thread.id);
        yield* publish({
          type: "provider_turn.updated",
          driver: OMP_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
        if (decision.status === "failed") {
          const failure =
            turn.failure ??
            makeProviderFailure({ message: "Oh My Pi turn failed.", class: "provider_error" });
          yield* publish({
            type: "turn.terminal",
            driver: OMP_PROVIDER,
            providerThreadId: state.thread.id,
            providerTurnId: turn.providerTurnId,
            runOrdinal: Math.max(1, turn.input.runOrdinal),
            failureItemOrdinal: 1,
            status: "failed",
            failure,
            threadDisposition: disposition,
          });
        } else {
          yield* publish({
            type: "turn.terminal",
            driver: OMP_PROVIDER,
            providerThreadId: state.thread.id,
            providerTurnId: turn.providerTurnId,
            runOrdinal: Math.max(1, turn.input.runOrdinal),
            status: decision.status === "cancelled" ? "cancelled" : decision.status,
            failure: null,
            threadDisposition: disposition,
          });
        }
        turn.tools.clear();
        turn.prompts.clear();
        state.turn = undefined;
        if (disposition === "reusable") yield* publishSession("ready", null);
        yield* publishThread();
      });

      const rememberSessionFile = (data: unknown) => {
        const file = ompString(data, "sessionFile") ?? ompString(data, "sessionPath");
        if (file !== undefined) state.sessionFile = file;
      };

      const rememberModel = (data: unknown) => {
        if (!isOmpRecord(data)) return;
        if (isOmpRecord(data.model)) {
          state.liveModel = data.model;
          const provider = ompString(data.model, "provider");
          const id = ompString(data.model, "id") ?? ompString(data.model, "modelId");
          if (provider !== undefined && id !== undefined) {
            const slug = `${provider}/${id}`;
            if (state.baselineModel === undefined) {
              state.baselineModel = slug;
              state.baselineThinking =
                ompString(data, "configuredThinkingLevel") ?? ompString(data, "thinkingLevel");
            }
            state.appliedModel = slug;
            state.advertised.set(
              slug,
              advertisedOmpThinkingLevels(data.model, data.thinkingLevels),
            );
          }
        }
        state.contextUsage = data.contextUsage ?? state.contextUsage;
      };

      const reportUsage = Effect.fnUntraced(function* (
        source: "message" | "snapshot" = "snapshot",
      ) {
        const turn = state.turn;
        if (turn === undefined) return;
        const usage = turn.usage;
        const usedTokens =
          source === "message"
            ? ompNumber(usage, "totalTokens")
            : (ompNumber(state.contextUsage, "tokens") ?? ompNumber(usage, "totalTokens"));
        if (usedTokens === undefined) return;
        const now = yield* DateTime.now;
        const count = (value: unknown, key: string) => {
          const number = ompNumber(value, key);
          return number === undefined ? undefined : Math.max(0, Math.trunc(number));
        };
        const cached = count(usage, "cacheRead");
        const inputTokens = count(usage, "input");
        const outputTokens = count(usage, "output");
        const maxTokens =
          count(state.contextUsage, "contextWindow") ?? count(state.liveModel, "contextWindow");
        turn.providerTurn = {
          ...turn.providerTurn,
          tokenUsage: {
            usedTokens: Math.max(0, Math.trunc(usedTokens)),
            ...(maxTokens === undefined ? {} : { maxTokens }),
            ...(inputTokens === undefined
              ? {}
              : { inputTokens: inputTokens + (cached ?? 0) + (count(usage, "cacheWrite") ?? 0) }),
            ...(cached === undefined ? {} : { cachedInputTokens: cached }),
            ...(outputTokens === undefined ? {} : { outputTokens }),
            updatedAt: DateTime.formatIso(now),
          },
        };
        yield* publish({
          type: "provider_turn.updated",
          driver: OMP_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
      });

      const projectTodos = Effect.fnUntraced(function* (
        phases: ReturnType<typeof parseOmpTodoPhases>,
        todoMutation: boolean,
      ) {
        if (phases === undefined) return;
        if (state.thread === undefined) {
          state.pendingTodoPhases = phases;
          return;
        }
        const now = yield* DateTime.now;
        const projection = projectOmpWorkflow({
          threadId: state.thread.appThreadId ?? input.threadId,
          epoch: workflowEpoch,
          previous: state.workflow,
          phases,
          ...(state.scriptPath === undefined ? {} : { scriptPath: state.scriptPath }),
          todoMutation,
          nowMs: DateTime.toEpochMillis(now),
        });
        if (projection === undefined) return;
        if (state.workflow?.runId !== projection.runId)
          state.workflowOwner = state.turn ?? state.lastTurn;
        state.workflow = projection;
        state.scriptPath = undefined;
        yield* publishWorkflow(projection, now);
      });

      const publishWorkflow = Effect.fnUntraced(function* (
        projection: OmpWorkflowProjection,
        now: DateTime.Utc,
      ) {
        if (state.thread === undefined) return;
        const nodeId = IdAllocator.derive.nodeFromProviderItem({
          driver: OMP_PROVIDER,
          nativeItemId: projection.runId,
        });
        const subagent: OmpSubagent = {
          id: nodeId,
          threadId: state.thread.appThreadId ?? input.threadId,
          runId: state.workflowOwner?.input.runId ?? null,
          parentNodeId: state.workflowOwner?.input.rootNodeId ?? state.anchorNodeId,
          origin: "provider_native",
          createdBy: "agent",
          driver: OMP_PROVIDER,
          providerInstanceId: options.instanceId,
          providerThreadId: state.thread.id,
          childThreadId: null,
          nativeTaskRef: nativeRef(projection.runId),
          prompt: projection.agents[0]?.label ?? "Oh My Pi plan",
          title: "Oh My Pi plan",
          model: null,
          status: projection.rootState === "completed" ? "completed" : "running",
          result: projection.rootState === "completed" ? "Completed." : null,
          startedAt: now,
          completedAt: projection.rootState === "completed" ? now : null,
          updatedAt: now,
          workflow: {
            name: "Oh My Pi plan",
            phases: [...projection.phases],
            agents: projection.agents,
            runHandles: {
              runId: projection.runId,
              ...(projection.scriptPath === undefined ? {} : { scriptPath: projection.scriptPath }),
            },
          },
        };
        yield* publish({ type: "subagent.updated", driver: OMP_PROVIDER, subagent });
        const planId = PlanId.make(`plan:${projection.runId}`);
        const plan: OrchestrationV2PlanArtifact = {
          id: planId,
          threadId: subagent.threadId,
          runId: subagent.runId,
          nodeId,
          status: projection.rootState === "completed" ? "completed" : "active",
          kind: "todo_list",
          steps: projection.agents.map((agent) => ({
            id: agent.nativeTaskId,
            text: agent.label,
            status:
              agent.nativeStatus === "running"
                ? "running"
                : agent.nativeStatus === "completed"
                  ? "completed"
                  : "pending",
          })),
        };
        yield* publish({ type: "plan.updated", driver: OMP_PROVIDER, plan });
        if (state.turn !== undefined) {
          const itemId = IdAllocator.derive.turnItemFromProviderItem({
            driver: OMP_PROVIDER,
            nativeItemId: `todo:${projection.runId}`,
          });
          yield* publish({
            type: "turn_item.updated",
            driver: OMP_PROVIDER,
            turnItem: itemShell(
              state.turn,
              itemId,
              nodeId,
              "todo_list",
              projection.rootState === "completed" ? "completed" : "running",
              now,
              {
                planId,
                steps: plan.kind === "todo_list" ? plan.steps : [],
              },
            ),
          });
        }
      });

      const syncTodos = Effect.fnUntraced(function* (
        todoMutation: boolean,
      ): Effect.fn.Return<void, ProviderAdapter.ProviderAdapterProtocolError> {
        const response = yield* request({ type: "get_state" }).pipe(Effect.result);
        if (response._tag === "Failure") return;
        rememberSessionFile(response.success.data);
        rememberModel(response.success.data);
        yield* reportUsage();
        yield* applyMany(response.success.precedingEvents, false);
        yield* projectTodos(
          parseOmpTodoPhases(
            isOmpRecord(response.success.data) ? response.success.data.todoPhases : undefined,
          ),
          todoMutation,
        );
      });

      const upsertChild = Effect.fnUntraced(function* (record: OmpRpcRecord, settle: boolean) {
        const id = ompString(record, "id");
        if (id === undefined) return;
        if (state.thread === undefined) {
          state.pendingChildFrames.push(record);
          return;
        }
        if (state.suppressUntilNextTurn) return;
        const existing = state.children.get(id);
        const status = ompString(record, "status") ?? existing?.subagent.status ?? "running";
        if (state.settledChildIds.has(id)) return;
        if (existing === undefined && isTerminalChild(status)) {
          state.settledChildIds.add(id);
          return;
        }
        const now = yield* DateTime.now;
        const nodeId =
          existing?.nodeId ??
          IdAllocator.derive.nodeFromProviderItem({
            driver: OMP_PROVIDER,
            nativeItemId: `subagent:${state.thread.id}:${id}`,
          });
        const role =
          ompString(record, "agent") ?? existing?.subagent.activity?.role ?? "OMP subagent";
        const description =
          ompString(record, "description") ??
          ompString(record, "task") ??
          existing?.subagent.title ??
          role;
        const sessionFile =
          ompString(record, "sessionFile") ?? existing?.subagent.activity?.transcriptPath;
        const agentIndex = ompNumber(record, "index") ?? ompNumber(record, "agentIndex");
        const lastTool = ompString(record, "currentTool") ?? ompString(record, "lastToolName");
        const parentTaskId = ompString(record, "parentToolCallId");
        const totalTokens = ompNumber(record, "tokens");
        const toolCalls = ompNumber(record, "toolCount");
        const durationMs = ompNumber(record, "durationMs");
        const terminal = settle || isTerminalChild(status);
        const mapped = childStatus(status);
        const activity: OmpSubagentActivity = {
          ...existing?.subagent.activity,
          role,
          ...(lastTool === undefined ? {} : { lastToolName: lastTool }),
          ...(sessionFile === undefined ? {} : { transcriptPath: sessionFile }),
          ...(agentIndex === undefined ? {} : { agentIndex }),
          ...(parentTaskId === undefined ? {} : { parentTaskId }),
          ...(totalTokens === undefined
            ? {}
            : { totalTokens: Math.max(0, Math.trunc(totalTokens)) }),
          ...(toolCalls === undefined ? {} : { toolCalls: Math.max(0, Math.trunc(toolCalls)) }),
          ...(durationMs === undefined ? {} : { durationMs: Math.max(0, Math.trunc(durationMs)) }),
        };
        const subagent: OmpSubagent = {
          id: nodeId,
          threadId: state.thread.appThreadId ?? input.threadId,
          runId:
            existing === undefined
              ? ((state.turn ?? state.lastTurn)?.input.runId ?? null)
              : existing.subagent.runId,
          parentNodeId:
            existing?.subagent.parentNodeId ??
            (state.turn ?? state.lastTurn)?.input.rootNodeId ??
            state.anchorNodeId,
          origin: "provider_native",
          createdBy: "agent",
          driver: OMP_PROVIDER,
          providerInstanceId: options.instanceId,
          providerThreadId: state.thread.id,
          childThreadId: null,
          nativeTaskRef: nativeRef(id),
          prompt: description,
          title: description,
          model:
            ompString(record, "modelOverride") ??
            ompString(record, "model") ??
            existing?.subagent.model ??
            null,
          status: terminal ? (mapped === "running" ? "completed" : mapped) : mapped,
          progress:
            ompString(record, "lastIntent") ??
            ompString(record, "progress") ??
            existing?.subagent.progress,
          result: terminal ? (ompString(record, "result") ?? mapped) : null,
          startedAt: existing?.subagent.startedAt ?? now,
          completedAt: terminal ? now : null,
          updatedAt: now,
          activity,
          ...(sessionFile === undefined
            ? {}
            : {
                workflow: {
                  phases: [],
                  agents: [],
                  runHandles: { runId: id, transcriptDir: path.dirname(sessionFile) },
                },
              }),
        };
        state.children.set(id, { id, nodeId, subagent, settled: terminal });
        if (terminal) {
          state.settledChildIds.add(id);
          state.lateChildIds.delete(id);
        }
        yield* publish({ type: "subagent.updated", driver: OMP_PROVIDER, subagent });
        if (state.settlement.phase === "settled" && !terminal) {
          const newlyLate = !state.lateChildIds.has(id);
          state.lateChildIds.add(id);
          if (newlyLate && state.thread.appThreadId !== null) {
            yield* continuations.offer({
              threadId: state.thread.appThreadId,
              providerThreadId: state.thread.id,
              driver: OMP_PROVIDER,
              detail: "Oh My Pi child started after the parent turn settled.",
              delivery: "adapter_buffered",
            });
          }
          return;
        }
        if (!terminal) {
          state.settlement = noteOmpChildStart(state.settlement, id);
          return;
        }
        const decision = noteOmpChildSettled(state.settlement, id);
        state.settlement = decision.state;
        yield* publishThread();
      });

      const rememberOutcome = (status: unknown, error: unknown) => {
        if (state.turn === undefined) return;
        if (status === "error") {
          state.turn.outcome = "failed";
          const code = ompString(error, "code");
          const httpStatus = ompNumber(error, "httpStatus");
          state.turn.failure = makeProviderFailure({
            message: ompString(error, "message") ?? "Oh My Pi provider request failed.",
            class: code === "cost_cap" || httpStatus === 429 ? "usage_limit" : "provider_error",
            code,
            retryable: ompBoolean(error, "retryable") ?? null,
          });
        } else if (status === "aborted" && state.turn.outcome !== "failed")
          state.turn.outcome = "cancelled";
      };

      // One span already covers the session operation that drains these events.
      const applyEvent = Effect.fnUntraced(function* (event: OmpRpcRecord, sync: boolean) {
        const type = ompString(event, "type") ?? "";
        if (
          state.suppressUntilNextTurn &&
          (type.startsWith("subagent_") ||
            type.startsWith("message_") ||
            type.startsWith("tool_") ||
            type.startsWith("agent_") ||
            type === "prompt_result")
        ) {
          return;
        }
        if (type === "extension_error") {
          yield* notice(
            ompString(event, "error") ??
              ompString(event, "message") ??
              "Oh My Pi extension failed.",
            "warning",
          );
          return;
        }
        if (type === "command_output") {
          yield* assistantText(textOf(event.content ?? event.text ?? event.message), false);
          return;
        }
        if (type === "agent_start") {
          state.settlement = noteOmpAgentStart(state.settlement);
          return;
        }
        if (type === "prompt_result") {
          const turn = state.turn;
          const id = ompString(event, "id");
          if (turn === undefined || id === undefined || !turn.prompts.has(id)) return;
          const ticket = turn.prompts.get(id);
          if (ticket === undefined) return;
          const queued = ticket.steer;
          turn.prompts.delete(id);
          if (ticket.root) turn.rootResultReceived = true;
          if (queued !== undefined)
            yield* publish({
              type: "steer.updated",
              driver: OMP_PROVIDER,
              threadId: queued.threadId,
              runId: queued.runId,
              messageId: queued.message.messageId,
              status: event.status === "completed" ? "completed" : "cancelled",
            });
          // A dropped follow-up belongs to its queue entry, not to the root's outcome.
          if (ticket.root) rememberOutcome(event.status, event.error);
          if (
            event.sessionSettled === true &&
            turn.rootResultReceived &&
            turn.prompts.size === 0 &&
            state.settlement.liveChildIds.size === 0
          )
            yield* applyDecision({
              _tag: "settle",
              state: { ...state.settlement, phase: "settled" },
              status: turn.outcome,
            });
          return;
        }
        if (type === "agent_end" || type === "agent_settled") {
          const terminal = ompBoolean(event, "isTerminal") !== false;
          const messages = Array.isArray(event.messages) ? event.messages : [];
          const assistant = messages.findLast(
            (message) => isOmpRecord(message) && message.role === "assistant",
          );
          rememberOutcome(ompString(assistant, "stopReason") ?? event.stopReason, {
            message: ompString(assistant, "errorMessage") ?? ompString(event, "error"),
            httpStatus: ompNumber(assistant, "errorStatus"),
          });
          const decision = noteOmpAgentEnd(state.settlement, terminal);
          if (
            decision._tag === "settle" &&
            state.turn?.rootResultReceived &&
            state.turn.prompts.size === 0
          ) {
            yield* applyDecision({ ...decision, status: state.turn.outcome });
          } else if (decision._tag === "continue") state.settlement = decision.state;
          if (sync) yield* syncTodos(false);
          return;
        }
        if (type.startsWith("subagent_")) {
          const payload = isOmpRecord(event.payload) ? event.payload : event;
          const progress = isOmpRecord(payload.progress) ? payload.progress : undefined;
          const nested = isOmpRecord(payload.event) ? payload.event : undefined;
          if (
            type === "subagent_event" &&
            state.thread !== undefined &&
            (ompString(payload, "id") === undefined || !state.children.has(String(payload.id)))
          )
            return;
          const child = progress === undefined ? { ...payload } : { ...payload, ...progress };
          if (nested !== undefined) {
            if (nested.type === "tool_execution_start") child.lastToolName = nested.toolName;
            const message = isOmpRecord(nested.message) ? nested.message : undefined;
            if (message?.role === "assistant") child.progress = textOf(message.content);
          }
          yield* upsertChild(
            child,
            type === "subagent_lifecycle" && isTerminalChild(ompString(child, "status") ?? ""),
          );
          return;
        }
        if (type === "extension_ui_request") {
          if (!state.suppressUntilNextTurn) yield* openDialog(event);
          return;
        }
        if (type.startsWith("message_")) {
          if (state.turn === undefined) return;
          const message = isOmpRecord(event.message) ? event.message : undefined;
          if (message === undefined || message.role !== "assistant") return;
          state.settlement = noteOmpAgentStart(state.settlement);
          if (type === "message_start") {
            state.turn.currentMessageId =
              ompString(event, "messageId") ?? `message-${++state.turn.messageOrdinal}`;
          }
          const messageId =
            ompString(event, "messageId") ??
            state.turn.currentMessageId ??
            `message-${++state.turn.messageOrdinal}`;
          state.turn.currentMessageId = messageId;
          state.turn.usage = message.usage ?? event.usage ?? state.turn.usage;
          yield* reportUsage("message");
          if (Array.isArray(message.content))
            for (const block of message.content) {
              if (!isOmpRecord(block) || block.type !== "toolCall" || typeof block.id !== "string")
                continue;
              const name = ompString(block, "name") ?? "";
              if (COMPUTER_TOOL.test(name)) continue;
              yield* toolEvent(
                { toolCallId: block.id, args: block.arguments },
                "tool_execution_update",
                name,
              );
            }
          const thinking = textOf(message.content, "thinking");
          if (thinking.length > 0)
            yield* reasoningText(thinking, type !== "message_end", messageId);
          yield* assistantText(
            textOf(message.content ?? message.text),
            type !== "message_end",
            messageId,
          );
          return;
        }
        if (type.startsWith("tool_execution_")) {
          const nativeToolId = ompString(event, "toolCallId");
          const previous =
            nativeToolId === undefined ? undefined : state.turn?.tools.get(nativeToolId);
          const toolName =
            ompString(event, "toolName") ?? ompString(event, "name") ?? previous?.name ?? "";
          if (COMPUTER_TOOL.test(toolName)) return;
          state.settlement = noteOmpAgentStart(state.settlement);
          yield* toolEvent(event, type, toolName);
          if (type === "tool_execution_end" && toolName === "write" && event.isError !== true) {
            const toolInput =
              nativeToolId === undefined ? undefined : state.turn?.tools.get(nativeToolId)?.input;
            const args = isOmpRecord(toolInput) ? toolInput : undefined;
            const written =
              ompString(args, "path") ??
              ompString(args, "file_path") ??
              ompString(args, "filePath");
            if (written !== undefined) {
              const script = ompWorkflowScriptPath(cwd, written);
              if (script !== undefined) state.scriptPath = script;
            }
          }
          if (
            sync &&
            type === "tool_execution_end" &&
            event.isError !== true &&
            toolName.toLowerCase().includes("todo")
          ) {
            yield* syncTodos(true);
          }
          return;
        }
        if (type.includes("compact")) {
          yield* compaction(type.endsWith("end") || type.endsWith("completed"));
        }
      });

      const applyMany = (events: readonly OmpRpcRecord[], sync: boolean) =>
        Effect.forEach(events, (event) => applyEvent(event, sync), { discard: true });

      const afterResponse = Effect.fnUntraced(function* (response: OmpRpcResponse, sync: boolean) {
        rememberSessionFile(response.data);
        yield* applyMany(response.precedingEvents, sync);
      });

      const notice = Effect.fnUntraced(function* (
        message: string,
        level: "info" | "warning" | "error",
      ) {
        if (state.turn === undefined) return;
        const now = yield* DateTime.now;
        const nativeItemId = `notice:${state.turn.ordinal}:${message.length}`;
        yield* publish({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: itemShell(
            state.turn,
            itemId(nativeItemId),
            nodeId(nativeItemId),
            "system_notice",
            "completed",
            now,
            { message, level },
          ),
        });
      });

      const assistantText = Effect.fnUntraced(function* (
        text: string,
        streaming: boolean,
        nativeMessageId = "command",
      ) {
        if (text.length === 0 || state.turn === undefined || state.thread === undefined) return;
        const now = yield* DateTime.now;
        const nativeItemId = `assistant:${state.turn.providerTurnId}:${nativeMessageId}`;
        const messageId = IdAllocator.derive.messageFromProviderItem({
          driver: OMP_PROVIDER,
          nativeItemId,
        });
        const previous = state.messages.find((message) => message.id === messageId);
        const message: OrchestrationV2ConversationMessage = {
          id: messageId,
          threadId: state.turn.input.threadId,
          runId: state.turn.input.runId,
          nodeId: nodeId(nativeItemId),
          role: "assistant",
          text,
          attachments: [],
          streaming,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
          createdBy: "agent",
          creationSource: "provider",
        };
        state.messages = [...state.messages.filter((entry) => entry.id !== messageId), message];
        yield* publish({ type: "message.updated", driver: OMP_PROVIDER, message });
        yield* publish({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: itemShell(
            state.turn,
            itemId(nativeItemId),
            nodeId(nativeItemId),
            "assistant_message",
            streaming ? "running" : "completed",
            now,
            {
              messageId,
              text,
              streaming,
            },
          ),
        });
      });

      const reasoningText = Effect.fnUntraced(function* (
        text: string,
        streaming: boolean,
        nativeMessageId: string,
      ) {
        if (state.turn === undefined) return;
        const now = yield* DateTime.now;
        const nativeItemId = `reasoning:${state.turn.providerTurnId}:${nativeMessageId}`;
        yield* publish({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: itemShell(
            state.turn,
            itemId(nativeItemId),
            nodeId(nativeItemId),
            "reasoning",
            streaming ? "running" : "completed",
            now,
            { text, streaming },
          ),
        });
      });

      const toolEvent = Effect.fnUntraced(function* (
        event: OmpRpcRecord,
        type: string,
        toolName: string,
      ) {
        if (state.turn === undefined) return;
        const now = yield* DateTime.now;
        const nativeToolId = ompString(event, "toolCallId");
        if (nativeToolId === undefined)
          return yield* protocol("Oh My Pi tool event did not identify its call.");
        const previous = state.turn.tools.get(nativeToolId);
        const input = event.args ?? event.input ?? previous?.input ?? {};
        state.turn.tools.set(nativeToolId, { name: toolName, input });
        const nativeItemId = `tool:${state.turn.providerTurnId}:${nativeToolId}`;
        const done = type === "tool_execution_end";
        const failed = ompBoolean(event, "isError") === true;
        yield* publish({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: itemShell(
            state.turn,
            itemId(nativeItemId),
            nodeId(nativeItemId),
            "dynamic_tool",
            done ? (failed ? "failed" : "completed") : "running",
            now,
            {
              toolName: toolName.length === 0 ? null : toolName,
              input,
              ...(event.result === undefined &&
              event.output === undefined &&
              event.partialResult === undefined
                ? {}
                : { output: event.result ?? event.output ?? event.partialResult }),
            },
          ),
        });
      });

      const compaction = Effect.fnUntraced(function* (done: boolean) {
        if (state.turn === undefined) return;
        const now = yield* DateTime.now;
        const nativeItemId = `compaction:${state.turn.providerTurnId}`;
        yield* publish({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: itemShell(
            state.turn,
            itemId(nativeItemId),
            nodeId(nativeItemId),
            "compaction",
            done ? "completed" : "running",
            now,
            {
              driver: OMP_PROVIDER,
            },
          ),
        });
      });

      const openDialog = Effect.fnUntraced(function* (event: OmpRpcRecord) {
        const nativeId = ompString(event, "id");
        if (nativeId === undefined || state.turn === undefined || state.thread === undefined)
          return;
        const now = yield* DateTime.now;
        const method = ompString(event, "method");
        if (
          method !== "confirm" &&
          method !== "select" &&
          method !== "input" &&
          method !== "editor"
        )
          return;
        const requestId = yield* ids.allocate
          .runtimeRequest({
            driver: OMP_PROVIDER,
            providerTurnId: state.turn.providerTurnId,
            nativeRequestId: nativeId,
          })
          .pipe(
            Effect.mapError((cause) =>
              protocol("Could not allocate an Oh My Pi dialog request.", cause),
            ),
          );
        const title =
          ompString(event, "title") ?? ompString(event, "message") ?? "Oh My Pi needs input";
        const options = Array.isArray(event.options)
          ? event.options.flatMap((option) => (typeof option === "string" ? [option] : []))
          : [];
        const request: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId: IdAllocator.derive.approvalNode({ requestId }),
          providerTurnId: state.turn.providerTurnId,
          nativeRequestRef: nativeRef(nativeId),
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: input.providerSessionId },
          createdAt: now,
          resolvedAt: null,
        };
        const dialog: Dialog = {
          requestId,
          nativeId,
          method,
          itemId: IdAllocator.derive.approvalTurnItem({ requestId }),
          nodeId: request.nodeId,
          request,
        };
        state.dialogs.set(requestId, dialog);
        state.requests = [...state.requests.filter((entry) => entry.id !== requestId), request];
        yield* publish({
          type: "runtime_request.updated",
          driver: OMP_PROVIDER,
          threadId: state.turn.input.threadId,
          runtimeRequest: request,
        });
        yield* publish({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: itemShell(
            state.turn,
            dialog.itemId,
            dialog.nodeId,
            "user_input_request",
            "waiting",
            now,
            {
              requestId,
              questions: [
                {
                  id: nativeId,
                  header: title.slice(0, 80) || "Input",
                  question: ompString(event, "message") ?? ompString(event, "placeholder") ?? title,
                  options: (method === "confirm" ? ["Yes", "No"] : options).map((label) => ({
                    label,
                    description: label,
                  })),
                  ...(method === "input" || method === "editor" ? { allowCustomAnswer: true } : {}),
                  ...(method === "editor" && typeof event.prefill === "string"
                    ? { initialAnswer: event.prefill }
                    : {}),
                },
              ],
            },
          ),
        });
        yield* publishSession("waiting", null);
      });

      const cancelDialogs = Effect.fnUntraced(function* (reason: string) {
        const now = yield* DateTime.now;
        for (const dialog of state.dialogs.values()) {
          dialog.request = { ...dialog.request, status: "cancelled", resolvedAt: now };
          state.requests = state.requests.map((entry) =>
            entry.id === dialog.requestId ? dialog.request : entry,
          );
          yield* publish({
            type: "runtime_request.updated",
            driver: OMP_PROVIDER,
            runtimeRequest: dialog.request,
          });
        }
        state.dialogs.clear();
        if (reason.length > 0) yield* notice(reason, "info");
      });

      const applyModel = Effect.fnUntraced(function* (selection: ModelSelection) {
        let current = yield* request({ type: "get_state" });
        yield* afterResponse(current, false);
        rememberModel(current.data);
        const selected = selection.model === "default" ? state.baselineModel : selection.model;
        const parsed = selected === undefined ? null : parseOmpModelSlug(selected);
        if (parsed !== null && state.appliedModel !== selected) {
          const response = yield* request({
            type: "set_model",
            provider: parsed.provider,
            modelId: parsed.modelId,
          });
          yield* afterResponse(response, false);
          state.appliedModel = selected;
          if (isOmpRecord(response.data)) {
            state.liveModel = response.data;
            state.advertised.set(
              selected ?? selection.model,
              advertisedOmpThinkingLevels(response.data),
            );
          }
          const resolved = yield* request({ type: "get_state" });
          yield* afterResponse(resolved, false);
          rememberModel(resolved.data);
          current = resolved;
        }
        const requested =
          requestedOmpThinkingLevel(selection) ??
          (selection.model === "default" ? state.baselineThinking : undefined);
        const advertised = state.advertised.get(selected ?? selection.model) ?? [];
        const level = supportedOmpThinkingLevel(requested, advertised);
        if (
          level !== undefined &&
          level !==
            (ompString(current.data, "configuredThinkingLevel") ??
              ompString(current.data, "thinkingLevel"))
        ) {
          const response = yield* request({ type: "set_thinking_level", level });
          yield* afterResponse(response, false);
        }
      });

      const promptPayload = Effect.fnUntraced(function* (
        text: string,
        attachments: readonly ChatAttachment[],
        streamingBehavior?: "steer" | "followUp",
      ) {
        if (text.length > 120_000)
          return yield* protocol("Oh My Pi prompt is longer than 120000 characters.");
        const lines = [text];
        const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
        for (const attachment of attachments) {
          const path = host.resolveAttachmentPath(attachment);
          if (path === null)
            return yield* protocol(
              "Oh My Pi could not read an attachment.",
              undefined,
              "attachment_unreadable",
            );
          if (attachment.type === "image") {
            const bytes = yield* fileSystem
              .readFile(path)
              .pipe(
                Effect.mapError((cause) =>
                  protocol(
                    "Oh My Pi could not read an attachment.",
                    cause,
                    "attachment_unreadable",
                  ),
                ),
              );
            images.push({
              type: "image",
              data: bytesToBase64(bytes),
              mimeType: attachment.mimeType,
            });
          } else {
            lines.push(`[Attachment saved at ${path}]`);
          }
        }
        return {
          type: "prompt",
          message: lines.filter((line) => line.length > 0).join("\n\n"),
          ...(images.length === 0 ? {} : { images }),
          ...(streamingBehavior === undefined ? {} : { streamingBehavior }),
        } satisfies OmpRpcRecord;
      });

      const beginTurn = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      ) {
        state.suppressUntilNextTurn = false;
        const now = yield* DateTime.now;
        const providerTurnId = IdAllocator.derive.providerTurn({
          driver: OMP_PROVIDER,
          nativeTurnId: `run:${turnInput.runId}`,
        });
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: providerTurnId,
          providerThreadId: turnInput.providerThread.id,
          nodeId: turnInput.rootNodeId,
          runAttemptId: turnInput.attemptId,
          nativeTurnRef: null,
          ordinal: Math.max(1, turnInput.providerTurnOrdinal),
          status: "running",
          startedAt: now,
          completedAt: null,
        };
        state.turn = {
          input: turnInput,
          providerTurnId,
          providerTurn,
          ordinal: 0,
          itemMetadata: new Map(),
          tools: new Map(),
          messageOrdinal: 0,
          currentMessageId: undefined,
          failure: undefined,
          outcome: "completed",
          rootResultReceived: false,
          prompts: new Map(),
          usage: undefined,
        };
        state.lastTurn = state.turn;
        state.lateChildIds.clear();
        state.settlement = beginOmpPrompt(state.settlement);
        for (const child of state.children.values()) {
          if (!child.settled) state.settlement = noteOmpChildStart(state.settlement, child.id);
        }
        activeThreadIds.add(turnInput.providerThread.id);
        yield* publish({
          type: "provider_turn.updated",
          driver: OMP_PROVIDER,
          threadId: turnInput.threadId,
          providerTurn,
        });
        yield* publishSession("running", null);
      });

      const sendPrompt = Effect.fnUntraced(function* (
        text: string,
        attachments: readonly ChatAttachment[],
        streamingBehavior?: "steer" | "followUp",
        steer?: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["steerTurn"]>[0],
      ) {
        const payload = yield* promptPayload(text, attachments, streamingBehavior);
        const id = `omp-prompt-${++promptSequence}`;
        state.turn?.prompts.set(id, { root: streamingBehavior === undefined, steer });
        const response = yield* request({ ...payload, id }).pipe(
          Effect.tapError((cause) => failStream(cause)),
        );
        yield* afterResponse(response, false);
        return response;
      });

      const switchSession = Effect.fnUntraced(function* (file: string) {
        const switched = yield* request({ type: "switch_session", sessionPath: file });
        yield* applyMany(switched.precedingEvents, false);
        if (ompBoolean(switched.data, "cancelled") === true)
          return yield* protocol("Oh My Pi cancelled the native session restore.");
        const current = yield* request({ type: "get_state" });
        yield* applyMany(current.precedingEvents, false);
        const loaded = ompString(current.data, "sessionFile");
        if (loaded === undefined || path.resolve(loaded) !== path.resolve(file))
          return yield* protocol("Oh My Pi did not confirm the requested native session.");
        state.sessionFile = loaded;
        rememberModel(current.data);
      });

      const requireThread = Effect.fnUntraced(function* (
        providerThread: OrchestrationV2ProviderThread,
      ) {
        if (state.closed) return yield* protocol("Oh My Pi session is closed.");
        const file = ompSessionFileId(providerThread.nativeThreadRef?.nativeId);
        if (file !== undefined && file !== state.sessionFile) {
          yield* switchSession(file);
        }
        state.thread = providerThread;
        const initialChildren = state.pendingChildFrames.splice(0);
        for (const child of initialChildren) yield* upsertChild(child, false);
        const initialPhases = state.pendingTodoPhases;
        state.pendingTodoPhases = undefined;
        yield* projectTodos(initialPhases, false);
        yield* publishThread();
        return state.thread;
      });

      const settleDependents = Effect.fnUntraced(function* (
        status: "failed" | "interrupted",
        reason: string,
      ) {
        yield* cancelDialogs("");
        const now = yield* DateTime.now;
        for (const child of state.children.values()) {
          if (child.settled) continue;
          child.settled = true;
          state.settledChildIds.add(child.id);
          child.subagent = {
            ...child.subagent,
            status,
            result: reason,
            completedAt: now,
            updatedAt: now,
          };
          yield* publish({
            type: "subagent.updated",
            driver: OMP_PROVIDER,
            subagent: child.subagent,
          });
        }
        state.lateChildIds.clear();
        if (state.workflow !== undefined) {
          const stopped = interruptOmpWorkflow(state.workflow);
          state.workflow =
            status === "interrupted"
              ? stopped
              : {
                  ...stopped,
                  agents: stopped.agents.map((agent) =>
                    agent.nativeStatus === "cancelled"
                      ? { ...agent, nativeStatus: "failed", result: reason }
                      : agent,
                  ),
                };
          yield* publishWorkflow(state.workflow, now);
        }
      });

      yield* Stream.fromQueue(connection.events).pipe(
        Stream.runForEach((event) => locked(applyEvent(event, true))),
        Effect.catchCause((cause) => locked(failStream(cause))),
        Effect.forkIn(scope),
      );

      yield* locked(
        Effect.gen(function* () {
          const negotiated = yield* request({
            type: "negotiate_protocol",
            protocolVersion: OMP_PROTOCOL_VERSION,
          });
          yield* afterResponse(negotiated, false);
          if (initialSessionFile !== undefined) {
            yield* switchSession(initialSessionFile);
          }
          const subscribed = yield* request({
            type: "set_subagent_subscription",
            level: "events",
          }).pipe(Effect.result);
          if (subscribed._tag === "Success") yield* afterResponse(subscribed.success, false);
          else yield* notice("Oh My Pi did not accept child event subscription.", "warning");
          const listed = yield* request({ type: "get_available_models" }).pipe(Effect.result);
          if (listed._tag === "Success") {
            yield* afterResponse(listed.success, false);
            const models = isOmpRecord(listed.success.data)
              ? listed.success.data.models
              : listed.success.data;
            if (Array.isArray(models)) {
              for (const model of models) {
                if (!isOmpRecord(model)) continue;
                const provider = ompString(model, "provider");
                const id = ompString(model, "id") ?? ompString(model, "modelId");
                if (provider === undefined || id === undefined) continue;
                state.advertised.set(`${provider}/${id}`, advertisedOmpThinkingLevels(model));
              }
            }
          }
          yield* applyModel(input.modelSelection);
          const children = yield* request({ type: "get_subagents" }).pipe(Effect.result);
          if (children._tag === "Success") {
            yield* afterResponse(children.success, false);
            const rows = isOmpRecord(children.success.data)
              ? (children.success.data.subagents ?? children.success.data.agents)
              : children.success.data;
            if (Array.isArray(rows)) {
              for (const row of rows) {
                if (isOmpRecord(row)) yield* upsertChild(row, false);
              }
            }
          }
          const current = yield* request({ type: "get_state" });
          yield* afterResponse(current, false);
          rememberModel(current.data);
          yield* projectTodos(
            parseOmpTodoPhases(isOmpRecord(current.data) ? current.data.todoPhases : undefined),
            false,
          );
          yield* publishSession("ready", null);
        }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: OMP_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );

      const interruptUnlocked = Effect.fn("OmpAdapterV2.interruptUnlocked")(
        function* (interruptInput: ProviderAdapter.ProviderAdapterV2InterruptInput) {
          if (state.turn === undefined || state.settlement.phase === "settled") return;
          if (state.turn.providerTurnId !== interruptInput.providerTurnId) {
            return yield* new ProviderAdapter.ProviderAdapterInterruptError({
              driver: OMP_PROVIDER,
              providerThreadId: interruptInput.providerThread.id,
              providerTurnId: interruptInput.providerTurnId,
            });
          }
          const aborted = yield* request({ type: "abort" });
          state.suppressUntilNextTurn = true;
          yield* afterResponse(aborted, false);
          yield* settleDependents("interrupted", CHILD_INTERRUPTED);
          yield* applyDecision(interruptOmpSettlement(state.settlement));
        },
        (effect, interruptInput) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isInterruptError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: OMP_PROVIDER,
                    providerThreadId: interruptInput.providerThread.id,
                    providerTurnId: interruptInput.providerTurnId,
                    cause,
                  }),
            ),
          ),
      );

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: OMP_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: state.providerSession,
        canResumeAfterRestart: state.sessionFile !== undefined,
        backgroundTasksEndWithProcess: true,
        events: Stream.fromQueue(outgoing),
        hasPendingBackgroundWork: Effect.sync(
          () =>
            state.lateChildIds.size > 0 ||
            [...state.children.values()].some((child) => !child.settled) ||
            state.dialogs.size > 0 ||
            state.settlement.phase === "awaiting_children" ||
            state.settlement.phase === "awaiting_resumed_parent",
        ),
        ensureThread: (threadInput) =>
          locked(
            Effect.gen(function* () {
              const existing = threadInput.existingProviderThread;
              const providerThreadId =
                existing?.id ??
                IdAllocator.derive.providerThread({
                  driver: OMP_PROVIDER,
                  providerInstanceId: options.instanceId,
                  nativeThreadId: state.sessionFile ?? `omp:${input.providerSessionId}`,
                });
              const now = yield* DateTime.now;
              const thread: OrchestrationV2ProviderThread = existing ?? {
                id: providerThreadId,
                driver: OMP_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: nativeRef(
                  state.sessionFile ?? null,
                  state.sessionFile === undefined ? "weak" : "strong",
                ),
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              };
              yield* requireThread({
                ...thread,
                appThreadId: threadInput.threadId,
                providerSessionId: input.providerSessionId,
              });
              const title = threadInput.title?.trim();
              if (title !== undefined && title.length > 0) {
                const named = yield* request({ type: "set_session_name", name: title });
                yield* afterResponse(named, false);
              }
              return state.thread ?? thread;
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterEnsureThreadError({
                    driver: OMP_PROVIDER,
                    threadId: threadInput.threadId,
                    cause,
                  }),
              ),
            ),
          ),
        resumeThread: (resumeInput) =>
          locked(
            requireThread(resumeInput.providerThread).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterResumeThreadError({
                    driver: OMP_PROVIDER,
                    providerSessionId: input.providerSessionId,
                    providerThreadId: resumeInput.providerThread.id,
                    cause,
                  }),
              ),
            ),
          ),
        injectHistory: () => Effect.succeed(false),
        startTurn: (turnInput) =>
          locked(
            Effect.gen(function* () {
              if (state.closed) return yield* protocol("Oh My Pi session is closed.");
              if (state.thread === undefined) yield* requireThread(turnInput.providerThread);
              const intent = parseOmpPromptIntent(turnInput.message.text);
              const busy =
                state.turn !== undefined &&
                state.settlement.phase !== "settled" &&
                state.settlement.phase !== "idle";
              if (busy && intent.kind === "prompt") {
                return yield* protocol(
                  "Oh My Pi already has an active turn.",
                  undefined,
                  "previous_turn_active",
                );
              }
              if (busy) {
                yield* sendPrompt(
                  intent.message,
                  turnInput.message.attachments,
                  intent.kind === "followUp" ? "followUp" : "steer",
                );
                return;
              }
              if (intent.kind !== "prompt")
                return yield* protocol("Oh My Pi steer and follow-up require an active turn.");
              const text = turnInput.message.text;
              // Refuse an unreadable or oversized prompt before the turn is running.
              yield* promptPayload(text, turnInput.message.attachments);
              yield* applyModel(turnInput.modelSelection);
              yield* beginTurn(turnInput);
              yield* sendPrompt(text, turnInput.message.attachments);
            }).pipe(
              Effect.mapError((cause) => {
                const protocolError = isProtocolError(cause) ? cause : undefined;
                return protocolError?.reason === "previous_turn_active"
                  ? protocolError
                  : new ProviderAdapter.ProviderAdapterTurnStartError({
                      driver: OMP_PROVIDER,
                      threadId: turnInput.threadId,
                      providerThreadId: turnInput.providerThread.id,
                      runId: turnInput.runId,
                      cause,
                      ...(protocolError === undefined ? { refusedBeforePrompt: true } : {}),
                    });
              }),
            ),
          ),
        steerTurn: (steerInput) =>
          locked(
            Effect.gen(function* () {
              if (
                state.turn === undefined ||
                state.turn.providerTurnId !== steerInput.providerTurnId
              ) {
                return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver: OMP_PROVIDER,
                  providerThreadId: steerInput.providerThread.id,
                  providerTurnId: steerInput.providerTurnId,
                });
              }
              const intent = parseOmpPromptIntent(steerInput.message.text);
              yield* publish({
                type: "steer.updated",
                driver: OMP_PROVIDER,
                threadId: steerInput.threadId,
                runId: steerInput.runId,
                messageId: steerInput.message.messageId,
                status: "pending",
              });
              yield* sendPrompt(
                intent.kind === "prompt" ? steerInput.message.text : intent.message,
                steerInput.message.attachments,
                intent.kind === "followUp" ? "followUp" : "steer",
                steerInput,
              );
            }).pipe(
              Effect.mapError((cause) =>
                isSteerDeclined(cause)
                  ? cause
                  : new ProviderAdapter.ProviderAdapterSteerRunError({
                      driver: OMP_PROVIDER,
                      providerThreadId: steerInput.providerThread.id,
                      providerTurnId: steerInput.providerTurnId,
                      cause,
                    }),
              ),
            ),
          ),
        interruptTurn: (interruptInput) => locked(interruptUnlocked(interruptInput)),
        stopTask: (stopInput) =>
          locked(
            Effect.gen(function* () {
              const owner = state.workflowOwner;
              if (
                state.workflow?.runId !== stopInput.taskId ||
                owner === undefined ||
                state.turn === undefined ||
                owner.providerTurnId !== state.turn.providerTurnId ||
                state.settlement.phase === "settled"
              ) {
                return yield* protocol(
                  "Oh My Pi can only stop a workflow owned by its active turn; independent background and per-child Stop are unsupported.",
                );
              }
              yield* interruptUnlocked({
                providerThread: stopInput.providerThread,
                providerTurnId: owner.providerTurnId,
              });
            }),
          ),
        respondToRuntimeRequest: (responseInput) =>
          locked(
            Effect.gen(function* () {
              const dialog = state.dialogs.get(responseInput.requestId);
              if (dialog === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: OMP_PROVIDER,
                  requestId: responseInput.requestId,
                });
              }
              const value = uiValue(
                dialog.method,
                responseInput.decision,
                responseInput.answers,
                responseInput.feedback,
              );
              const body: OmpRpcRecord = {
                type: "extension_ui_response",
                id: dialog.nativeId,
                ...(value === undefined
                  ? { cancelled: true }
                  : dialog.method === "confirm"
                    ? {
                        confirmed:
                          typeof value === "boolean"
                            ? value
                            : typeof value === "string" && value.toLowerCase() === "yes",
                      }
                    : { value }),
              };
              yield* connection.notify(body);
              const now = yield* DateTime.now;
              dialog.request = {
                ...dialog.request,
                status: "resolved",
                resolvedAt: now,
                ...(responseInput.decision === undefined
                  ? {}
                  : { decision: responseInput.decision }),
                ...(responseInput.answers === undefined ? {} : { answers: responseInput.answers }),
              };
              state.dialogs.delete(dialog.requestId);
              state.requests = state.requests.map((entry) =>
                entry.id === dialog.requestId ? dialog.request : entry,
              );
              yield* publish({
                type: "runtime_request.updated",
                driver: OMP_PROVIDER,
                runtimeRequest: dialog.request,
              });
              if (state.dialogs.size === 0 && state.turn !== undefined)
                yield* publishSession("running", null);
            }).pipe(
              Effect.mapError((cause) =>
                isRuntimeResponseError(cause)
                  ? cause
                  : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                      driver: OMP_PROVIDER,
                      requestId: responseInput.requestId,
                      cause,
                    }),
              ),
            ),
          ),
        readThreadSnapshot: (snapshotInput) =>
          locked(
            Effect.gen(function* () {
              const thread = yield* requireThread(snapshotInput.providerThread);
              const response = yield* request({ type: "get_state" });
              yield* afterResponse(response, true);
              rememberModel(response.data);
              yield* reportUsage();
              yield* projectTodos(
                parseOmpTodoPhases(
                  isOmpRecord(response.data) ? response.data.todoPhases : undefined,
                ),
                false,
              );
              return {
                providerThread: state.thread ?? thread,
                messages: state.messages,
                runtimeRequests: state.requests,
              };
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                    driver: OMP_PROVIDER,
                    providerThreadId: snapshotInput.providerThread.id,
                    cause,
                  }),
              ),
            ),
          ),
        rollbackThread: (rollbackInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: OMP_PROVIDER,
              providerThreadId: rollbackInput.providerThread.id,
            }),
          ),
        forkThread: (forkInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterForkThreadError({
              driver: OMP_PROVIDER,
              providerThreadId: forkInput.sourceProviderThread.id,
            }),
          ),
        applyModelSelection: (selectionInput) =>
          locked(applyModel(selectionInput.modelSelection).pipe(Effect.asVoid)),
        applyThreadTitle: (titleInput) =>
          locked(
            request({ type: "set_session_name", name: titleInput.title }).pipe(
              Effect.flatMap((response) => afterResponse(response, false)),
            ),
          ),
      };
      return runtime;
    }),
  });
});

function itemId(nativeItemId: string): TurnItemId {
  return IdAllocator.derive.turnItemFromProviderItem({ driver: OMP_PROVIDER, nativeItemId });
}

function nodeId(nativeItemId: string): NodeId {
  return IdAllocator.derive.nodeFromProviderItem({ driver: OMP_PROVIDER, nativeItemId });
}

function itemShell(
  turn: ActiveTurn,
  id: TurnItemId,
  itemNodeId: NodeId,
  type: OrchestrationV2TurnItem["type"],
  status: OrchestrationV2TurnItem["status"],
  now: DateTime.Utc,
  extra: Record<string, unknown>,
): OrchestrationV2TurnItem {
  let metadata = turn.itemMetadata.get(id);
  if (metadata === undefined) {
    metadata = { ordinal: turn.ordinal++, startedAt: now };
    turn.itemMetadata.set(id, metadata);
  }
  return {
    id,
    threadId: turn.input.threadId,
    runId: turn.input.runId,
    nodeId: itemNodeId,
    providerThreadId: turn.input.providerThread.id,
    providerTurnId: turn.providerTurnId,
    nativeItemRef: nativeRef(id),
    parentItemId: null,
    ordinal: metadata.ordinal,
    status,
    title: null,
    startedAt: metadata.startedAt,
    completedAt:
      status === "completed" ||
      status === "failed" ||
      status === "cancelled" ||
      status === "interrupted"
        ? now
        : null,
    updatedAt: now,
    type,
    ...extra,
  } as OrchestrationV2TurnItem;
}

function uiValue(
  method: string,
  decision: ProviderApprovalDecision | undefined,
  answers: ProviderAdapter.ProviderAdapterV2RuntimeRequestResponseInput["answers"],
  feedback: string | undefined,
): unknown {
  if (decision === "cancel") return undefined;
  if (method === "confirm") {
    if (decision === "decline") return false;
    if (decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways")
      return true;
  }
  const answer = answers === undefined ? feedback : Object.values(answers)[0];
  return answer === undefined ? undefined : answer;
}

const decodeOmpSettings = Schema.decodeSync(OmpSettings);

export type OmpAdapterV2DriverEnv =
  | FileSystem.FileSystem
  | Path.Path
  | ProviderHost.ProviderHost
  | IdAllocator.IdAllocatorV2
  | ChildProcessSpawner.ChildProcessSpawner;

export const OmpAdapterV2Driver: ProviderAdapterDriver<OmpSettings, OmpAdapterV2DriverEnv> = {
  driverKind: OMP_PROVIDER,
  configSchema: OmpSettings,
  defaultConfig: () => decodeOmpSettings({}),
  create: (input) =>
    makeOmpAdapterV2({
      instanceId: input.instanceId,
      settings: { ...input.config, enabled: input.enabled },
      instanceEnvironment: input.environment,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterDriverCreateError({
            driver: OMP_PROVIDER,
            instanceId: input.instanceId,
            detail: "Could not create the Oh My Pi adapter.",
            cause,
          }),
      ),
    ),
};
