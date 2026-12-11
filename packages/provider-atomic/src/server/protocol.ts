import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import type { ModelSelection } from "@t3tools/contracts";

import { ATOMIC_IMAGE_PROMPT_FALLBACK } from "../identity.ts";

/**
 * Labels for behavior this package does not treat as observed protocol.
 * Replay tests may substitute the transport; they must not fill these in.
 */
export const ATOMIC_PROTOCOL_EVIDENCE = {
  framing: "lf-delimited-specification",
  protocolV2Negotiation: "not-performed",
  settlementWhenIsStreamingMissing: "gap",
  nativeHistoryWithoutSessionFile: "gap",
  sessionIdIsNotAFilePath: "gap",
  fork: "unsupported",
  rollback: "unsupported",
} as const;

const SESSION_FILE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export const ATOMIC_DISCOVERY_ARGS = ["--no-session", "--no-approve"] as const;

export const ATOMIC_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type AtomicThinkingLevel = (typeof ATOMIC_THINKING_LEVELS)[number];

const COMPUTER_USE_TOOL = /^(?:computer|preview)_/u;
const COMPUTER_USE_APPROVAL_TITLE =
  /^T3 Computer Use \[([^\]]+)\]\s+(.+?) :: ([a-z-]+)(?: -- (.+))?$/u;

export function isComputerUseToolName(name: string): boolean {
  return COMPUTER_USE_TOOL.test(name);
}

export function isComputerUseApprovalTitle(title: string): boolean {
  return COMPUTER_USE_APPROVAL_TITLE.test(title);
}

/**
 * Atomic's own launch line. Trust adds `--approve` or `--no-approve` unless
 * the configured arguments already choose one. OMP's `--no-extensions` and
 * `--approval-mode` flags are not part of this provider.
 */
export function atomicSessionArgs(
  settings: { readonly trustProjectResources: boolean; readonly launchArgs: string },
  title?: string,
): ReadonlyArray<string> {
  const configured = tokenizeCliArgs(settings.launchArgs);
  const hasTrustFlag = configured.some((arg) => arg === "--approve" || arg === "--no-approve");
  return [
    ...(hasTrustFlag ? [] : [settings.trustProjectResources ? "--approve" : "--no-approve"]),
    ...configured,
    ...(title === undefined || title.length === 0 ? [] : ["--name", title]),
  ];
}

export function parseAtomicModelSlug(
  slug: string,
): { readonly provider: string; readonly modelId: string } | undefined {
  const separator = slug.indexOf("/");
  if (separator <= 0 || separator === slug.length - 1) return undefined;
  return { provider: slug.slice(0, separator), modelId: slug.slice(separator + 1) };
}

/**
 * Current selections write `thinking`. Older Atomic selections wrote
 * `reasoningEffort`. The canonical option wins; the alias is read only here.
 */
export function thinkingLevelFromSelection(
  selection: ModelSelection | undefined,
): string | undefined {
  return (
    getModelSelectionStringOptionValue(selection, "thinking") ??
    getModelSelectionStringOptionValue(selection, "reasoningEffort")
  );
}

export type AtomicStreamingEvidence = "settled" | "running" | "gap";

export function classifyStreaming(value: unknown): AtomicStreamingEvidence {
  if (value === false) return "settled";
  if (value === true) return "running";
  return "gap";
}

export type AtomicSessionFile =
  | { readonly kind: "path"; readonly path: string }
  | { readonly kind: "gap"; readonly reason: string }
  | { readonly kind: "missing" };

export function sessionFileFromState(value: unknown): AtomicSessionFile {
  if (typeof value !== "string" || value.length === 0) return { kind: "missing" };
  if (SESSION_FILE_UUID.test(value)) {
    return {
      kind: "gap",
      reason: "Atomic reported a session id, not a session file path.",
    };
  }
  if (value.includes("/") || value.includes("\\") || value.endsWith(".jsonl")) {
    return { kind: "path", path: value };
  }
  return {
    kind: "gap",
    reason: "Atomic session reference is not a file path.",
  };
}

export function sessionFileFromStateRecord(data: unknown): AtomicSessionFile {
  if (!isRecord(data)) return { kind: "missing" };
  return sessionFileFromState(data["sessionFile"] ?? data["sessionPath"]);
}

