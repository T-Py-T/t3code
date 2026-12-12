// oxlint-disable effecttsgo/node-builtin-import -- Containment compares resolved filesystem paths without an Effect Path service.
import * as NodePath from "node:path";

import { isOmpRecord, ompString } from "./records.ts";

const DEFAULT_TRANSCRIPT_BYTES = 64 * 1024;

function textFromContent(value: unknown, kind: "text" | "thinking"): string {
  if (typeof value === "string") return kind === "text" ? value.trim() : "";
  if (!Array.isArray(value)) return "";
  return value
    .flatMap((block) => {
      if (!isOmpRecord(block) || block.type !== kind) return [];
      const text = kind === "thinking" ? block.thinking : block.text;
      return typeof text === "string" && text.trim().length > 0 ? [text.trim()] : [];
    })
    .join("\n");
}

/** Present persisted OMP JSONL as readable text. Does not read the filesystem. */
export function formatOmpTranscript(contents: string, maxBytes = DEFAULT_TRANSCRIPT_BYTES): string {
  const bounded = Buffer.from(contents, "utf8").subarray(0, maxBytes).toString("utf8");
  const sections: string[] = [];
  for (const rawLine of bounded.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      sections.push(`Session event\n${line}`);
      continue;
    }
    if (!isOmpRecord(parsed)) continue;
    const message = isOmpRecord(parsed.message) ? parsed.message : parsed;
    const role = ompString(message, "role");
    const thinking = textFromContent(message.content, "thinking");
    const text = textFromContent(message.content, "text");
    if (thinking.length > 0) sections.push(`Thinking\n${thinking}`);
    if (text.length === 0) continue;
    const label =
      role === "user"
        ? "You"
        : role === "assistant"
          ? "Assistant"
          : role === "toolResult"
            ? `Tool${typeof message.toolName === "string" ? ` · ${message.toolName}` : ""}`
            : role === "custom"
              ? "Agent event"
              : "Session event";
    sections.push(`${label}\n${text}`);
  }
  return sections.join("\n\n");
}

/**
 * Prefix check only. The caller must realpath both sides first; this package
 * does not authorize filesystem reads.
 */
export function ompPathIsContained(root: string, candidate: string): boolean {
  const resolvedRoot = NodePath.resolve(root);
  const resolved = NodePath.resolve(candidate);
  return resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${NodePath.sep}`);
}

export function ompWorkflowScriptPath(cwd: string, writtenPath: string): string | undefined {
  const root = NodePath.resolve(cwd, ".omp", "commands");
  const candidate = NodePath.resolve(cwd, writtenPath);
  if (NodePath.extname(candidate).toLowerCase() !== ".md") return undefined;
  if (!ompPathIsContained(root, candidate)) return undefined;
  return candidate;
}
