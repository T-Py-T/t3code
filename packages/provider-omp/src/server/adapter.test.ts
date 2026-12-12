import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ChatImageAttachment,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { advertisedOmpThinkingLevels } from "./thinking.ts";
import { discoverOmpCatalog } from "./status.ts";

import { OmpSettings } from "../settings.ts";
import { makeOmpAdapterV2 } from "./adapter.ts";
import { OMP_PROVIDER } from "./identity.ts";
import type { OmpRpcRecord } from "./records.ts";
import { OmpRpcError, type OmpRpcConnection, type OmpRpcResponse } from "./rpc.ts";

const isProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);
const isInterruptError = Schema.is(ProviderAdapter.ProviderAdapterInterruptError);
const isOpenSessionError = Schema.is(ProviderAdapter.ProviderAdapterOpenSessionError);
const isResumeThreadError = Schema.is(ProviderAdapter.ProviderAdapterResumeThreadError);

const INSTANCE_ID = ProviderInstanceId.make("omp");
const THREAD_ID = ThreadId.make("thread-omp");
const SESSION_ID = ProviderSessionId.make("provider-session-omp");
const settings = Schema.decodeSync(OmpSettings)({
  enabled: true,
  trustProjectResources: false,
  approvalMode: "write",
});
const runtimePolicy = {
  runtimeMode: "approval-required" as const,
  interactionMode: "default" as const,
  cwd: "/workspace",
};

