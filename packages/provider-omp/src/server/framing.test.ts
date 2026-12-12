import { assert, describe, it } from "@effect/vitest";

import { emptyOmpFrameAssembler, pushOmpFrame } from "./framing.ts";

// The native negotiation reply is split independently of the production decoder.
const RESPONSE = {
  id: "discovery-1",
  type: "response",
  command: "negotiate_protocol",
  success: true,
  data: {
    protocolVersion: 2,
  },
};
const CHUNKS = [
  {
    type: "rpc_chunk",
    chunkId: "negotiation",
    index: 0,
    count: 2,
    byteLength: 113,
    data: "eyJpZCI6ImRpc2NvdmVyeS0xIiwidHlwZSI6InJlc3BvbnNlIiwiY29tbWFuZCI6Im5lZ290aWE=",
  },
  {
    type: "rpc_chunk",
    chunkId: "negotiation",
    index: 1,
    count: 2,
    byteLength: 113,
    data: "dGVfcHJvdG9jb2wiLCJzdWNjZXNzIjp0cnVlLCJkYXRhIjp7InByb3RvY29sVmVyc2lvbiI6Mn19",
  },
];

describe("Oh My Pi chunk reassembly", () => {
  it("rebuilds a native reply and rejects a chunk that starts out of order", () => {
    const first = pushOmpFrame(emptyOmpFrameAssembler(), CHUNKS[0]);
    assert.equal(first._tag, "NeedMore");
    if (first._tag !== "NeedMore") return;
    const complete = pushOmpFrame(first.assembler, CHUNKS[1]);
    assert.equal(complete._tag, "Frame");
    if (complete._tag === "Frame") assert.deepEqual(complete.value, RESPONSE);
    const skipped = pushOmpFrame(emptyOmpFrameAssembler(), CHUNKS[1]);
    assert.equal(skipped._tag, "Fatal");
  });
});
