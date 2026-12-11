import type { ProviderReplayEntry } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const decodeJsonLine = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function makeLineSplitter() {
  let buffer = "";
  const decoder = new TextDecoder();
  return (chunk: Uint8Array): readonly string[] => {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    return lines.map((line) => line.replace(/\r$/u, "")).filter((line) => line.length > 0);
  };
}

function frameLabel(frame: unknown): string | undefined {
  if (typeof frame !== "object" || frame === null || !("type" in frame)) return undefined;
  return typeof frame.type === "string" && frame.type.length > 0 ? frame.type : undefined;
}

export function makeReplayRecordingSpawner(
  live: ChildProcessSpawner.ChildProcessSpawner["Service"],
  entries: Array<ProviderReplayEntry>,
): ChildProcessSpawner.ChildProcessSpawner["Service"] {
  return ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const handle = yield* live.spawn(command);
      const args = ChildProcess.isStandardCommand(command) ? [...command.args] : [];
      entries.push({
        type: "expect_outbound",
        label: "process_start",
        frame: { type: "process_start", args },
      });
      const splitIn = makeLineSplitter();
      const splitOut = makeLineSplitter();
      const recordLines = (type: "expect_outbound" | "emit_inbound", lines: readonly string[]) => {
        for (const line of lines) {
          let frame: unknown;
          try {
            frame = decodeJsonLine(line);
          } catch {
            // The consuming RPC transport owns rejection or tolerance of CLI startup text.
            continue;
          }
          const label = frameLabel(frame);
          entries.push({ type, ...(label === undefined ? {} : { label }), frame });
        }
      };
      return ChildProcessSpawner.makeHandle({
        ...handle,
        stdin: handle.stdin.pipe(
          Sink.mapInput((chunk: Uint8Array) => {
            recordLines("expect_outbound", splitIn(chunk));
            return chunk;
          }),
        ),
        stdout: handle.stdout.pipe(
          Stream.tap((chunk) => Effect.sync(() => recordLines("emit_inbound", splitOut(chunk)))),
        ),
      });
    }),
  );
}
