import { assert, describe, it } from "@effect/vitest";

import {
  beginOmpPrompt,
  idleOmpSettlement,
  noteOmpAgentEnd,
  noteOmpAgentStart,
  noteOmpChildSettled,
  noteOmpChildStart,
  noteOmpPromptResultNoAgent,
} from "./settlement.ts";

describe("Oh My Pi turn settlement", () => {
  it("waits for the resumed parent after the last detached child", () => {
    const prompted = noteOmpAgentStart(beginOmpPrompt(idleOmpSettlement()));
    const withChild = noteOmpChildStart(prompted, "child-1");
    const parentEnded = noteOmpAgentEnd(withChild, true);
    assert.equal(parentEnded._tag, "continue");
    assert.equal(parentEnded.state.phase, "awaiting_children");

    const childEnded = noteOmpChildSettled(parentEnded.state, "child-1");
    assert.equal(childEnded._tag, "continue");
    assert.equal(childEnded.state.phase, "awaiting_resumed_parent");

    const resumed = noteOmpAgentEnd(childEnded.state, true);
    assert.equal(resumed._tag, "settle");
    if (resumed._tag === "settle") assert.equal(resumed.status, "completed");
  });

  it("completes a local command that never started an agent", () => {
    const decision = noteOmpPromptResultNoAgent(beginOmpPrompt(idleOmpSettlement()));
    assert.equal(decision._tag, "settle");
    if (decision._tag === "settle") assert.equal(decision.status, "completed");
  });
});
