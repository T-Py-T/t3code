import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";

import {
  atomicSessionArgs,
  classifyStreaming,
  emptyRpcChunkState,
  isComputerUseApprovalTitle,
  isComputerUseToolName,
  makeJsonlFramer,
  promptText,
  pushRpcChunk,
  sessionFileFromState,
  sessionIdentityFromStateRecord,
  thinkingLevelFromSelection,
  workflowNoticeFromRecord,
} from "./protocol.ts";

describe("Atomic protocol", () => {
  it("adds the trust flag and leaves OMP launch flags out", () => {
    assert.deepStrictEqual(atomicSessionArgs({ trustProjectResources: false, launchArgs: "" }), [
      "--no-approve",
    ]);
    assert.deepStrictEqual(
      atomicSessionArgs({ trustProjectResources: true, launchArgs: "--foo bar" }, "Review"),
      ["--approve", "--foo", "bar", "--name", "Review"],
    );
    assert.deepStrictEqual(
      atomicSessionArgs({ trustProjectResources: false, launchArgs: "--approve --extra" }),
      ["--approve", "--extra"],
    );
  });

  it("treats a missing streaming flag as a gap, not a completed turn", () => {
    assert.strictEqual(classifyStreaming(false), "settled");
    assert.strictEqual(classifyStreaming(true), "running");
    assert.strictEqual(classifyStreaming(undefined), "gap");
    assert.strictEqual(classifyStreaming("false"), "gap");
  });

  it("does not treat a session id as a session file", () => {
    assert.deepStrictEqual(sessionFileFromState("11111111-1111-1111-1111-111111111111"), {
      kind: "gap",
      reason: "Atomic reported a session id, not a session file path.",
    });
    assert.deepStrictEqual(sessionFileFromState("/tmp/session.jsonl"), {
      kind: "path",
      path: "/tmp/session.jsonl",
    });
    assert.deepStrictEqual(sessionFileFromState("session-ref"), {
      kind: "gap",
      reason: "Atomic session reference is not a file path.",
    });
  });

  it("reads SDK sessionId without treating sessionLocation as conversation identity", () => {
    // The 0.10.14 RPC get_state producer names these fields separately.
    assert.deepStrictEqual(
      sessionIdentityFromStateRecord({
        sessionId: "01a2648d-a9ac-73c7-a83d-f1d47f2af6f9",
        sessionLocation: "/workspace/session.jsonl",
      }),
      {
        sessionId: "01a2648d-a9ac-73c7-a83d-f1d47f2af6f9",
        sessionLocation: "/workspace/session.jsonl",
      },
    );
    assert.strictEqual(
      sessionIdentityFromStateRecord({ sessionLocation: "/workspace/session.jsonl" }),
      undefined,
    );
  });

  it("frames RPC as line feeds and does not split on a unicode line separator", () => {
    const frame = makeJsonlFramer(1024);
    assert.deepStrictEqual(frame('{"a":1}\r\n{"b":2}\n'), ['{"a":1}', '{"b":2}']);
    assert.deepStrictEqual(frame('{"c":\u2028}\n'), ['{"c":\u2028}']);
  });

  it("reassembles chunked RPC frames and rejects a repeated chunk", () => {
    const first = pushRpcChunk(emptyRpcChunkState(), {
      type: "rpc_chunk",
      chunkId: "c1",
      index: 0,
      count: 2,
      byteLength: 7,
      data: '{"a":',
    });
    assert.strictEqual(first.error, undefined);
    assert.strictEqual(first.json, undefined);
    const second = pushRpcChunk(first.state, {
      type: "rpc_chunk",
      chunkId: "c1",
      index: 1,
      count: 2,
      byteLength: 7,
      data: "1}",
    });
    assert.strictEqual(second.json, '{"a":1}');
    const repeated = pushRpcChunk(first.state, {
      type: "rpc_chunk",
      chunkId: "c1",
      index: 0,
      count: 2,
      byteLength: 7,
      data: '{"a":',
    });
    assert.strictEqual(repeated.error, "Atomic RPC chunk was repeated.");
  });

  it("reads workflow enrichment without inventing a child conversation id", () => {
    const notice = workflowNoticeFromRecord({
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
    assert.ok(notice);
    assert.strictEqual(notice.entryType, "workflow.stage.start");
    assert.strictEqual(notice.nativeStatus, "running");
    assert.strictEqual(notice.fallbackState, "running");
    assert.deepStrictEqual(notice.dependsOnTaskIds, ["stage-0"]);
    assert.strictEqual(notice.role, "reviewer");
    assert.strictEqual(notice.lastToolName, "read_file");
    assert.strictEqual(notice.transcriptPath, "stages/stage-1.jsonl");
    assert.strictEqual(notice.totalTokens, 12);
    assert.strictEqual(notice.agentIndex, 3);
    assert.strictEqual("childThreadId" in notice, false);

    const blocked = workflowNoticeFromRecord({
      type: "entry_appended",
      entry: {
        customType: "workflows:lifecycle-notice",
        details: { kind: "blocked", scope: "run", runId: "run-1", blockedReason: "needs input" },
      },
    });
    assert.ok(blocked);
    assert.strictEqual(blocked.nativeStatus, "failed");
    assert.strictEqual(blocked.blockedReason, "needs input");
    assert.strictEqual(blocked.fallbackState, "failed");
  });

  it("drops computer-use names and approval titles without treating them as workflow tools", () => {
    assert.strictEqual(isComputerUseToolName("computer_click"), true);
    assert.strictEqual(isComputerUseToolName("preview_open"), true);
    assert.strictEqual(isComputerUseToolName("read_file"), false);
    assert.strictEqual(
      isComputerUseApprovalTitle("T3 Computer Use [browser] open :: click -- go"),
      true,
    );
    assert.strictEqual(isComputerUseApprovalTitle("Review this workflow"), false);
  });

  it("uses the image fallback only when the prompt has no text", () => {
    assert.strictEqual(
      promptText({ text: "", hasImages: true, context: undefined, fileNotes: [] }),
      "Please inspect the attached image.",
    );
    assert.strictEqual(
      promptText({ text: "Look here", hasImages: true, context: undefined, fileNotes: [] }),
      "Look here",
    );
  });

  it("prefers the thinking option over the older reasoningEffort alias", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("atomic"),
      model: "default",
      options: [
        { id: "reasoningEffort", value: "low" },
        { id: "thinking", value: "high" },
      ],
    };
    assert.strictEqual(thinkingLevelFromSelection(selection), "high");
    assert.strictEqual(
      thinkingLevelFromSelection({
        instanceId: ProviderInstanceId.make("atomic"),
        model: "default",
        options: [{ id: "reasoningEffort", value: "low" }],
      }),
      "low",
    );
  });
});
