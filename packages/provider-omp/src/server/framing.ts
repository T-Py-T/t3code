/**
 * Oh My Pi v2 splits large frames into rpc_chunk sequences. A bad chunk must
 * fail the session: dropping the line, as Pi's RPC reader does, would lose
 * text without a terminal error.
 */
export const OMP_MAX_RPC_CHUNK_COUNT = 65_536;
export const OMP_MAX_RPC_REASSEMBLED_FRAME_BYTES = 64 * 1024 * 1024;

export interface OmpChunkAssembly {
  readonly chunkId: string;
  readonly count: number;
  readonly byteLength: number;
  readonly chunks: Uint8Array[];
  nextIndex: number;
  receivedBytes: number;
}

export interface OmpFrameAssembler {
  readonly maxBytes: number;
  readonly pending: OmpChunkAssembly | undefined;
}

export type OmpFrameResult =
  | { readonly _tag: "NeedMore"; readonly assembler: OmpFrameAssembler }
  | { readonly _tag: "Frame"; readonly value: unknown; readonly assembler: OmpFrameAssembler }
  | { readonly _tag: "Fatal"; readonly detail: string };

export function emptyOmpFrameAssembler(): OmpFrameAssembler {
  return { maxBytes: OMP_MAX_RPC_REASSEMBLED_FRAME_BYTES, pending: undefined };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fatal(detail: string): OmpFrameResult {
  return { _tag: "Fatal", detail };
}

export function pushOmpFrame(assembler: OmpFrameAssembler, value: unknown): OmpFrameResult {
  if (!isRecord(value)) {
    return fatal("Oh My Pi RPC frame was not an object.");
  }
  if (value.type === "rpc_chunk") {
    return pushChunk(assembler, value);
  }
  if (assembler.pending !== undefined) {
    return fatal(`RPC frame interrupted chunk sequence '${assembler.pending.chunkId}'.`);
  }
  if (value.type === "ready") {
    const advertised = value.maxReassembledFrameBytes;
    const maxBytes =
      typeof advertised === "number" && Number.isSafeInteger(advertised) && advertised > 0
        ? Math.min(advertised, OMP_MAX_RPC_REASSEMBLED_FRAME_BYTES)
        : assembler.maxBytes;
    return {
      _tag: "Frame",
      value,
      assembler: { maxBytes, pending: undefined },
    };
  }
  return { _tag: "Frame", value, assembler };
}

function pushChunk(assembler: OmpFrameAssembler, value: Record<string, unknown>): OmpFrameResult {
  const chunkId = value.chunkId;
  const index = value.index;
  const count = value.count;
  const byteLength = value.byteLength;
  const data = value.data;
  if (
    typeof chunkId !== "string" ||
    chunkId.length === 0 ||
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    typeof byteLength !== "number" ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0 ||
    typeof data !== "string"
  ) {
    return fatal("Oh My Pi RPC chunk frame is missing a required field.");
  }
  if (count > OMP_MAX_RPC_CHUNK_COUNT) {
    return fatal(
      `RPC chunk sequence '${chunkId}' exceeds the ${OMP_MAX_RPC_CHUNK_COUNT}-chunk limit.`,
    );
  }
  if (byteLength > assembler.maxBytes) {
    return fatal(
      `RPC chunk sequence '${chunkId}' exceeds the ${assembler.maxBytes}-byte reassembly limit.`,
    );
  }
  let pending = assembler.pending;
  if (pending === undefined) {
    if (index !== 0) {
      return fatal(`RPC chunk sequence '${chunkId}' started at index ${index}.`);
    }
    pending = {
      chunkId,
      count,
      byteLength,
      chunks: [],
      nextIndex: 0,
      receivedBytes: 0,
    };
  }
  if (
    chunkId !== pending.chunkId ||
    count !== pending.count ||
    byteLength !== pending.byteLength ||
    index !== pending.nextIndex
  ) {
    return fatal(
      `RPC chunk sequence '${pending.chunkId}' was interrupted or arrived out of order.`,
    );
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("base64") !== data) {
    return fatal(`RPC chunk ${index} for '${chunkId}' is not canonical base64.`);
  }
  pending.chunks.push(bytes);
  pending.nextIndex += 1;
  pending.receivedBytes += bytes.byteLength;
  if (pending.receivedBytes > pending.byteLength || pending.receivedBytes > assembler.maxBytes) {
    return fatal(`RPC chunk sequence '${chunkId}' exceeded its declared byte length.`);
  }
  if (pending.nextIndex < pending.count) {
    return { _tag: "NeedMore", assembler: { maxBytes: assembler.maxBytes, pending } };
  }
  if (pending.receivedBytes !== pending.byteLength) {
    return fatal(
      `RPC chunk sequence '${chunkId}' declared ${pending.byteLength} bytes but produced ${pending.receivedBytes}.`,
    );
  }
  const payloadBytes = Buffer.concat(pending.chunks);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
  } catch {
    return fatal(`RPC chunk sequence '${chunkId}' is not valid UTF-8.`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return fatal(`RPC chunk sequence '${chunkId}' is not valid JSON.`);
  }
  return pushOmpFrame({ maxBytes: assembler.maxBytes, pending: undefined }, payload);
}