export function sessionIdentityFromStateRecord(
  data: unknown,
): { readonly sessionId: string; readonly sessionLocation?: string } | undefined {
  if (!isRecord(data)) return undefined;
  const sessionId = recordString(data, "sessionId");
  if (sessionId === undefined) return undefined;
  const sessionLocation = recordString(data, "sessionLocation");
  return { sessionId, ...(sessionLocation === undefined ? {} : { sessionLocation }) };
}

export function streamingFromStateRecord(data: unknown): AtomicStreamingEvidence {
  if (!isRecord(data) || !Object.hasOwn(data, "isStreaming")) return "gap";
  return classifyStreaming(data["isStreaming"]);
}

export function workflowActionCommand(
  actionId: string,
  request: Readonly<Record<string, unknown>>,
): string {
  const encoded = Buffer.from(JSON.stringify({ actionId, request }), "utf8").toString("base64url");
  return `/t3-workflow-action ${encoded}`;
}

export function extensionUiResponse(input: {
  readonly method: "confirm" | "select" | "input" | "editor";
  readonly decision?: string;
  readonly value: unknown;
}): { readonly cancelled: true } | { readonly confirmed: boolean } | { readonly value: string } {
  if (input.decision === "cancel") return { cancelled: true };
  if (input.method === "confirm") {
    if (input.decision === "decline") return { confirmed: false };
    if (
      input.decision === "accept" ||
      input.decision === "acceptForSession" ||
      input.decision === "acceptAlways"
    ) {
      return { confirmed: true };
    }
    if (typeof input.value !== "string") return { cancelled: true };
    return { confirmed: input.value.toLowerCase() === "yes" };
  }
  if (typeof input.value !== "string") return { cancelled: true };
  return { value: input.value };
}

export function atomicPromptRecord(input: {
  readonly message: string;
  readonly images?: ReadonlyArray<{
    readonly type: "image";
    readonly data: string;
    readonly mimeType: string;
  }>;
  readonly streamingBehavior?: "steer";
}): Record<string, unknown> {
  return {
    type: "prompt",
    message: input.message,
    ...(input.images !== undefined && input.images.length > 0 ? { images: input.images } : {}),
    ...(input.streamingBehavior === undefined
      ? {}
      : { streamingBehavior: input.streamingBehavior }),
  };
}

export function promptText(input: {
  readonly text: string;
  readonly hasImages: boolean;
  readonly context: ReadonlyArray<{ readonly key: string; readonly text: string }> | undefined;
  readonly fileNotes: ReadonlyArray<string>;
}): string {
  const body =
    input.text.trim().length === 0 && input.hasImages ? ATOMIC_IMAGE_PROMPT_FALLBACK : input.text;
  const context = (input.context ?? [])
    .filter((entry) => entry.text.length > 0)
    .map((entry) => `[${entry.key}]\n${entry.text}`)
    .join("\n\n");
  const notes = input.fileNotes.join("\n");
  return [context, body, notes].filter((part) => part.length > 0).join("\n\n");
}

