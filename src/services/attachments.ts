/**
 * Outbound attachment preparation — pure, no MCP or SMTP dependency.
 *
 * Stats every file BEFORE anything is read into memory, and enforces the
 * configured cap against the base64-ENCODED size (raw × 4/3), because that is
 * what the SMTP server actually receives; a 20 MB file inside a 25 MB limit
 * still bounces as ~27 MB on the wire. Rejections list every file with its
 * size so the caller can see exactly what to trim instead of decoding an
 * opaque SMTP 552 later.
 */

import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';

import libmime from 'libmime';

import type { AttachmentMeta } from '../types/index.js';

/** An attachment request: a bare path, or a path with inline/cid metadata. */
export interface AttachmentInput {
  path: string;
  /** Override the filename shown to the recipient (default: basename). */
  filename?: string;
  /** Content-ID — the HTML body references the file as src="cid:<cid>". */
  cid?: string;
  /** Explicit MIME type when the extension would misdetect. */
  contentType?: string;
}

/**
 * What a tool call can ask for: either form, with the discriminant left to the
 * caller so a malformed entry reaches the resolver and is rejected there with
 * a sentence instead of being dropped by the type checker.
 */
export interface AttachmentSpec {
  path?: string;
  /** Base64-encoded file bytes (no whitespace, correct padding). */
  content?: string;
  filename?: string;
  cid?: string;
  contentType?: string;
}

export type AttachmentRequest = string | AttachmentSpec;

/** One attachment resolved to bytes, ready for MIME composition. */
export interface ResolvedAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
  cid?: string;
}

/** Caps for a set of attachments resolved into memory. */
export interface AttachmentBufferLimits {
  /** Files per call. */
  maxFiles: number;
  /** Raw bytes for one file. */
  maxFileBytes: number;
  /** Raw bytes summed over all files. */
  maxTotalBytes: number;
}

export interface PreparedAttachment {
  filename: string;
  /** Server-side path the transport streams from. Exactly one of path/content
   *  is set: a base64-supplied file has no path. */
  path?: string;
  /** Decoded bytes for a base64-supplied file. */
  content?: Buffer;
  size: number;
  cid?: string;
  contentType?: string;
}

export interface PreparedAttachments {
  attachments: PreparedAttachment[];
  totalBytes: number;
  totalEncodedBytes: number;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Render an email's attachment list for a tool response.
 *
 * The part id is the point. `download_attachment` accepts a filename or a
 * partId and tells the caller to read partIds from `get_email`, but nothing
 * ever printed them — and for the case the docs single out, inline `cid:`
 * images, the filename selector cannot work at all: such parts rarely carry a
 * name parameter, so extractAttachments falls back to 'unnamed' and every one
 * of them collides. The cid is shown for the same reason, since that is what
 * an `<img src="cid:…">` in the body refers to.
 */
export function describeAttachments(attachments: AttachmentMeta[]): string {
  return attachments
    .map((a) => {
      const facts = [a.mimeType, formatSize(a.size)];
      if (a.partId !== undefined) facts.push(`partId ${a.partId}`);
      if (a.inline) facts.push(a.contentId ? `inline cid:${a.contentId}` : 'inline');
      else if (a.contentId) facts.push(`cid:${a.contentId}`);
      return `${a.filename} (${facts.join(', ')})`;
    })
    .join(', ');
}

export async function prepareAttachments(
  requests: AttachmentRequest[],
  maxTotalMb: number,
): Promise<PreparedAttachments> {
  const entries: {
    filename: string;
    size: number;
    content?: string;
    path?: string;
    cid?: string;
    contentType?: string;
  }[] = [];
  const maxBytes = maxTotalMb * 1024 * 1024;
  let totalBytes = 0;

  for (const entry of requests) {
    const spec = typeof entry === 'string' ? { path: entry } : entry;
    if ((spec.content !== undefined) === (spec.path !== undefined)) {
      throw new Error('Each attachment needs exactly one of "content" (base64) or "path".');
    }

    let filename: string;
    let size: number;
    if (spec.content !== undefined) {
      // Bytes supplied by the caller: no name to fall back on. The size comes
      // from the encoded length, so the cap can bite before anything is
      // decoded into memory.
      filename = spec.filename ?? '';
      if (!filename) {
        throw new Error('An attachment sent as content needs a filename.');
      }
      assertSafeAttachmentName(filename);
      size = base64ByteLength(spec.content, filename);
    } else {
      const path = spec.path as string;
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(path);
      } catch {
        throw new Error(`Attachment not found: ${path}`);
      }
      if (!info.isFile()) {
        throw new Error(`Attachment is not a file: ${path}`);
      }
      filename = spec.filename ?? basename(path);
      size = info.size;
    }

    totalBytes += size;
    entries.push({
      filename,
      size,
      ...(spec.content !== undefined ? { content: spec.content } : { path: spec.path }),
      ...(spec.cid ? { cid: spec.cid } : {}),
      ...(spec.contentType ? { contentType: spec.contentType } : {}),
    });

    // Checked as the set grows: a request set that cannot pass has no reason
    // to decode its remaining payloads first. The message keeps listing every
    // file seen so far with its size.
    const runningEncoded = Math.ceil(totalBytes / 3) * 4; // base64 wire size
    if (runningEncoded > maxBytes) {
      const table = entries.map((a) => `  - ${a.filename}: ${formatSize(a.size)}`).join('\n');
      throw new Error(
        `Attachments exceed the ${maxTotalMb} MB send limit: ` +
          `${formatSize(totalBytes)} raw ≈ ${formatSize(runningEncoded)} base64-encoded.\n${table}\n` +
          `Raise [settings.send] max_attachment_mb (or MCP_EMAIL_SEND_MAX_ATTACHMENT_MB in env mode) if the provider allows more.`,
      );
    }
  }

