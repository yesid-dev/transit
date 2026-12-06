const FORWARDABLE_RANGE = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/i;
const SINGLE_BYTE_RANGE = /^bytes=(\d*)-(\d*)$/i;
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;

export interface ByteRange {
  offset: number;
  length: number;
}

export interface ParsedContentRange {
  start: number;
  end: number;
  size: number;
}

export function isForwardableByteRange(header: string | null | undefined): header is string {
  const match = FORWARDABLE_RANGE.exec(header ?? "");
  return Boolean(match && (!match[2] || (match[1] !== undefined && BigInt(match[2]) >= BigInt(match[1]))));
}

export function parseByteRange(header: string | null | undefined, size: number): ByteRange | null | undefined {
  const match = SINGLE_BYTE_RANGE.exec(header ?? "");
  if (!match || (!match[1] && !match[2])) return undefined;
  const [, start, end] = match;
  const offset = start ? Number(start) : Math.max(0, size - Number(end));
  const last = start && end ? Math.min(Number(end), size - 1) : size - 1;
  if (offset >= size || last < offset) return null;
  return { offset, length: last - offset + 1 };
}

export function formatRangeHeader(offset: number, length: number): string {
  return `bytes=${offset}-${offset + length - 1}`;
}

export function formatContentRange(offset: number, length: number, size: number): string {
  return `bytes ${offset}-${offset + length - 1}/${size}`;
}

export function formatUnsatisfiableRange(size: number): string {
  return `bytes */${size}`;
}

export function parseContentRange(header: string | null | undefined): ParsedContentRange | null {
  const match = CONTENT_RANGE.exec(header ?? "");
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const size = Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(size) ||
      start > end || end >= size) {
    return null;
  }
  return { start, end, size };
}
