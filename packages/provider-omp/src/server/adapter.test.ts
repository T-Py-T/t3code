import { assert, describe, it } from "@effect/vitest";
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
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { OmpSettings } from "../settings.ts";
import { makeOmpAdapterV2 } from "./adapter.ts";
import { OMP_PROVIDER } from "./identity.ts";
import type { OmpRpcRecord } from "./records.ts";
import { OmpRpcError, type OmpRpcConnection, type OmpRpcResponse } from "./rpc.ts";

const isProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);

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
  NodeServices.layer,
);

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
}) {
  const sent: OmpRpcRecord[] = [];
  let args: readonly string[] = [];
  const inbound = yield* Queue.unbounded<OmpRpcRecord, OmpRpcError>();
  const connection: OmpRpcConnection = {
    request: (record) =>
      Effect.sync(() => {
        if (record.type === "extension_ui_response") {
          throw new Error("Native dialog responses are notifications, not correlated requests.");
        }
        sent.push(record);
        if (record.type === "prompt") return script.prompt ?? ok();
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
  });
  const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(emitted, event)),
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
  return { adapter, runtime, thread, sent, incoming: inbound, args: () => args, until };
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
          id: "local-control-command",
          agentInvoked: false,
          status: "completed",
          sessionSettled: true,
        });
        const completed = yield* session.until((event) => event.type === "turn.terminal");
        const terminal = completed.find((event) => event.type === "turn.terminal");
        assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
      }),
  );

  it.effect("fails a prompt when RPC state omits isStreaming", () =>
    Effect.gen(function* () {
      const session = yield* openScripted({ state: ok({}) });
      const error = yield* send(session.runtime, session.thread, "hello").pipe(Effect.flip);
      assert.isTrue(isTurnStartError(error));
      const cause = isTurnStartError(error) ? error.cause : undefined;
      assert.isTrue(isProtocolError(cause));
      if (isProtocolError(cause)) {
        assert.equal(
          cause.detail,
          "Oh My Pi RPC state did not report whether the session is streaming.",
        );
      }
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
});