  const attachments: PreparedAttachment[] = entries.map((entry) => ({
    filename: entry.filename,
    ...(entry.content !== undefined
      ? { content: decodeStrictBase64(entry.content, entry.filename) }
      : { path: entry.path }),
    size: entry.size,
    ...(entry.cid ? { cid: entry.cid } : {}),
    ...(entry.contentType ? { contentType: entry.contentType } : {}),
  }));

  const totalEncodedBytes = Math.ceil(totalBytes / 3) * 4;
  return { attachments, totalBytes, totalEncodedBytes };
}

/** Caps for the attachments a caller can put on a draft. */
export const DRAFT_ATTACHMENT_LIMITS: AttachmentBufferLimits = {
  maxFiles: 10,
  maxFileBytes: 25 * 1024 * 1024,
  maxTotalBytes: 40 * 1024 * 1024,
};

function base64ByteLength(value: string, filename: string): number {
  if (value.length % 4 !== 0) {
    throw new Error(
      `Attachment "${filename}" is not valid base64 (no whitespace, correct padding required).`,
    );
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

/**
 * Reject a base64 payload that only *looks* decodable. Node's Buffer.from
 * stops at the first invalid character and returns what it has, so a bad
 * string would otherwise ship truncated or empty bytes without a word.
 */
function decodeStrictBase64(value: string, filename: string): Buffer {
  const alphabetOnly = /^[A-Za-z0-9+/]*={0,2}$/.test(value);
  if (!alphabetOnly || value.length % 4 !== 0) {
    throw new Error(
      `Attachment "${filename}" is not valid base64 (no whitespace, correct padding required).`,
    );
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) {
    throw new Error(
      `Attachment "${filename}" is not valid base64 (no whitespace, correct padding required).`,
    );
  }
  return decoded;
}

/** Reject a caller-supplied name rather than silently rewriting it — a name
 *  with a separator means the caller sent something other than a file name. */
function assertSafeAttachmentName(name: string): void {
  /* eslint-disable no-control-regex */
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
  const hasControlChars = /[\x00-\x1F\x7F]/.test(name);
  /* eslint-enable no-control-regex */
  if (
    name.length === 0 ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    hasControlChars
  ) {
    throw new Error(
      `Attachment filename "${name}" is not allowed: use a plain file name without path separators or control characters.`,
    );
  }
}

/**
 * Turn attachment requests into bytes for a draft's MIME composition.
 *
 * Caps are checked before anything is read from disk where possible: a
 * request set that cannot pass has no reason to load its files into memory.
 */
export async function resolveAttachmentBuffers(
  requests: AttachmentRequest[],
  limits: AttachmentBufferLimits,
): Promise<ResolvedAttachment[]> {
  if (requests.length > limits.maxFiles) {
    throw new Error(
      `Too many attachments: ${requests.length}, at most ${limits.maxFiles} allowed.`,
    );
  }

  const entries: {
    filename: string;
    contentType: string;
    size: number;
    cid?: string;
    /** Still base64 — decoded only after every cap has passed. */
    content?: string;
    path?: string;
  }[] = [];
  let totalBytes = 0;

  for (const request of requests) {
    const spec = typeof request === 'string' ? { path: request } : request;
    if ((spec.content !== undefined) === (spec.path !== undefined)) {
      throw new Error('Each attachment needs exactly one of "content" (base64) or "path".');
    }

    const filename = spec.filename ?? (spec.path ? basename(spec.path) : undefined);
    if (!filename) {
      throw new Error('An attachment sent as content needs a filename.');
    }
    assertSafeAttachmentName(filename);

    let size: number;
    if (spec.content !== undefined) {
      // Size from the encoded length: the caps must bite before the payload
      // is decoded into memory.
      size = base64ByteLength(spec.content, filename);
    } else {
      const path = spec.path as string;
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(path);
      } catch {
        throw new Error(`Attachment not found: ${path}`);
      }
      if (!info.isFile()) {
        throw new Error(`Attachment is not a file: ${path}`);
      }
      size = info.size;
    }

    if (size > limits.maxFileBytes) {
      throw new Error(
        `Attachment "${filename}" is ${formatSize(size)}, above the ${formatSize(limits.maxFileBytes)} per-file limit.`,
      );
    }
    totalBytes += size;

    entries.push({
      filename,
      contentType: spec.contentType ?? mimeTypeOf(filename),
      size,
      ...(spec.cid ? { cid: spec.cid } : {}),
      ...(spec.content !== undefined ? { content: spec.content } : { path: spec.path }),
    });

    if (totalBytes > limits.maxTotalBytes) {
      const table = entries.map((e) => `  - ${e.filename}: ${formatSize(e.size)}`).join('\n');
      throw new Error(
        `Attachments exceed the ${formatSize(limits.maxTotalBytes)} total limit: ${formatSize(totalBytes)}\n${table}`,
      );
    }
  }

  const resolved: ResolvedAttachment[] = [];
  for (const entry of entries) {
    const bytes =
      entry.content !== undefined
        ? decodeStrictBase64(entry.content, entry.filename)
        : await readFile(entry.path as string);
    resolved.push({
      filename: entry.filename,
      contentType: entry.contentType,
      content: bytes,
      ...(entry.cid ? { cid: entry.cid } : {}),
    });
  }
  return resolved;
}

/** Best-effort MIME type from the name, with the generic fallback a mail
 *  client uses for anything it cannot place. */
function mimeTypeOf(filename: string): string {
  return libmime.detectMimeType(filename) || 'application/octet-stream';
}