const services = Layer.mergeAll(
  IdAllocator.layer,
  Layer.succeed(
    ProviderHost.ProviderHost,
    ProviderHost.ProviderHost.of({
      compatibility: () => Effect.undefined,
      paths: {
        cwd: "/workspace",
        baseDir: "/t3",
        stateDir: "/t3/userdata",
        providerStatusCacheDir: "/t3/caches",
        attachmentsDir: "/t3/userdata/attachments",
      },
      settings: {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
      shouldRunBackgroundWork: () => Effect.succeed(false),
      resolveAttachmentPath: () => null,
      credentials: () => Effect.die("unused"),
    }),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const unreadableImage = Schema.decodeSync(ChatImageAttachment)({
  type: "image",
  id: "shot1",
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: 12,
});

function ok(data: unknown = {}, precedingEvents: readonly OmpRpcRecord[] = []): OmpRpcResponse {
  return { command: "response", success: true, data, precedingEvents };
}

const openScripted = Effect.fnUntraced(function* (script: {
  readonly prompt?: OmpRpcResponse;
  readonly state?: OmpRpcResponse;
  readonly initialNativeThreadId?: string;
  readonly reply?: (record: OmpRpcRecord) => Effect.Effect<OmpRpcResponse, OmpRpcError>;
}) {
  const sent: OmpRpcRecord[] = [];
  let args: readonly string[] = [];
  const inbound = yield* Queue.unbounded<OmpRpcRecord, OmpRpcError>();
  const connection: OmpRpcConnection = {
    request: (record) =>
      Effect.gen(function* () {
        if (record.type === "extension_ui_response") {
          throw new Error("Native dialog responses are notifications, not correlated requests.");
        }
        sent.push(record);
        if (script.reply !== undefined) return yield* script.reply(record);
        if (record.type === "prompt")
          return script.prompt === undefined
            ? ok()
            : {
                ...script.prompt,
                precedingEvents: script.prompt.precedingEvents.map((event) =>
                  event.type === "prompt_result" ? { ...event, id: record.id } : event,
                ),
              };
        if (record.type === "get_state") return script.state ?? ok({ isStreaming: false });
        return ok();
      }),
    notify: (record) =>
      Effect.sync(() => {
        sent.push(record);
      }),
    events: inbound,
    exited: Effect.never,
    terminate: Effect.void,
  };
  const adapter = yield* makeOmpAdapterV2({
    instanceId: INSTANCE_ID,
    settings,
    connect: (options) =>
      Effect.sync(() => {
        args = options.args;
        return connection;
      }),
  }).pipe(Effect.provide(services));
  const runtime = yield* adapter.openSession({
    threadId: THREAD_ID,
    providerSessionId: SESSION_ID,
    modelSelection: { instanceId: INSTANCE_ID, model: "default" },
    runtimePolicy,
    ...(script.initialNativeThreadId === undefined
      ? {}
      : { initialNativeThreadId: script.initialNativeThreadId }),
  });
  const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const streamClosed = yield* Deferred.make<void>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(emitted, event)),
    Effect.catchCause(() => Deferred.succeed(streamClosed, undefined)),
    Effect.forkScoped,
  );
  const thread = yield* runtime.ensureThread({
    threadId: THREAD_ID,
    modelSelection: { instanceId: INSTANCE_ID, model: "default" },
    runtimePolicy,
  });
  const until = (
    done: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean,
  ): Effect.Effect<ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>> =>
    Effect.gen(function* () {
      const seen: ProviderAdapter.ProviderAdapterV2Event[] = [];
      while (true) {
        const event = yield* Queue.take(emitted);
        seen.push(event);
        if (done(event)) return seen;
      }
    });
  return {
    adapter,
    runtime,
    thread,
    sent,
    incoming: inbound,
    args: () => args,
    until,
    streamClosed,
    emitted,
  };
});

const makeAppThread = Effect.fnUntraced(function* (): Effect.fn.Return<OrchestrationV2AppThread> {
  const now = yield* DateTime.now;
  return {
    createdBy: "user",
    creationSource: "web",
    id: THREAD_ID,
    projectId: ProjectId.make("project-omp"),
    title: "Oh My Pi test thread",
    providerInstanceId: INSTANCE_ID,
    modelSelection: { instanceId: INSTANCE_ID, model: "default" },
    runtimeMode: "approval-required",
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
  };
});

const send = Effect.fnUntraced(function* (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  thread: OrchestrationV2ProviderThread,
  text: string,
  attachments: ProviderAdapter.ProviderAdapterV2TurnInput["message"]["attachments"] = [],
) {
  const appThread = yield* makeAppThread();
  const runId = RunId.make(`run:${text.length}`);
  yield* runtime.startTurn({
    appThread,
    threadId: THREAD_ID,
    runId,
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: RunAttemptId.make(`attempt:${runId}`),
    rootNodeId: NodeId.make(`node:${runId}`),
    providerThread: thread,
    message: {
      messageId: MessageId.make(`message:${text.length}`),
      text,
      attachments,
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: { instanceId: INSTANCE_ID, model: "default" },
    runtimePolicy,
  });
  return runId;
});

describe("Oh My Pi adapter", () => {
  it.effect("rejects dedicated plan mode before launch", () =>
    Effect.gen(function* () {
      const adapter = yield* makeOmpAdapterV2({
        instanceId: INSTANCE_ID,
        settings,
        connect: () => Effect.die("plan mode must not open a session"),
      }).pipe(Effect.provide(services));
      const error = yield* adapter
        .openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: { instanceId: INSTANCE_ID, model: "default" },
          runtimePolicy: { ...runtimePolicy, interactionMode: "plan" },
        })
        .pipe(Effect.flip);
      assert.isTrue(isProtocolError(error));
      if (isProtocolError(error)) {
        assert.equal(error.detail, "Oh My Pi does not support dedicated Plan mode.");
      }
    }),
  );

  it.effect("negotiates protocol v2 and keeps an untrusted session off extensions", () =>
    Effect.gen(function* () {
      const session = yield* openScripted({});
      assert.deepEqual(
        session.sent.map((record) => record.type),
        [
          "negotiate_protocol",
          "set_subagent_subscription",
          "get_available_models",
          "get_state",
          "get_subagents",
          "get_state",
        ],
      );
      assert.equal(session.sent[0]?.protocolVersion, 2);
      assert.include(session.args(), "--no-extensions");
      assert.include(session.args(), "--mode");
    }),
  );

  it.effect("completes a native local command without inventing an assistant message", () =>
    Effect.gen(function* () {
      const session = yield* openScripted({
        prompt: ok({}, [
          {
            type: "prompt_result",
            id: "local-control-command",
            agentInvoked: false,
            status: "completed",
            sessionSettled: true,
          },
        ]),
      });
      yield* send(session.runtime, session.thread, "/t3-control-probe");
      const events = yield* session.until((event) => event.type === "turn.terminal");
      const terminal = events.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
      assert.equal(
        events.some((event) => event.type === "message.updated"),
        false,
      );
      assert.equal(session.sent.filter((record) => record.type === "prompt").length, 1);
    }),
  );

  it.effect(
    "keeps native dialogs live and preserves confirmations, empty text, editor prefill and cancellation",
    () =>
      Effect.gen(function* () {
        // OMP 19.4.11 emitted these dialogs from a registered local command without an agent.
        const dialogs = [
          {
            type: "extension_ui_request",
            id: "15f06a03b345962a",
            method: "confirm",
            title: "Confirm probe",
            message: "A disposable protocol check.",
          },
          {
            type: "extension_ui_request",
            id: "15f06a03b345962b",
            method: "select",
            title: "Select probe",
            options: ["First", "Second"],
          },
          {
            type: "extension_ui_request",
            id: "15f06a03b345962c",
            method: "input",
            title: "Empty input probe",
            placeholder: "A disposable placeholder",
          },
          {
            type: "extension_ui_request",
            id: "15f06a03b345962d",
            method: "editor",
            title: "Editor probe",
            prefill: "Initial note",
          },
          {
            type: "extension_ui_request",
            id: "15f06a03b345962e",
            method: "confirm",
            title: "Cancel confirmation probe",
            message: "A disposable protocol check.",
          },
          {
            type: "extension_ui_request",
            id: "15f06a03b345962f",
            method: "input",
            title: "Cancel input probe",
            placeholder: "A disposable placeholder",
          },
        ];
        const widget = {
          type: "extension_ui_request",
          id: "15f06a03af459629",
          method: "setWidget",
          widgetKey: "autoresearch",
        };
        const session = yield* openScripted({
          prompt: ok({}, [widget, ...dialogs.slice(0, 1)]),
          state: ok({ isStreaming: false }),
        });
        yield* send(session.runtime, session.thread, "/t3-control-probe");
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
          if (index > 0) yield* Queue.offer(session.incoming, dialog);
          const seen = yield* session.until(
            (event) =>
              event.type === "turn.terminal" ||
              (event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"),
          );
          const item = seen.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"
              ? [event.turnItem]
              : [],
          )[0];
          assert.ok(
            item,
            "A local command must not complete while a native dialog is awaiting a response.",
          );
          if (item === undefined) return;
          const question = item.questions[0];
          assert.ok(question);
          if (question === undefined) return;
          assert.equal(question.header, dialog.title);
          assert.equal(question.question, expectedQuestions[index]);
          if (dialog.method === "editor") {
            assert.equal(question.initialAnswer, "Initial note");
            assert.equal(question.allowCustomAnswer, true);
          }
          if (dialog.method === "input") assert.equal(question.allowCustomAnswer, true);
          const answer = answers[index];
          yield* session.runtime.respondToRuntimeRequest({
            requestId: item.requestId,
            ...(answer === undefined
              ? { decision: "cancel" as const }
              : { answers: { [question.id]: answer } }),
          });
          const updates = yield* session.until(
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
          assert.deepEqual(session.sent.at(-1), {
            type: "extension_ui_response",
            id: dialog.id,
            ...expectedBodies[index],
          });
        }
        yield* Queue.offer(session.incoming, {
          type: "prompt_result",
          id: session.sent.findLast((record) => record.type === "prompt")?.id,
          agentInvoked: false,
          status: "completed",
          sessionSettled: true,
        });
        const completed = yield* session.until((event) => event.type === "turn.terminal");
        const terminal = completed.find((event) => event.type === "turn.terminal");
        assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
      }),
  );

  it.effect("uses prompt_result instead of an isStreaming guess for a local command", () =>
    Effect.gen(function* () {
      const session = yield* openScripted({ state: ok({}) });
      yield* send(session.runtime, session.thread, "/t3-control-probe");
      const id = session.sent.findLast((record) => record.type === "prompt")?.id;
      yield* Queue.offer(session.incoming, {
        type: "prompt_result",
        id,
        status: "error",
        agentInvoked: false,
        sessionSettled: true,
        error: { message: "Command failed", retryable: false },
      });
      const events = yield* session.until((event) => event.type === "turn.terminal");
      const terminal = events.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.status, "failed");
      assert.equal(terminal?.failure?.message, "Command failed");
    }),
  );

  it.effect("steers and queues a follow-up on the active turn", () =>
    Effect.gen(function* () {
      const session = yield* openScripted({ state: ok({ isStreaming: true }) });
      yield* send(session.runtime, session.thread, "status");
      const needsOwnTurn = session.adapter.needsOwnTurn;
      assert.notEqual(needsOwnTurn, undefined);
      if (needsOwnTurn !== undefined) {
        assert.equal(
          yield* needsOwnTurn({ text: "another question", providerThreadId: session.thread.id }),
          true,
        );
        assert.equal(
          yield* needsOwnTurn({ text: "/steer shorter", providerThreadId: session.thread.id }),
          false,
        );
      }
      yield* send(session.runtime, session.thread, "/steer shorter");
      yield* send(session.runtime, session.thread, "/follow-up later");
      const refused = yield* send(session.runtime, session.thread, "another question").pipe(
        Effect.flip,
      );
      assert.isTrue(isProtocolError(refused));
      const prompts = session.sent.filter((record) => record.type === "prompt");
      assert.equal(prompts.length, 3);
      assert.equal(prompts[1]?.streamingBehavior, "steer");
      assert.equal(prompts[1]?.message, "shorter");
      assert.equal(prompts[2]?.streamingBehavior, "followUp");
      assert.equal(prompts[2]?.message, "later");
    }),
  );

  it.effect("interrupt marks a live child interrupted and leaves its thread empty", () =>
    Effect.gen(function* () {
      const session = yield* openScripted({
        prompt: ok({}, [
          {
            type: "subagent_lifecycle",
            payload: {
              id: "child-1",
              status: "started",
              description: "look up the log",
              index: 0,
            },
          },
        ]),
      });
      const runId = yield* send(session.runtime, session.thread, "status");
      yield* session.runtime.interruptTurn({
        providerThread: session.thread,
        providerTurnId: IdAllocator.derive.providerTurn({
          driver: OMP_PROVIDER,
          nativeTurnId: `run:${runId}`,
        }),
      });
      const events = yield* session.until((event) => event.type === "turn.terminal");
      const child = events.find(
        (event) =>
          event.type === "subagent.updated" &&
          event.subagent.result === "Oh My Pi child was interrupted.",
      );
      const terminal = events.find((event) => event.type === "turn.terminal");
      assert.equal(
        session.sent.some((record) => record.type === "abort"),
        true,
      );
      assert.equal(
        child?.type === "subagent.updated" ? child.subagent.result : undefined,
        "Oh My Pi child was interrupted.",
      );
      assert.equal(
        child?.type === "subagent.updated" ? child.subagent.childThreadId : undefined,
        null,
      );
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "interrupted");
    }),
  );

  it.effect("refuses an oversized prompt and an attachment the host cannot resolve", () =>
    Effect.gen(function* () {
      const session = yield* openScripted({});
      const oversized = yield* send(session.runtime, session.thread, "x".repeat(120_001)).pipe(
        Effect.flip,
      );
      const oversizedCause = isTurnStartError(oversized) ? oversized.cause : undefined;
      assert.isTrue(isProtocolError(oversizedCause));
      if (isProtocolError(oversizedCause)) {
        assert.equal(oversizedCause.detail, "Oh My Pi prompt is longer than 120000 characters.");
      }
      const unreadable = yield* send(session.runtime, session.thread, "see this", [
        unreadableImage,
      ]).pipe(Effect.flip);
      const unreadableCause = isTurnStartError(unreadable) ? unreadable.cause : undefined;
      assert.isTrue(isProtocolError(unreadableCause));
      if (isProtocolError(unreadableCause)) {
        assert.equal(unreadableCause.reason, "attachment_unreadable");
      }
    }),
  );
  // These envelopes follow 19.4.11 rpc-prompt-results.ts and rpc-subagents.ts producers.
  it.effect(
    "defers agent completion to correlated native outcomes and rejects stale prompt results",
    () =>
      Effect.gen(function* () {
        for (const status of ["error", "aborted"] as const) {
          const session = yield* openScripted({});
          yield* send(session.runtime, session.thread, "read the log");
          const id = session.sent.findLast((record) => record.type === "prompt")?.id;
          yield* Queue.offer(session.incoming, {
            type: "agent_end",
            isTerminal: true,
            messages: [
              {
                role: "assistant",
                stopReason: status,
                errorMessage: "Rate limited",
                errorStatus: 429,
              },
            ],
          });
          yield* Queue.offer(session.incoming, {
            type: "prompt_result",
            id: "previous-session-prompt",
            agentInvoked: true,
            status: "completed",
            sessionSettled: true,
          });
          yield* Queue.offer(session.incoming, { type: "command_output", text: "outcome fence" });
          const before = yield* session.until(
            (event) =>
              event.type === "turn.terminal" ||
              (event.type === "message.updated" && event.message.text === "outcome fence"),
          );
          assert.isFalse(before.some((event) => event.type === "turn.terminal"));
          yield* Queue.offer(session.incoming, {
            type: "prompt_result",
            id,
            agentInvoked: true,
            status,
            sessionSettled: true,
            error: { message: "Rate limited", httpStatus: 429, retryable: true },
          });
          const after = yield* session.until((event) => event.type === "turn.terminal");
          const terminal = after.find((event) => event.type === "turn.terminal");
          assert.equal(terminal?.status, status === "error" ? "failed" : "cancelled");
          if (status === "error") assert.equal(terminal?.failure?.class, "usage_limit");
        }
      }),
  );

  it.effect("settles an invoked prompt dropped before any agent cycle", () =>
    Effect.gen(function* () {
      const session = yield* openScripted({
        prompt: ok({}, [
          { type: "prompt_result", status: "aborted", agentInvoked: true, sessionSettled: true },
        ]),
      });
      yield* send(session.runtime, session.thread, "read the log");
      const events = yield* session.until((event) => event.type === "turn.terminal");
      assert.equal(events.find((event) => event.type === "turn.terminal")?.status, "cancelled");
    }),
  );

  it.effect("keeps follow-ups pending until their native result and refuses idle controls", () =>
    Effect.gen(function* () {
      const session = yield* openScripted({});
      const idle = yield* send(session.runtime, session.thread, "/follow-up inspect later").pipe(
        Effect.flip,
      );
      assert.isTrue(isTurnStartError(idle));
      assert.isFalse(session.sent.some((record) => record.type === "prompt"));
      const runId = yield* send(session.runtime, session.thread, "read the log");
      const rootId = session.sent.findLast((record) => record.type === "prompt")?.id;
      yield* session.runtime.steerTurn({
        threadId: THREAD_ID,
        runId,
        providerThread: session.thread,
        providerTurnId: IdAllocator.derive.providerTurn({
          driver: OMP_PROVIDER,
          nativeTurnId: `run:${runId}`,
        }),
        message: {
          messageId: MessageId.make("follow-up"),
          text: "/follow-up inspect later",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      const queued = session.sent.findLast((record) => record.type === "prompt");
      assert.equal(queued?.streamingBehavior, "followUp");
      yield* Queue.offer(session.incoming, { type: "command_output", text: "queued fence" });
      const pending = yield* session.until(
        (event) => event.type === "message.updated" && event.message.text === "queued fence",
      );
      assert.deepEqual(
        pending.filter((event) => event.type === "steer.updated").map((event) => event.status),
        ["pending"],
      );
      yield* Queue.offer(session.incoming, {
        type: "prompt_result",
        id: rootId,
        status: "completed",
        agentInvoked: true,
        sessionSettled: false,
      });
      yield* Queue.offer(session.incoming, {
        type: "prompt_result",
        id: queued?.id,
        status: "aborted",
        agentInvoked: true,
        sessionSettled: true,
      });
      const completed = yield* session.until((event) => event.type === "turn.terminal");
      assert.deepEqual(
        completed.filter((event) => event.type === "steer.updated").map((event) => event.status),
        ["cancelled"],
      );
      assert.equal(completed.find((event) => event.type === "turn.terminal")?.status, "completed");
    }),
  );

  it.effect(
    "keeps assistant, reasoning and tool identities stable without exposing user or tool echoes",
    () =>
      Effect.gen(function* () {
        const session = yield* openScripted({});
        yield* send(session.runtime, session.thread, "read the log");
        const frames: OmpRpcRecord[] = [
          {
            type: "message_start",
            messageId: "msg-1",
            message: { role: "user", content: [{ type: "text", text: "read the log" }] },
          },
          {
            type: "message_start",
            messageId: "msg-2",
            message: {
              role: "assistant",
              content: [{ type: "thinking", thinking: "Find the log first." }],
            },
          },
          {
            type: "message_update",
            messageId: "msg-2",
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "Find the log first." },
                { type: "text", text: "Reading" },
              ],
            },
          },
          {
            type: "message_end",
            messageId: "msg-2",
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "Find the log first." },
                { type: "text", text: "Reading the log." },
              ],
            },
          },
          {
            type: "message_update",
            messageId: "msg-2",
            message: {
              role: "assistant",
              content: [
                { type: "toolCall", id: "call-read", name: "read", arguments: { path: "READ" } },
              ],
            },
          },
          {
            type: "message_update",
            messageId: "msg-2",
            message: {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "call-read",
                  name: "read",
                  arguments: { path: "README.md" },
                },
              ],
            },
          },
          {
            type: "tool_execution_start",
            toolCallId: "call-read",
            toolName: "read",
            args: { path: "README.md" },
          },
          {
            type: "tool_execution_update",
            toolCallId: "call-read",
            toolName: "read",
            partialResult: { content: [{ type: "text", text: "# T3 Code" }] },
          },
          {
            type: "tool_execution_end",
            toolCallId: "call-read",
            toolName: "read",
            result: { content: [{ type: "text", text: "# T3 Code\nA minimal GUI." }] },
            isError: false,
          },
          {
            type: "message_end",
            messageId: "msg-3",
            message: { role: "toolResult", content: [{ type: "text", text: "# T3 Code" }] },
          },
          {
            type: "message_end",
            messageId: "msg-4",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "The log is readable." }],
              usage: { input: 100, cacheRead: 20, cacheWrite: 10, output: 8, totalTokens: 138 },
            },
          },
        ];
        for (const frame of frames) yield* Queue.offer(session.incoming, frame);
        const events = yield* session.until(
          (event) =>
            event.type === "message.updated" && event.message.text === "The log is readable.",
        );
        const messages = events
          .filter((event) => event.type === "message.updated")
          .map((event) => event.message);
        assert.deepEqual(
          [...new Set(messages.map((message) => message.text))],
          ["Reading", "Reading the log.", "The log is readable."],
        );
        assert.equal(new Set(messages.map((message) => message.id)).size, 2);
        const items = events
          .filter((event) => event.type === "turn_item.updated")
          .map((event) => event.turnItem);
        const reasoning = items.filter((item) => item.type === "reasoning");
        assert.deepEqual(
          reasoning.map((item) => item.text),
          ["Find the log first.", "Find the log first.", "Find the log first."],
        );
        assert.equal(reasoning.at(-1)?.streaming, false);
        const tools = items.filter((item) => item.type === "dynamic_tool");
        assert.deepEqual(
          tools.map((tool) => tool.input),
          [
            { path: "READ" },
            { path: "README.md" },
            { path: "README.md" },
            { path: "README.md" },
            { path: "README.md" },
          ],
        );
        assert.deepEqual(tools[3]?.output, { content: [{ type: "text", text: "# T3 Code" }] });
        assert.equal(new Set(tools.map((tool) => tool.id)).size, 1);
        assert.equal(new Set(tools.map((tool) => tool.ordinal)).size, 1);
        assert.equal(new Set(tools.map((tool) => DateTime.toEpochMillis(tool.startedAt!))).size, 1);
        const usage = events.filter((event) => event.type === "provider_turn.updated").at(-1)
          ?.providerTurn.tokenUsage;
        assert.equal(usage?.usedTokens, 138);
        assert.equal(usage?.inputTokens, 130);
        assert.equal(usage?.cachedInputTokens, 20);
        assert.equal(usage?.outputTokens, 8);
      }),
  );

  it.effect(
    "recovers buffered children, retains sparse metadata and never revives a tombstone",
    () =>
      Effect.gen(function* () {
        const started = {
          id: "child-1",
          agent: "explore",
          description: "Read the log",
          status: "started",
          index: 0,
          parentToolCallId: "task-1",
          sessionFile: "/sandbox/sessions/child.jsonl",
        };
        const session = yield* openScripted({
          reply: (record) =>
            Effect.succeed(
              record.type === "get_available_models"
                ? ok({}, [{ type: "subagent_lifecycle", payload: started }])
                : record.type === "get_subagents"
                  ? ok({ subagents: [{ ...started, status: "running" }] })
                  : ok(),
            ),
        });
        const recovered = yield* session.until(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.pendingBackgroundTasks?.length === 1,
        );
        assert.equal(
          recovered.filter((event) => event.type === "subagent.updated").at(-1)?.subagent.activity
            ?.transcriptPath,
          "/sandbox/sessions/child.jsonl",
        );
        const runId = yield* send(session.runtime, session.thread, "wait for the child");
        const rootId = session.sent.findLast((record) => record.type === "prompt")?.id;
        yield* Queue.offer(session.incoming, {
          type: "subagent_progress",
          payload: {
            index: 0,
            agent: "explore",
            parentToolCallId: "task-1",
            progress: {
              id: "child-1",
              status: "running",
              currentTool: "read",
              tokens: 120,
              toolCount: 2,
              durationMs: 350,
              modelOverride: "openai/gpt-5.2",
              lastIntent: "Reading README.md",
            },
          },
        });
        yield* Queue.offer(session.incoming, { type: "agent_end", isTerminal: true, messages: [] });
        yield* Queue.offer(session.incoming, {
          type: "prompt_result",
          id: rootId,
          status: "completed",
          agentInvoked: true,
          sessionSettled: false,
        });
        yield* Queue.offer(session.incoming, {
          type: "subagent_event",
          payload: { id: "child-1", event: { type: "agent_end", isTerminal: true, messages: [] } },
        });
        yield* Queue.offer(session.incoming, {
          type: "subagent_lifecycle",
          payload: { id: "child-1", status: "completed" },
        });
        yield* Queue.offer(session.incoming, {
          type: "subagent_progress",
          payload: { progress: { id: "child-1", status: "running" } },
        });
        yield* Queue.offer(session.incoming, { type: "command_output", text: "child fence" });
        const updates = yield* session.until(
          (event) => event.type === "message.updated" && event.message.text === "child fence",
        );
        assert.isFalse(updates.some((event) => event.type === "turn.terminal"));
        const child = updates.filter((event) => event.type === "subagent.updated").at(-1)?.subagent;
        assert.equal(child?.status, "completed");
        assert.equal(child?.title, "Read the log");
        assert.equal(child?.model, "openai/gpt-5.2");
        assert.equal(child?.activity?.lastToolName, "read");
        assert.equal(child?.activity?.toolCalls, 2);
        assert.equal(child?.activity?.totalTokens, 120);
        assert.equal(child?.activity?.durationMs, 350);
        assert.equal(child?.activity?.parentTaskId, "task-1");
        assert.equal(child?.activity?.transcriptPath, "/sandbox/sessions/child.jsonl");
        // Recovery predates the new run; an update must not steal its original ownership.
        assert.equal(child?.runId, null);
        assert.notEqual(child?.runId, runId);
        yield* Queue.offer(session.incoming, { type: "agent_end", isTerminal: true, messages: [] });
        const final = yield* session.until((event) => event.type === "turn.terminal");
        assert.equal(final.find((event) => event.type === "turn.terminal")?.status, "completed");
        assert.equal(yield* session.runtime.hasPendingBackgroundWork!, false);
      }),
  );

  it.effect("keeps a late child on its original root and clears pending work at its terminal", () =>
    Effect.gen(function* () {
      const session = yield* openScripted({
        prompt: ok({}, [
          { type: "prompt_result", status: "completed", agentInvoked: false, sessionSettled: true },
        ]),
      });
      const firstRun = yield* send(session.runtime, session.thread, "/t3-control-probe");
      yield* session.until((event) => event.type === "turn.terminal");
      yield* Queue.offer(session.incoming, {
        type: "subagent_lifecycle",
        payload: { id: "late-child", status: "started", agent: "explore", index: 0 },
      });
      const started = yield* session.until((event) => event.type === "subagent.updated");
      assert.equal(
        started.find((event) => event.type === "subagent.updated")?.subagent.runId,
        firstRun,
      );
      assert.equal(yield* session.runtime.hasPendingBackgroundWork!, true);
      const continuationRun = yield* send(session.runtime, session.thread, "continue after child");
      assert.notEqual(continuationRun, firstRun);
      yield* Queue.offer(session.incoming, {
        type: "subagent_progress",
        payload: {
          progress: { id: "late-child", status: "running", lastIntent: "Reading README.md" },
        },
      });
      const retained = yield* session.until((event) => event.type === "subagent.updated");
      assert.equal(
        retained.find((event) => event.type === "subagent.updated")?.subagent.runId,
        firstRun,
      );
      assert.isFalse(retained.some((event) => event.type === "turn.terminal"));
      yield* Queue.offer(session.incoming, {
        type: "subagent_lifecycle",
        payload: { id: "late-child", status: "completed" },
      });
      yield* session.until((event) => event.type === "provider_thread.updated");
      yield* Queue.offer(session.incoming, { type: "agent_end", isTerminal: true, messages: [] });
      yield* session.until((event) => event.type === "turn.terminal");
      assert.equal(yield* session.runtime.hasPendingBackgroundWork!, false);
    }),
  );

  it.effect("propagates failed abort without suppressing the still-running native turn", () =>
    Effect.gen(function* () {
      const session = yield* openScripted({
        reply: (record) =>
          record.type === "abort"
            ? Effect.fail(new OmpRpcError({ operation: "abort", detail: "Native abort refused" }))
            : Effect.succeed(ok()),
      });
      const runId = yield* send(session.runtime, session.thread, "read the log");
      const error = yield* session.runtime
        .interruptTurn({
          providerThread: session.thread,
          providerTurnId: IdAllocator.derive.providerTurn({
            driver: OMP_PROVIDER,
            nativeTurnId: `run:${runId}`,
          }),
        })
        .pipe(Effect.flip);
      assert.isTrue(isInterruptError(error));
      yield* Queue.offer(session.incoming, { type: "command_output", text: "still running" });
      const events = yield* session.until(
        (event) => event.type === "message.updated" && event.message.text === "still running",
      );
      assert.isFalse(events.some((event) => event.type === "turn.terminal"));
    }),
  );

  it.effect("stops a workflow without a nested lock or resurrecting its unchanged snapshot", () =>
    Effect.gen(function* () {
      const phases = [
        { name: "Plan", tasks: [{ content: "Read README.md", status: "in_progress" }] },
      ];
      let visiblePhases: unknown[] = [];
      const session = yield* openScripted({
        reply: (record) =>
          Effect.succeed(record.type === "get_state" ? ok({ todoPhases: visiblePhases }) : ok()),
      });
      yield* send(session.runtime, session.thread, "read the log");
      visiblePhases = phases;
      yield* session.runtime.readThreadSnapshot({ providerThread: session.thread });
      const recovered = yield* session.until(
        (event) => event.type === "subagent.updated" && event.subagent.workflow !== undefined,
      );
      const taskId = recovered.find((event) => event.type === "subagent.updated")?.subagent
        .nativeTaskRef?.nativeId;
      assert.ok(taskId);
      assert.ok(session.runtime.stopTask);
      yield* session.runtime.stopTask!({ providerThread: session.thread, taskId: taskId! });
      const stopped = yield* session.until((event) => event.type === "turn.terminal");
      const workflow = stopped
        .filter((event) => event.type === "subagent.updated")
        .at(-1)?.subagent;
      assert.equal(workflow?.workflow?.agents[0]?.nativeStatus, "cancelled");
      assert.equal(workflow?.status, "completed");
      yield* session.runtime.readThreadSnapshot({ providerThread: session.thread });
      const snapshot = yield* session.until((event) => event.type === "subagent.updated");
      assert.equal(
        snapshot.find((event) => event.type === "subagent.updated")?.subagent.nativeTaskRef
          ?.nativeId,
        taskId,
      );
      assert.equal(
        snapshot.find((event) => event.type === "subagent.updated")?.subagent.status,
        "completed",
      );
    }),
  );

  it.effect("refuses a stale workflow Stop instead of interrupting another run", () =>
    Effect.gen(function* () {
      let phases: unknown[] = [];
      const session = yield* openScripted({
        reply: (record) =>
          Effect.succeed(record.type === "get_state" ? ok({ todoPhases: phases }) : ok()),
      });
      yield* send(session.runtime, session.thread, "read the log");
      phases = [{ name: "Plan", tasks: [{ content: "Read README.md", status: "in_progress" }] }];
      yield* session.runtime.readThreadSnapshot({ providerThread: session.thread });
      const original = yield* session.until(
        (event) => event.type === "subagent.updated" && event.subagent.workflow !== undefined,
      );
      const taskId = original.find((event) => event.type === "subagent.updated")?.subagent
        .nativeTaskRef?.nativeId;
      assert.ok(taskId);
      yield* Queue.offer(session.incoming, {
        type: "prompt_result",
        id: session.sent.findLast((record) => record.type === "prompt")?.id,
        status: "completed",
        agentInvoked: true,
        sessionSettled: true,
      });
      yield* session.until((event) => event.type === "turn.terminal");
      yield* send(session.runtime, session.thread, "summarize the completed investigation");
      const outcome = yield* session.runtime.stopTask!({
        providerThread: session.thread,
        taskId: taskId!,
      }).pipe(Effect.result);
      assert.equal(outcome._tag, "Failure");
      if (outcome._tag === "Failure") assert.isTrue(isProtocolError(outcome.failure));
      assert.equal(session.sent.filter((record) => record.type === "abort").length, 0);
      yield* Queue.offer(session.incoming, {
        type: "command_output",
        text: "Later turn remains active",
      });
      const continued = yield* session.until(
        (event) =>
          event.type === "message.updated" && event.message.text === "Later turn remains active",
      );
      assert.isFalse(continued.some((event) => event.type === "turn.terminal"));
    }),
  );

  it.effect("refuses cancelled and mismatched native restores before adopting a conversation", () =>
    Effect.gen(function* () {
      for (const cancelled of [true, false]) {
        const error = yield* openScripted({
          initialNativeThreadId: "/sandbox/sessions/requested.jsonl",
          reply: (record) =>
            Effect.succeed(
              record.type === "switch_session"
                ? ok({ cancelled })
                : ok({ sessionFile: "/sandbox/sessions/other.jsonl" }),
            ),
        }).pipe(Effect.flip);
        assert.isTrue(isOpenSessionError(error));
      }
      const session = yield* openScripted({
        reply: (record) =>
          Effect.succeed(record.type === "switch_session" ? ok({ cancelled: true }) : ok()),
      });
      const error = yield* session.runtime
        .resumeThread({
          providerThread: {
            ...session.thread,
            nativeThreadRef: {
              driver: OMP_PROVIDER,
              nativeId: "/sandbox/sessions/requested.jsonl",
              strength: "strong",
            },
          },
        })
        .pipe(Effect.flip);
      assert.isTrue(isResumeThreadError(error));
    }),
  );

  it.effect(
    "retains successful workflow source writes and excludes failed writes from later generations",
    () =>
      Effect.gen(function* () {
        let phases: unknown[] = [];
        const session = yield* openScripted({
          reply: (record) =>
            Effect.succeed(record.type === "get_state" ? ok({ todoPhases: phases }) : ok()),
        });
        yield* send(session.runtime, session.thread, "write a plan");
        yield* Queue.offer(session.incoming, {
          type: "tool_execution_start",
          toolCallId: "write-1",
          toolName: "write",
          args: { path: ".omp/commands/plan.md", content: "# Plan" },
        });
        yield* Queue.offer(session.incoming, {
          type: "tool_execution_end",
          toolCallId: "write-1",
          toolName: "write",
          isError: false,
          result: { content: [] },
        });
        yield* Queue.offer(session.incoming, { type: "command_output", text: "write fence" });
        yield* session.until(
          (event) => event.type === "message.updated" && event.message.text === "write fence",
        );
        phases = [{ name: "Plan", tasks: [{ content: "Read README.md", status: "in_progress" }] }];
        yield* session.runtime.readThreadSnapshot({ providerThread: session.thread });
        const first = yield* session.until((event) => event.type === "subagent.updated");
        assert.equal(
          first.find((event) => event.type === "subagent.updated")?.subagent.workflow?.runHandles
            ?.scriptPath,
          "/workspace/.omp/commands/plan.md",
        );
        phases = [{ name: "Plan", tasks: [{ content: "Read README.md", status: "completed" }] }];
        yield* session.runtime.readThreadSnapshot({ providerThread: session.thread });
        yield* session.until((event) => event.type === "subagent.updated");
        yield* Queue.offer(session.incoming, {
          type: "tool_execution_start",
          toolCallId: "write-2",
          toolName: "write",
          args: { path: ".omp/commands/failed.md" },
        });
        yield* Queue.offer(session.incoming, {
          type: "tool_execution_end",
          toolCallId: "write-2",
          toolName: "write",
          isError: true,
          result: { content: [] },
        });
        yield* Queue.offer(session.incoming, {
          type: "command_output",
          text: "failed write fence",
        });
        yield* session.until(
          (event) =>
            event.type === "message.updated" && event.message.text === "failed write fence",
        );
        phases = [{ name: "Next", tasks: [{ content: "Write release note", status: "pending" }] }];
        yield* session.runtime.readThreadSnapshot({ providerThread: session.thread });
        const second = yield* session.until((event) => event.type === "subagent.updated");
        assert.isUndefined(
          second.find((event) => event.type === "subagent.updated")?.subagent.workflow?.runHandles
            ?.scriptPath,
        );
      }),
  );

  it.effect("drains failed-query barriers inline without reentering the event handler", () =>
    Effect.gen(function* () {
      let terminalBarrier = false;
      let promptId: unknown;
      const session = yield* openScripted({
        reply: (record) => {
          if (record.type === "prompt") promptId = record.id;
          if (record.type === "get_state" && terminalBarrier) {
            terminalBarrier = false;
            return Effect.succeed(
              ok({}, [
                {
                  type: "subagent_lifecycle",
                  payload: { id: "barrier-child", status: "completed" },
                },
                { type: "agent_end", isTerminal: true, messages: [] },
                {
                  type: "prompt_result",
                  id: promptId,
                  status: "completed",
                  agentInvoked: true,
                  sessionSettled: true,
                },
              ]),
            );
          }
          return record.type === "get_subagents"
            ? Effect.fail(
                new OmpRpcError({
                  operation: "get_subagents",
                  detail: "Query unavailable",
                  precedingEvents: [
                    {
                      type: "subagent_lifecycle",
                      payload: { id: "finished-child", status: "completed" },
                    },
                  ],
                }),
              )
            : Effect.succeed(
                ok(
                  {},
                  record.type === "get_available_models"
                    ? [
                        {
                          type: "subagent_lifecycle",
                          payload: {
                            id: "finished-child",
                            status: "started",
                            agent: "explore",
                            index: 0,
                          },
                        },
                      ]
                    : [],
                ),
              );
        },
      });
      yield* session.until((event) => event.type === "provider_thread.updated");
      assert.equal(yield* session.runtime.hasPendingBackgroundWork!, false);
      yield* send(session.runtime, session.thread, "read the log");
      yield* Queue.offer(session.incoming, {
        type: "tool_execution_end",
        toolCallId: "todo-1",
        toolName: "todo_write",
        isError: false,
        result: { content: [] },
      });
      yield* Queue.offer(session.incoming, {
        type: "subagent_lifecycle",
        payload: { id: "barrier-child", status: "started", agent: "explore", index: 0 },
      });
      yield* Queue.offer(session.incoming, { type: "command_output", text: "barrier fence" });
      const events = yield* session.until(
        (event) => event.type === "message.updated" && event.message.text === "barrier fence",
      );
      assert.isFalse(events.some((event) => event.type === "turn.terminal"));
      terminalBarrier = true;
      yield* Queue.offer(session.incoming, { type: "agent_end", isTerminal: true, messages: [] });
      const terminal = yield* session.until((event) => event.type === "turn.terminal");
      assert.equal(terminal.find((event) => event.type === "turn.terminal")?.status, "completed");
      yield* session.runtime.readThreadSnapshot({ providerThread: session.thread });
      assert.equal(yield* session.runtime.hasPendingBackgroundWork!, false);
    }),
  );

  // The recorded UI-state response advertises effort selectors even with an empty model inventory.
  it.effect(
    "uses current thinking selectors, resolves fresh models and restores the live default",
    () =>
      Effect.gen(function* () {
        const baseline = {
          provider: "openai",
          id: "gpt-5.2",
          reasoning: true,
          contextWindow: 400000,
          thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh"] },
        };
        const custom = {
          provider: "openai",
          id: "gpt-5.2-mini",
          reasoning: true,
          contextWindow: 200000,
          thinking: { mode: "effort", efforts: ["low", "high"] },
        };
        let model = baseline;
        let thinkingLevel = "high";
        const session = yield* openScripted({
          reply: (record) =>
            Effect.sync(() => {
              if (record.type === "set_model") {
                model = record.modelId === custom.id ? custom : baseline;
                thinkingLevel = "low";
                return ok(model);
              }
              if (record.type === "set_thinking_level") {
                thinkingLevel = String(record.level);
                return ok();
              }
              if (record.type === "get_state")
                return ok({
                  model,
                  thinkingLevel,
                  thinkingLevels:
                    model.id === baseline.id
                      ? ["off", "auto", "low", "medium", "high", "xhigh"]
                      : ["off", "low", "high"],
                  contextUsage: { tokens: 420, contextWindow: model.contextWindow },
                });
              return ok({ models: [] });
            }),
        });
        yield* session.runtime.applyModelSelection!({
          providerThread: session.thread,
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "default",
            options: [{ id: "reasoningEffort", value: "xhigh" }],
          },
        });
        assert.equal(
          session.sent.findLast((record) => record.type === "set_thinking_level")?.level,
          "xhigh",
        );
        yield* session.runtime.applyModelSelection!({
          providerThread: session.thread,
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "openai/gpt-5.2-mini",
            options: [{ id: "thinking", value: "high" }],
          },
        });
        assert.deepEqual(
          session.sent
            .filter((record) => record.type === "set_model")
            .map((record) => record.modelId),
          ["gpt-5.2-mini"],
        );
        assert.equal(
          session.sent.findLast((record) => record.type === "set_thinking_level")?.level,
          "high",
        );
        const previous = session.sent.filter(
          (record) => record.type === "set_thinking_level",
        ).length;
        yield* session.runtime.applyModelSelection!({
          providerThread: session.thread,
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "openai/gpt-5.2-mini",
            options: [{ id: "thinking", value: "max" }],
          },
        });
        assert.equal(
          session.sent.filter((record) => record.type === "set_thinking_level").length,
          previous,
        );
        yield* session.runtime.applyModelSelection!({
          providerThread: session.thread,
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "default",
            options: [{ id: "thinking", value: "auto" }],
          },
        });
        assert.deepEqual(
          session.sent
            .filter((record) => record.type === "set_model")
            .map((record) => record.modelId),
          ["gpt-5.2-mini", "gpt-5.2"],
        );
        assert.equal(
          session.sent.findLast((record) => record.type === "set_thinking_level")?.level,
          "auto",
        );
        yield* send(session.runtime, session.thread, "read the log");
        yield* Queue.offer(session.incoming, {
          type: "message_end",
          messageId: "msg-1",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Read." }],
            usage: { input: 100, cacheRead: 20, output: 8, totalTokens: 128 },
          },
        });
        const events = yield* session.until((event) => event.type === "message.updated");
        const usage = events.filter((event) => event.type === "provider_turn.updated").at(-1)
          ?.providerTurn.tokenUsage;
        assert.equal(usage?.usedTokens, 128);
        assert.equal(usage?.maxTokens, 400000);
        assert.equal(usage?.inputTokens, 120);
        yield* session.runtime.readThreadSnapshot({ providerThread: session.thread });
        const refreshed = yield* session.until(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.tokenUsage?.usedTokens === 420,
        );
        assert.equal(
          refreshed.find((event) => event.type === "provider_turn.updated")?.providerTurn.tokenUsage
            ?.usedTokens,
          420,
        );
      }),
  );

  it.effect(
    "discovers the selected object model and native effort selectors without inventing minimal",
    () =>
      Effect.gen(function* () {
        const model = {
          provider: "openai",
          id: "gpt-5.2",
          reasoning: true,
          thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh"] },
        };
        assert.deepEqual(advertisedOmpThinkingLevels(model), [
          "off",
          "auto",
          "low",
          "medium",
          "high",
          "xhigh",
        ]);
        assert.deepEqual(
          advertisedOmpThinkingLevels({
            reasoning: true,
            thinkingLevelMap: { minimal: null, xhigh: "high" },
          }),
          ["off", "low", "medium", "high", "xhigh"],
        );
        for (const listed of [[], [{ ...model, id: "gpt-5.2-mini" }, model]]) {
          const connection: OmpRpcConnection = {
            request: (record) =>
              Effect.succeed(
                ok(
                  record.type === "get_state"
                    ? { model, thinkingLevels: ["off", "auto", "low", "medium", "high", "xhigh"] }
                    : record.type === "get_available_models"
                      ? { models: listed }
                      : {},
                ),
              ),
            notify: () => Effect.void,
            events: yield* Queue.unbounded<OmpRpcRecord, OmpRpcError>(),
            exited: Effect.never,
            terminate: Effect.void,
          };
          const catalog = yield* discoverOmpCatalog(connection, []);
          const selected = catalog.models.find((entry) => entry.isDefault);
          assert.equal(selected?.slug, listed.length === 0 ? "default" : "openai/gpt-5.2");
          const option = selected?.capabilities?.optionDescriptors?.[0];
          assert.deepEqual(
            option?.type === "select" ? option.options.map((choice) => choice.id) : [],
            ["off", "auto", "low", "medium", "high", "xhigh"],
          );
        }
      }),
  );

  it.effect(
    "settles children, dialogs and workflow state on stream failure and rejects reuse",
    () =>
      Effect.gen(function* () {
        const session = yield* openScripted({
          state: ok({
            todoPhases: [
              { name: "Plan", tasks: [{ content: "Read README.md", status: "in_progress" }] },
            ],
          }),
          prompt: ok({}, [
            {
              type: "subagent_lifecycle",
              payload: { id: "child-1", status: "started", agent: "explore", index: 0 },
            },
          ]),
        });
        yield* send(session.runtime, session.thread, "read the log");
        yield* Queue.offer(session.incoming, {
          type: "extension_ui_request",
          id: "confirm-1",
          method: "confirm",
          title: "Continue?",
        });
        yield* session.until((event) => event.type === "runtime_request.updated");
        yield* Queue.fail(
          session.incoming,
          new OmpRpcError({ operation: "read", detail: "Output closed" }),
        );
        yield* Deferred.await(session.streamClosed);
        const events = yield* Queue.takeAll(session.emitted);
        assert.equal(
          events.find((event) => event.type === "turn.terminal")?.threadDisposition,
          "broken",
        );
        assert.equal(events.find((event) => event.type === "turn.terminal")?.status, "failed");
        assert.isTrue(
          events.some(
            (event) => event.type === "subagent.updated" && event.subagent.status === "failed",
          ),
        );
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.status === "cancelled",
          ),
        );
        const workflow = events.find(
          (event) => event.type === "subagent.updated" && event.subagent.workflow !== undefined,
        );
        assert.equal(
          workflow?.type === "subagent.updated"
            ? workflow.subagent.workflow?.agents[0]?.nativeStatus
            : undefined,
          "failed",
        );
        assert.equal(yield* session.runtime.hasPendingBackgroundWork!, false);
        const error = yield* send(session.runtime, session.thread, "another request").pipe(
          Effect.flip,
        );
        assert.isTrue(isTurnStartError(error));
        const failedStart = yield* openScripted({
          reply: (record) =>
            record.type === "prompt"
              ? Effect.fail(new OmpRpcError({ operation: "prompt", detail: "Input closed" }))
              : Effect.succeed(ok()),
        });
        const startError = yield* send(
          failedStart.runtime,
          failedStart.thread,
          "read the log",
        ).pipe(Effect.flip);
        assert.isTrue(isTurnStartError(startError));
        yield* Deferred.await(failedStart.streamClosed);
        assert.equal(yield* failedStart.runtime.hasPendingBackgroundWork!, false);
      }),
  );
});