const ANSI_PATTERN = /\u001b\[[0-9;]*m/gu;

export function stripAnsi(value: string): string {
  return value.replace(ANSI_PATTERN, "");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function recordString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export type WorkflowNativeStatus =
  | "pending"
  | "running"
  | "waiting"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"
  | "abandoned";

export type WorkflowFallbackState = "queued" | "running" | "completed" | "failed";

export interface WorkflowLifecycleNotice {
  readonly entryType: string;
  readonly runId: string;
  readonly stageId: string | undefined;
  readonly workflowName: string | undefined;
  readonly status: string | undefined;
  readonly promptMessage: string | undefined;
  readonly promptId: string | undefined;
  readonly promptKind: string | undefined;
  readonly promptOptions: ReadonlyArray<string> | undefined;
  readonly scriptPath: string | undefined;
  readonly transcriptDir: string | undefined;
  readonly resultText: string | undefined;
  readonly signature: string;
  readonly target: string;
  readonly fallbackState: WorkflowFallbackState;
  readonly nativeStatus: WorkflowNativeStatus;
  readonly blockedReason: string | undefined;
  readonly dependsOnTaskIds: ReadonlyArray<string> | undefined;
  readonly role: string | undefined;
  readonly lastToolName: string | undefined;
  readonly transcriptPath: string | undefined;
  readonly totalTokens: number | undefined;
  readonly inputTokens: number | undefined;
  readonly cachedInputTokens: number | undefined;
  readonly outputTokens: number | undefined;
  readonly toolCalls: number | undefined;
  readonly durationMs: number | undefined;
  readonly agentIndex: number | undefined;
}

const END_KINDS = new Set(["completed", "failed", "blocked", "quit"]);

export function workflowEntryType(kind: string, scope: string): string | undefined {
  if (kind === "started") return `workflow.${scope}.start`;
  if (kind === "awaiting_input") return `workflow.${scope}.waiting`;
  if (kind === "paused") return `workflow.${scope}.paused`;
  if (kind === "resumed") return `workflow.${scope}.resumed`;
  if (END_KINDS.has(kind)) return `workflow.${scope}.end`;
  return undefined;
}

export function workflowNativeStatus(kind: string): WorkflowNativeStatus {
  if (kind === "started" || kind === "resumed") return "running";
  if (kind === "awaiting_input") return "waiting";
  if (kind === "paused") return "paused";
  if (kind === "completed") return "completed";
  if (kind === "failed" || kind === "blocked") return "failed";
  if (kind === "quit") return "cancelled";
  if (kind === "abandoned") return "abandoned";
  if (kind === "pending") return "pending";
  return "running";
}

export function workflowFallbackState(kind: string): WorkflowFallbackState {
  if (kind === "completed") return "completed";
  if (kind === "failed" || kind === "blocked" || kind === "quit" || kind === "abandoned") {
    return "failed";
  }
  if (kind === "pending") return "queued";
  return "running";
}

function stringList(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = value.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  return ids;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function workflowNoticeFromRecord(
  record: Record<string, unknown>,
): WorkflowLifecycleNotice | undefined {
  const entry = isRecord(record["entry"])
    ? record["entry"]
    : isRecord(record["message"])
      ? record["message"]
      : undefined;
  if (entry === undefined) return undefined;
  const customType = recordString(entry, "customType");
  const data = isRecord(entry["data"])
    ? entry["data"]
    : isRecord(entry["details"])
      ? entry["details"]
      : entry;
  let entryType =
    customType ??
    (recordString(entry, "type")?.startsWith("workflow.") === true
      ? recordString(entry, "type")
      : undefined);
  let kind = recordString(data, "kind");
  if (customType === "workflows:lifecycle-notice") {
    const scope = recordString(data, "scope");
    if (kind === undefined || scope === undefined) return undefined;
    entryType = workflowEntryType(kind, scope);
  }
  if (entryType === undefined || !entryType.startsWith("workflow.")) return undefined;
  const runId = recordString(data, "runId");
  if (runId === undefined) return undefined;
  const stageId = recordString(data, "stageId");
  const status = recordString(data, "status") ?? kind;
  const promptMessage = recordString(data, "promptMessage");
  const resultText = isRecord(data["result"])
    ? recordString(data["result"], "text")
    : typeof data["result"] === "string"
      ? data["result"]
      : undefined;
  const resolvedKind = kind ?? status ?? "started";
  return {
    entryType,
    runId,
    stageId,
    workflowName: recordString(data, "workflowName") ?? recordString(data, "name"),
    status,
    promptMessage,
    promptId: recordString(data, "promptId"),
    promptKind: recordString(data, "promptKind"),
    promptOptions: stringList(data["promptOptions"]),
    scriptPath: recordString(data, "scriptPath"),
    transcriptDir: recordString(data, "transcriptDir"),
    resultText,
    signature: JSON.stringify([entryType, data]),
    target: `${runId}:${stageId ?? "run"}`,
    fallbackState: workflowFallbackState(resolvedKind),
    nativeStatus: workflowNativeStatus(resolvedKind),
    blockedReason:
      resolvedKind === "blocked" ? (recordString(data, "blockedReason") ?? "blocked") : undefined,
    dependsOnTaskIds: stringList(data["parentIds"] ?? data["dependsOnTaskIds"]),
    role: recordString(data, "role"),
    lastToolName: recordString(data, "lastToolName"),
    transcriptPath: recordString(data, "transcriptPath"),
    totalTokens: nonNegativeInteger(data["totalTokens"]),
    inputTokens: nonNegativeInteger(data["inputTokens"]),
    cachedInputTokens: nonNegativeInteger(data["cachedInputTokens"]),
    outputTokens: nonNegativeInteger(data["outputTokens"]),
    toolCalls: nonNegativeInteger(data["toolCalls"]),
    durationMs: nonNegativeInteger(data["durationMs"]),
    agentIndex: nonNegativeInteger(data["agentIndex"]),
  };
}

export interface WorkflowActionResult {
  readonly actionId: string;
  readonly ok: boolean;
  readonly error?: string;
}

export function workflowActionResultFromRecord(
  record: Record<string, unknown>,
): WorkflowActionResult | undefined {
  const message = isRecord(record["message"])
    ? record["message"]
    : isRecord(record["entry"])
      ? record["entry"]
      : undefined;
  if (message === undefined || recordString(message, "customType") !== "t3:workflow-action") {
    return undefined;
  }
  const details = isRecord(message["details"]) ? message["details"] : undefined;
  const actionId = details === undefined ? undefined : recordString(details, "actionId");
  const result =
    details !== undefined && isRecord(details["result"]) ? details["result"] : undefined;
  if (actionId === undefined || result === undefined) return undefined;
  const error = recordString(result, "error");
  return { actionId, ok: result["status"] === "ok", ...(error === undefined ? {} : { error }) };
}

const MAX_RPC_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_RPC_CHUNK_COUNT = 65_536;

export interface RpcChunkState {
  readonly maxBytes: number;
  readonly pending: ReadonlyMap<
    string,
    {
      readonly count: number;
      readonly parts: ReadonlyArray<string | undefined>;
      readonly bytes: number;
    }
  >;
}

export function emptyRpcChunkState(): RpcChunkState {
  return { maxBytes: MAX_RPC_FRAME_BYTES, pending: new Map() };
}

export function noteRpcReady(state: RpcChunkState, maxBytes: unknown): RpcChunkState {
  if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    return state;
  }
  return { ...state, maxBytes: Math.min(state.maxBytes, maxBytes) };
}

export function pushRpcChunk(
  state: RpcChunkState,
  frame: Record<string, unknown>,
): { readonly state: RpcChunkState; readonly json?: string; readonly error?: string } {
  const chunkId = recordString(frame, "chunkId");
  const index = frame["index"];
  const count = frame["count"];
  const byteLength = frame["byteLength"];
  const data = frame["data"];
  if (
    chunkId === undefined ||
    typeof index !== "number" ||
    typeof count !== "number" ||
    typeof byteLength !== "number" ||
    typeof data !== "string" ||
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(count) ||
    index < 0 ||
    count <= 0 ||
    index >= count ||
    count > MAX_RPC_CHUNK_COUNT
  ) {
    return { state, error: "Atomic RPC chunk frame is invalid." };
  }
  const current = state.pending.get(chunkId) ?? {
    count,
    parts: Array.from({ length: count }, () => undefined),
    bytes: 0,
  };
  if (current.count !== count) return { state, error: "Atomic RPC chunk count changed." };
  const parts = [...current.parts];
  if (parts[index] !== undefined) return { state, error: "Atomic RPC chunk was repeated." };
  parts[index] = data;
  const bytes = current.bytes + Buffer.byteLength(data);
  if (bytes > state.maxBytes || byteLength > state.maxBytes) {
    return { state, error: "Atomic RPC chunk exceeds the reassembly budget." };
  }
  const nextPending = new Map(state.pending);
  if (parts.some((part) => part === undefined)) {
    nextPending.set(chunkId, { count, parts, bytes });
    return { state: { ...state, pending: nextPending } };
  }
  nextPending.delete(chunkId);
  const json = parts.join("");
  if (Buffer.byteLength(json) !== byteLength && parts.length === count) {
    return {
      state: { ...state, pending: nextPending },
      error: "Atomic RPC chunk byte length does not match the reassembled frame.",
    };
  }
  return { state: { ...state, pending: nextPending }, json };
}

export function makeJsonlFramer(maxChars: number): (chunk: string) => ReadonlyArray<string> {
  let buffer = "";
  let dropping = false;
  return (chunk) => {
    const lines: string[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        if (buffer.length + end - start > maxChars) {
          buffer = "";
          dropping = true;
        } else {
          buffer += chunk.slice(start, end);
        }
      }
      if (newline < 0) break;
      if (!dropping && buffer.length > 0) {
        lines.push(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      }
      buffer = "";
      dropping = false;
      start = newline + 1;
    }
    return lines;
  };
}
