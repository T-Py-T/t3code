export type OmpRpcRecord = Record<string, unknown>;

export function isOmpRecord(value: unknown): value is OmpRpcRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function ompField(input: unknown, key: string): unknown {
  return isOmpRecord(input) ? input[key] : undefined;
}

export function ompString(input: unknown, key: string): string | undefined {
  const value = ompField(input, key);
  return typeof value === "string" ? value : undefined;
}

export function ompNumber(input: unknown, key: string): number | undefined {
  const value = ompField(input, key);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function ompBoolean(input: unknown, key: string): boolean | undefined {
  const value = ompField(input, key);
  return typeof value === "boolean" ? value : undefined;
}

export function parseOmpModelSlug(slug: string): { provider: string; modelId: string } | null {
  if (slug.trim().length === 0 || slug === "default") return null;
  const separator = slug.indexOf("/");
  if (separator <= 0 || separator === slug.length - 1) return null;
  return { provider: slug.slice(0, separator), modelId: slug.slice(separator + 1) };
}

export function dataUrlImage(
  dataUrl: string,
): { readonly type: "image"; readonly data: string; readonly mimeType: string } | undefined {
  const match = /^data:([^;,]+);base64,(.+)$/u.exec(dataUrl);
  const mimeType = match?.[1];
  const data = match?.[2];
  if (mimeType === undefined || data === undefined || data.length === 0) return undefined;
  return { type: "image", data, mimeType };
}
