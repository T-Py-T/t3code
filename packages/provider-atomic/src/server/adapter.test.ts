/**
 * Failure and protocol-gap coverage for the Atomic migration.
 * The connection here substitutes transport only; it is not a recorded model turn.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { ATOMIC_AGENT_DIR_ENV, ATOMIC_PROVIDER } from "../identity.ts";
import { AtomicSettings } from "../settings.ts";
import { makeAtomicAdapterV2 } from "./adapter.ts";
import { ATOMIC_PROTOCOL_EVIDENCE } from "./protocol.ts";
import { AtomicRpcError, type AtomicRpcConnection, type AtomicSessionLaunch } from "./rpc.ts";

const isProviderAdapterEnsureThreadError = Schema.is(
  ProviderAdapter.ProviderAdapterEnsureThreadError,
);
const isProviderAdapterForkThreadError = Schema.is(ProviderAdapter.ProviderAdapterForkThreadError);
const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isProviderAdapterReadThreadSnapshotError = Schema.is(
  ProviderAdapter.ProviderAdapterReadThreadSnapshotError,
);
const isProviderAdapterResumeThreadError = Schema.is(
  ProviderAdapter.ProviderAdapterResumeThreadError,
);
const isProviderAdapterRollbackThreadError = Schema.is(
  ProviderAdapter.ProviderAdapterRollbackThreadError,
);
const isProviderAdapterSteerDeclinedError = Schema.is(
  ProviderAdapter.ProviderAdapterSteerDeclinedError,
);
const isProviderAdapterTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);
const isProviderResumeUnsupportedError = Schema.is(ProviderAdapter.ProviderResumeUnsupportedError);

const INSTANCE_ID = ProviderInstanceId.make("atomic");
const THREAD_ID = ThreadId.make("thread-atomic-test");
const SESSION_ID = ProviderSessionId.make("provider-session-atomic-test");
const HOME = "/home/atomic-test";

const layer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const enabledSettings = Schema.decodeSync(AtomicSettings)({
  enabled: true,
  agentDir: "~/.atomic/agent",
});
const disabledSettings = Schema.decodeSync(AtomicSettings)({ enabled: false });
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
});
const modelSelection: ModelSelection = { instanceId: INSTANCE_ID, model: "default" };

interface FakeAtomic {
  readonly launches: Array<AtomicSessionLaunch>;
  readonly requests: Array<Record<string, unknown>>;
  readonly notifies: Array<Record<string, unknown>>;
  readonly events: Queue.Queue<Record<string, unknown>>;
  failPrompt: boolean;
  promptLatches:
    | { readonly entered: Deferred.Deferred<void>; readonly completed: Deferred.Deferred<void> }
    | undefined;
  state: Record<string, unknown>;
}

const makeFake = Effect.fnUntraced(function* () {
  const events = yield* Queue.unbounded<Record<string, unknown>>();
  const fake: FakeAtomic = {
    launches: [],
    requests: [],
    notifies: [],
    events,
    failPrompt: false,
    promptLatches: undefined,
    state: { isStreaming: true },
  };
  return fake;
});

const connect = (fake: FakeAtomic) => (launch: AtomicSessionLaunch) =>
  Effect.sync((): AtomicRpcConnection => {
    fake.launches.push(launch);
    return {
      pid: 999_999_999,
      request: (record) =>
        Effect.gen(function* () {
          fake.requests.push(record);
          if (record["type"] === "prompt" && fake.failPrompt) {
            return yield* new AtomicRpcError({ operation: "prompt", detail: "rejected" });
          }
          if (record["type"] === "prompt" && fake.promptLatches !== undefined) {
            yield* Deferred.succeed(fake.promptLatches.entered, undefined);
            yield* Deferred.await(fake.promptLatches.completed);
          }
          if (record["type"] === "get_state") {
            return { data: fake.state, precedingEventSequence: 0 };
          }
          return { data: {}, precedingEventSequence: 0 };
        }),
      notify: (record) =>
        Effect.sync(() => {
          fake.notifies.push(record);
        }),
      events: Stream.fromQueue(fake.events),
      terminate: Effect.void,
    };
  });

const open = Effect.fnUntraced(function* (fake: FakeAtomic, settings = enabledSettings) {
  const adapter = yield* makeAtomicAdapterV2({
    instanceId: INSTANCE_ID,
    settings,
    environment: {},
    connect: connect(fake),
  });
  const runtime = yield* adapter.openSession({
    threadId: THREAD_ID,
    providerSessionId: SESSION_ID,
    modelSelection,
    runtimePolicy,
  });
  const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(emitted, event)),
    Effect.forkScoped,
  );
  const takeUntil = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (true) {
        const event = yield* Queue.take(emitted);
        seen.push(event);
        if (predicate(event)) return seen;
      }
    });
  return { adapter, runtime, takeUntil };
});

const appThread = Effect.fnUntraced(function* () {
  const now = yield* DateTime.now;
  return {
    createdBy: "user",
    creationSource: "web",
    id: THREAD_ID,
    projectId: ProjectId.make("project:fixture:atomic"),
    title: "Atomic test thread",
    providerInstanceId: INSTANCE_ID,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  } satisfies OrchestrationV2AppThread;
});

const startTurn = Effect.fnUntraced(function* (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  providerThread: OrchestrationV2ProviderThread,
  text = "Inspect the workflow",
) {
  yield* runtime.startTurn({
    appThread: yield* appThread(),
    threadId: THREAD_ID,
    runId: RunId.make("run:atomic:1"),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: RunAttemptId.make("run-attempt:run:atomic:1:1"),
    rootNodeId: NodeId.make("node:run:atomic:1:root"),
    providerThread,
    message: {
      messageId: MessageId.make("message:atomic:1"),
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy,
  });
});

function promptCount(fake: FakeAtomic): number {
  return fake.requests.filter((record) => record["type"] === "prompt").length;
}

function terminal(events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) {
  return events.find((event) => event.type === "turn.terminal");
}

describe("AtomicAdapterV2", () => {
  it.effect(
    "rejects a disabled instance, plan mode, and a non-full-access mode before connecting",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFake();
        const adapter = yield* makeAtomicAdapterV2({
          instanceId: INSTANCE_ID,
          settings: disabledSettings,
          environment: {},
          connect: connect(fake),
        });
        const disabled = yield* adapter
          .openSession({
            threadId: THREAD_ID,
            providerSessionId: SESSION_ID,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.flip);
        assert.strictEqual(isProviderAdapterProtocolError(disabled), true);
        if (isProviderAdapterProtocolError(disabled)) {
          assert.strictEqual(disabled.detail, "Atomic is disabled in T3 Code settings.");
        }

        const enabled = yield* makeAtomicAdapterV2({
          instanceId: INSTANCE_ID,
          settings: enabledSettings,
          environment: {},
          connect: connect(fake),
        });
        const plan = yield* enabled
          .openSession({
            threadId: THREAD_ID,
            providerSessionId: SESSION_ID,
            modelSelection,
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "plan",
              cwd: null,
            }),
          })
          .pipe(Effect.flip);
        if (isProviderAdapterProtocolError(plan)) {
          assert.strictEqual(plan.detail, "Atomic does not expose a plan interaction mode.");
        } else {
          assert.fail("Plan mode should fail closed.");
        }
        const limited = yield* enabled
          .openSession({
            threadId: THREAD_ID,
            providerSessionId: SESSION_ID,
            modelSelection,
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "auto",
              interactionMode: "default",
              cwd: null,
            }),
          })
          .pipe(Effect.flip);
        if (isProviderAdapterProtocolError(limited)) {
          assert.strictEqual(limited.detail, "Atomic only runs in full-access mode.");
        } else {
          assert.fail("A non-full-access mode should fail closed.");
        }
        assert.strictEqual(fake.launches.length, 0);
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, HOME), Effect.provide(layer)),
  );

  it.effect("launches the non-OMP RPC session and keeps one native thread per process", () =>
    Effect.gen(function* () {
      const fake = yield* makeFake();
      const { runtime } = yield* open(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        title: "Review",
        modelSelection,
        runtimePolicy,
      });
      const launch = fake.launches[0];
      assert.ok(launch);
      assert.strictEqual(launch.command, "atomic");
      assert.deepStrictEqual(launch.args.slice(0, 5), [
        "--mode",
        "rpc",
        "--no-approve",
        "--name",
        "Review",
      ]);
      assert.strictEqual(launch.args.includes("--extension"), true);
      assert.strictEqual(launch.args.includes("--no-extensions"), false);
      assert.strictEqual(launch.args.includes("--approval-mode"), false);
      assert.strictEqual(launch.env[ATOMIC_AGENT_DIR_ENV], `${HOME}/.atomic/agent`);
      assert.strictEqual(thread.nativeThreadRef, null);
      const second = yield* runtime
        .ensureThread({
          threadId: ThreadId.make("thread-atomic-second"),
          modelSelection,
          runtimePolicy,
          forceNewNativeThread: true,
        })
        .pipe(Effect.flip);
      assert.ok(isProviderAdapterEnsureThreadError(second));
      if (isProviderAdapterEnsureThreadError(second)) {
        assert.ok(second.cause instanceof Error);
        assert.strictEqual(
          second.cause.message,
          "Atomic keeps one native session per process. A new native thread needs a new session.",
        );
      }
      assert.strictEqual(runtime.driver, ATOMIC_PROVIDER);
      assert.strictEqual(runtime.canResumeAfterRestart, false);
      assert.strictEqual("compactThread" in runtime, false);
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, HOME), Effect.provide(layer)),
  );

  it.effect("preserves native dialogs, editor prefill, empty answers and cancellation", () =>
    Effect.gen(function* () {
      // Atomic 0.10.14 emitted these dialogs before acknowledging a local extension command.
      const dialogs = [
        {
          type: "extension_ui_request",
          id: "1cb15839-aa3e-4460-b51e-a0ef1acc59d0",
          method: "confirm",
          title: "Confirm probe",
          message: "A disposable protocol check.",
        },
        {
          type: "extension_ui_request",
          id: "23dcbbc6-85f4-49b0-9ab8-64152db28261",
          method: "select",
          title: "Select probe",
          options: ["First", "Second"],
        },
        {
          type: "extension_ui_request",
          id: "31464d91-3f9d-4f40-a23b-5e6a436f2212",
          method: "input",
          title: "Empty input probe",
          placeholder: "A disposable placeholder",
        },
        {
          type: "extension_ui_request",
          id: "fee74f0b-7e44-429f-ae4f-2f872132ad18",
          method: "editor",
          title: "Editor probe",
          prefill: "Initial note",
        },
        {
          type: "extension_ui_request",
          id: "d379b9a3-a866-4d28-b081-9831e5c187cf",
          method: "confirm",
          title: "Cancel confirmation probe",
          message: "A disposable protocol check.",
        },
        {
          type: "extension_ui_request",
          id: "2ec65dfa-9282-4729-858f-f7c686fd6bc2",
          method: "input",
          title: "Cancel input probe",
          placeholder: "A disposable placeholder",
        },
      ];
      const entered = yield* Deferred.make<void>();
      const completed = yield* Deferred.make<void>();
      const fake = yield* makeFake();
      fake.state = { isStreaming: false };
      fake.promptLatches = { entered, completed };
      const { runtime, takeUntil } = yield* open(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection,
        runtimePolicy,
      });
      const starting = yield* startTurn(runtime, thread, "/t3-control-probe").pipe(
        Effect.forkScoped,
      );
      yield* Deferred.await(entered);
      const answers = ["Yes", "Second", "", "Edited note"];
      const expectedBodies = [
        { confirmed: true },
        { value: "Second" },
        { value: "" },
        { value: "Edited note" },
        { cancelled: true },
        { cancelled: true },
      ];
      const expectedQuestions = [
        "A disposable protocol check.",
        "Select probe",
        "A disposable placeholder",
        "Editor probe",
        "A disposable protocol check.",
        "A disposable placeholder",
      ];
      for (const [index, dialog] of dialogs.entries()) {
        yield* Queue.offer(fake.events, dialog);
        const seen = yield* takeUntil(
          (event) =>
            event.type === "turn.terminal" ||
            (event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"),
        );
        const item = seen.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"
            ? [event.turnItem]
            : [],
        )[0];
        assert.ok(item);
        if (item === undefined) return;
        const question = item.questions[0];
        assert.ok(question);
        if (question === undefined) return;
        assert.strictEqual(question.header, dialog.title);
        assert.strictEqual(question.question, expectedQuestions[index]);
        if (dialog.method === "editor") {
          assert.strictEqual(question.initialAnswer, "Initial note");
          assert.strictEqual(question.allowCustomAnswer, true);
        }
        if (dialog.method === "input") assert.strictEqual(question.allowCustomAnswer, true);
        const answer = answers[index];
        yield* runtime.respondToRuntimeRequest({
          requestId: item.requestId,
          ...(answer === undefined
            ? { decision: "cancel" as const }
            : { answers: { [question.id]: answer } }),
        });
        const updates = yield* takeUntil(
          (event) =>
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.id === item.requestId &&
            event.runtimeRequest.status === "resolved",
        );
        assert.ok(
          updates.some(
            (event) =>
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.status === "resolved",
          ),
        );
        assert.deepStrictEqual(fake.notifies.at(-1), {
          type: "extension_ui_response",
          id: dialog.id,
          ...expectedBodies[index],
        });
      }
      yield* Deferred.succeed(completed, undefined);
      yield* Fiber.join(starting);
      const events = yield* takeUntil((event) => event.type === "turn.terminal");
      const done = terminal(events);
      assert.strictEqual(done?.type === "turn.terminal" ? done.status : undefined, "completed");
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, HOME), Effect.provide(layer)),
  );

  it.effect("reports a rejected prompt without claiming it was never delivered", () =>
    Effect.gen(function* () {
      const fake = yield* makeFake();
      fake.failPrompt = true;
      const { runtime, takeUntil } = yield* open(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection,
        runtimePolicy,
      });
      const rejected = yield* startTurn(runtime, thread).pipe(Effect.flip);
      const events = yield* takeUntil((event) => event.type === "turn.terminal");
      const done = terminal(events);
      assert.strictEqual(done?.type, "turn.terminal");
      if (done?.type === "turn.terminal") {
        assert.strictEqual(done.status, "failed");
        assert.strictEqual(done.promptDropped, undefined);
        assert.strictEqual(done.failure?.message, "Atomic rejected the prompt.");
      }
      assert.strictEqual(isProviderAdapterTurnStartError(rejected), true);
      if (isProviderAdapterTurnStartError(rejected)) {
        assert.strictEqual(rejected.refusedBeforePrompt, false);
      }
      assert.strictEqual(promptCount(fake), 1);
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, HOME), Effect.provide(layer)),
  );

  it.effect("treats a missing streaming flag as a protocol gap, not a completed turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFake();
      fake.state = {};
      const { runtime, takeUntil } = yield* open(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection,
        runtimePolicy,
      });
      yield* startTurn(runtime, thread);
      const events = yield* takeUntil((event) => event.type === "turn.terminal");
      const done = terminal(events);
      assert.strictEqual(done?.type, "turn.terminal");
      if (done?.type === "turn.terminal") {
        assert.strictEqual(done.status, "failed");
        assert.strictEqual(
          done.failure?.message,
          "Atomic did not report whether the turn settled. Missing isStreaming is a protocol gap, not a completed turn.",
        );
        assert.strictEqual(done.promptDropped, undefined);
      }
      assert.strictEqual(
        fake.requests.some((record) => record["type"] === "negotiate_protocol"),
        false,
      );
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, HOME), Effect.provide(layer)),
  );

  it.effect("drops computer-use tools and keeps workflow handles off child conversation ids", () =>
    Effect.gen(function* () {
      const fake = yield* makeFake();
      const { runtime, takeUntil } = yield* open(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection,
        runtimePolicy,
      });
      yield* startTurn(runtime, thread);
      yield* Queue.offer(fake.events, {
        type: "tool_execution_end",
        toolName: "computer_click",
        toolCallId: "tool-computer",
      });
      yield* Queue.offer(fake.events, {
        type: "tool_execution_end",
        toolName: "read_file",
        toolCallId: "tool-read",
        args: { path: "README.md" },
      });
      const toolEvents = yield* takeUntil(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
      );
      assert.strictEqual(
        toolEvents.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.toolName === "computer_click",
        ),
        false,
      );
      yield* Queue.offer(fake.events, {
        type: "entry_appended",
        entry: {
          customType: "workflows:lifecycle-notice",
          details: {
            kind: "started",
            scope: "stage",
            runId: "run-1",
            stageId: "stage-1",
            workflowName: "Review",
            role: "reviewer",
            lastToolName: "read_file",
            transcriptPath: "stages/stage-1.jsonl",
            parentIds: ["stage-0"],
            totalTokens: 12,
            agentIndex: 3,
          },
        },
      });
      const workflowEvents = yield* takeUntil((event) => event.type === "subagent.updated");
      const updated = workflowEvents.find((event) => event.type === "subagent.updated");
      assert.strictEqual(updated?.type, "subagent.updated");
      if (updated?.type === "subagent.updated") {
        assert.strictEqual(updated.subagent.childThreadId, null);
        assert.strictEqual(updated.subagent.nativeTaskRef?.nativeId, "run-1");
        assert.strictEqual(updated.subagent.activity?.role, "reviewer");
        assert.strictEqual(updated.subagent.activity?.totalTokens, 12);
        assert.strictEqual(updated.subagent.activity?.agentIndex, 3);
        assert.strictEqual(updated.subagent.activity?.parentTaskId, "run-1");
        const agent = updated.subagent.workflow?.agents[0];
        assert.strictEqual(agent?.nativeTaskId, "stage-1");
        assert.deepStrictEqual(agent?.dependsOnTaskIds, ["stage-0"]);
        assert.strictEqual(agent?.nativeStatus, "running");
        assert.strictEqual(agent?.childThreadId, undefined);
      }
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, HOME), Effect.provide(layer)),
  );

  it.effect("fails closed for resume, snapshot, rollback, and fork", () =>
    Effect.gen(function* () {
      const fake = yield* makeFake();
      const { runtime } = yield* open(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection,
        runtimePolicy,
      });
      assert.ok(runtime.injectHistory);
      assert.strictEqual(
        yield* runtime.injectHistory({
          providerThread: thread,
          messages: [],
          context: "",
        }),
        false,
      );
      assert.ok(runtime.resumeTurn);
      const resumed = yield* runtime
        .resumeTurn({
          appThread: yield* appThread(),
          threadId: THREAD_ID,
          runId: RunId.make("run:atomic:1"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("run-attempt:run:atomic:1:1"),
          rootNodeId: NodeId.make("node:run:atomic:1:root"),
          providerThread: thread,
          messageId: MessageId.make("message:atomic:resume"),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.flip);
      assert.strictEqual(isProviderResumeUnsupportedError(resumed), true);
      const imported = yield* runtime
        .resumeThread({
          providerThread: {
            ...thread,
            nativeThreadRef: {
              driver: ATOMIC_PROVIDER,
              nativeId: "11111111-1111-1111-1111-111111111111",
              strength: "weak",
            },
          },
          importedNativeSession: true,
        })
        .pipe(Effect.flip);
      assert.ok(isProviderAdapterResumeThreadError(imported));
      if (isProviderAdapterResumeThreadError(imported)) {
        assert.ok(imported.cause instanceof Error);
        assert.strictEqual(
          imported.cause.message,
          ATOMIC_PROTOCOL_EVIDENCE.nativeHistoryWithoutSessionFile,
        );
      }
      const snapshot = yield* runtime
        .readThreadSnapshot({ providerThread: thread })
        .pipe(Effect.flip);
      assert.ok(isProviderAdapterReadThreadSnapshotError(snapshot));
      if (isProviderAdapterReadThreadSnapshotError(snapshot)) {
        assert.ok(snapshot.cause instanceof Error);
        assert.strictEqual(
          snapshot.cause.message,
          ATOMIC_PROTOCOL_EVIDENCE.nativeHistoryWithoutSessionFile,
        );
      }
      const rolled = yield* runtime
        .rollbackThread({
          providerThread: thread,
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-atomic"),
            appRunOrdinal: 0,
          },
        })
        .pipe(Effect.flip);
      assert.ok(isProviderAdapterRollbackThreadError(rolled));
      if (isProviderAdapterRollbackThreadError(rolled)) {
        assert.ok(rolled.cause instanceof Error);
        assert.strictEqual(rolled.cause.message, ATOMIC_PROTOCOL_EVIDENCE.rollback);
      }
      const forked = yield* runtime
        .forkThread({
          sourceProviderThread: thread,
          targetThreadId: ThreadId.make("thread-atomic-fork"),
        })
        .pipe(Effect.flip);
      assert.ok(isProviderAdapterForkThreadError(forked));
      if (isProviderAdapterForkThreadError(forked)) {
        assert.ok(forked.cause instanceof Error);
        assert.strictEqual(forked.cause.message, ATOMIC_PROTOCOL_EVIDENCE.fork);
      }
      const stopTask = runtime.stopTask;
      assert.ok(stopTask);
      const stopped = yield* stopTask({ providerThread: thread, taskId: "missing-stage" }).pipe(
        Effect.flip,
      );
      assert.ok(isProviderAdapterProtocolError(stopped));
      if (isProviderAdapterProtocolError(stopped)) {
        assert.strictEqual(stopped.detail, "Atomic has no running workflow stage with that id.");
      }
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, HOME), Effect.provide(layer)),
  );

  it.effect("aborts the active turn and steers on the Atomic prompt wire", () =>
    Effect.gen(function* () {
      const fake = yield* makeFake();
      const { runtime, takeUntil } = yield* open(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection,
        runtimePolicy,
      });
      yield* startTurn(runtime, thread);
      const started = yield* takeUntil((event) => event.type === "provider_turn.updated");
      const running = started.find((event) => event.type === "provider_turn.updated");
      assert.strictEqual(running?.type, "provider_turn.updated");
      if (running?.type !== "provider_turn.updated") return;
      yield* runtime.steerTurn({
        threadId: THREAD_ID,
        runId: RunId.make("run:atomic:1"),
        providerThread: thread,
        providerTurnId: running.providerTurn.id,
        message: {
          messageId: MessageId.make("message:atomic:steer"),
          text: "Look at the next stage",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      const steer = fake.requests.find((record) => record["streamingBehavior"] === "steer");
      assert.strictEqual(steer?.["type"], "prompt");
      assert.strictEqual(steer?.["message"], "Look at the next stage");
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: running.providerTurn.id,
      });
      const events = yield* takeUntil((event) => event.type === "turn.terminal");
      const done = terminal(events);
      assert.strictEqual(done?.type, "turn.terminal");
      if (done?.type === "turn.terminal") assert.strictEqual(done.status, "interrupted");
      assert.strictEqual(
        fake.requests.some((record) => record["type"] === "abort"),
        true,
      );
      const unknown = ProviderTurnId.make("turn-missing");
      const declined = yield* runtime
        .steerTurn({
          threadId: THREAD_ID,
          runId: RunId.make("run:atomic:1"),
          providerThread: thread,
          providerTurnId: unknown,
          message: {
            messageId: MessageId.make("message:atomic:late"),
            text: "too late",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.flip);
      assert.strictEqual(isProviderAdapterSteerDeclinedError(declined), true);
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, HOME), Effect.provide(layer)),
  );
});
