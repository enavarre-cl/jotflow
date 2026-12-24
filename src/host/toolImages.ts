/**
 * Images coming OUT of tools (`fs_read` on a picture, an image URL in `web_fetch`, an MCP `image`
 * block). A tool result is text on every backend, so an image cannot ride inside the tool message:
 * it is kept as an attachment of that message (persisted in the `.attach` sidecar like any other)
 * and, on the wire, moved into a `user` message placed right after the tool results — the one place
 * both backends accept image input. No VS Code dependency: unit-tested.
 */
import * as fs from 'fs';
import { Attachment, ChatMessage } from './providers/types';

/** An image a tool hands back to the model (base64, no data-URL prefix). */
export interface ToolImage { mime: string; data: string; name: string }
/** What a tool returns: text, optionally with images for the model to look at. */
export interface ToolOutput { text: string; images?: ToolImage[] }
/** A tool may still return a bare string (the common case). */
export type ToolReturn = string | ToolOutput;

/** Largest image a tool may hand to the model. It travels base64-encoded in every later request. */
export const MAX_TOOL_IMAGE_BYTES = 8 * 1024 * 1024;
/** Most images taken from one tool result (an MCP tool could return many). */
export const MAX_TOOL_IMAGES = 8;

export function normalizeToolReturn(r: ToolReturn): { text: string; images: ToolImage[] } {
  if (typeof r === 'string') return { text: r, images: [] };
  return { text: String(r?.text ?? ''), images: Array.isArray(r?.images) ? r.images.slice(0, MAX_TOOL_IMAGES) : [] };
}

/**
 * The image type of a buffer, from its magic bytes — never from the file extension, which can lie
 * (and a wrong `mime` makes the backend reject the request). Only the formats vision models accept.
 */
export function sniffImageMime(buf: Uint8Array): string | null {
  const at = (i: number, ...bytes: number[]): boolean => bytes.every((b, k) => buf[i + k] === b);
  if (buf.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (buf.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (buf.length >= 6 && at(0, 0x47, 0x49, 0x46, 0x38) && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) return 'image/gif';
  if (buf.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp'; // RIFF….WEBP
  return null;
}

const kb = (n: number): string => (n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');

/** Wraps image bytes as a tool result. Throws when the bytes are not a supported image, or too big. */
export function imageToolOutput(buf: Buffer, name: string): ToolOutput {
  const mime = sniffImageMime(buf);
  if (!mime) throw new Error('Not a supported image (JPEG, PNG, WebP or GIF).');
  if (buf.length > MAX_TOOL_IMAGE_BYTES) {
    throw new Error(`Image too large to show to the model (${kb(buf.length)}; the limit is ${kb(MAX_TOOL_IMAGE_BYTES)}). Resize it first.`);
  }
  return { text: `Image: ${name} (${mime}, ${kb(buf.length)}). It is shown to you right after the tool results.`, images: [{ mime, data: buf.toString('base64'), name }] };
}

/**
 * If `file` is a supported image, returns it as a tool result; `null` when it is not an image (the
 * caller then reads it as text). Only the header is read to decide, so a large non-image file is
 * never loaded here.
 */
export function readImageFile(file: string, name: string): ToolOutput | null {
  const head = Buffer.alloc(16);
  const fd = fs.openSync(file, 'r');
  let read = 0;
  try { read = fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
  if (!sniffImageMime(head.subarray(0, read))) return null;
  const size = fs.statSync(file).size;
  if (size > MAX_TOOL_IMAGE_BYTES) {
    throw new Error(`Image too large to show to the model (${kb(size)}; the limit is ${kb(MAX_TOOL_IMAGE_BYTES)}). Resize it first.`);
  }
  return imageToolOutput(fs.readFileSync(file), name);
}

/** Appended to a tool result whose image is withheld because the model has no image input. */
export const NO_VISION_NOTE =
  '\n[The image was NOT shown to you: the selected model has no image input (vision). ' +
  'Do not describe it — tell the user to switch to a vision-capable model.]';

/**
 * Wire shaping for tool images. For every run of consecutive `tool` messages, their image
 * attachments are taken off and delivered in ONE `user` message placed after the run (tool results
 * must stay contiguous right after the assistant's tool calls). With `canSee` false — the model is
 * known to lack image input — the images are dropped and each tool result says so instead, so a
 * picture read earlier never breaks a chat that was switched to a text-only model.
 */
export function expandToolImages(msgs: ChatMessage[], canSee: boolean): ChatMessage[] {
  const out: ChatMessage[] = [];
  let pending: Attachment[] = [];
  const flush = (): void => {
    if (!pending.length) return;
    const names = pending.map((a) => a.name).join(', ');
    out.push({
      role: 'user',
      content: `[${pending.length === 1 ? 'Image' : 'Images'} returned by the tool call${pending.length === 1 ? '' : 's'} above: ${names}. ` +
        'Attached here because tool results are text-only. This is not a new request from the user — carry on with the task.]',
      attachments: pending,
    });
    pending = [];
  };
  for (const m of msgs) {
    if (m.role !== 'tool') { flush(); out.push(m); continue; }
    const imgs = (m.attachments ?? []).filter((a) => a.kind === 'image');
    if (!m.attachments?.length) { out.push(m); continue; }
    const bare: ChatMessage = { ...m };
    delete bare.attachments; // a tool message never carries media on the wire
    if (imgs.length && !canSee) bare.content += NO_VISION_NOTE;
    else pending.push(...imgs);
    out.push(bare);
  }
  flush();
  return out;
}

// ── MCP ─────────────────────────────────────────────────────────────────────────────────────────
/** One block of an MCP `tools/call` result (`text`, `image`, or something else). */
export interface McpContentBlock { type?: string; text?: string; data?: string; mimeType?: string }

/**
 * Pure: turns a `tools/call` content array into text + images. An `image` block is handed to the
 * model as an image (its base64 used to be dumped into the text, unreadable and costly); a block
 * that is not a usable image is noted in the text, and any other block type is kept as JSON.
 */
export function mcpContentToOutput(content: McpContentBlock[]): { text: string; images: ToolImage[] } {
  const images: ToolImage[] = [];
  const parts: string[] = [];
  for (const c of content) {
    if (c?.type === 'text') { parts.push(c.text ?? ''); continue; }
    if (c?.type === 'image' && typeof c.data === 'string') {
      try {
        if (images.length >= MAX_TOOL_IMAGES) throw new Error('too many images in one result.');
        const img = imageToolOutput(Buffer.from(c.data, 'base64'), `image-${images.length + 1}`).images![0]; // sniffed mime, size-capped
        images.push(img);
        parts.push(`[Image ${img.name} (${img.mime}) — shown to you right after the tool results.]`);
      } catch (e) {
        parts.push(`[Image omitted: ${e instanceof Error ? e.message : String(e)}]`);
      }
      continue;
    }
    parts.push(JSON.stringify(c));
  }
  return { text: parts.join('\n') || '(no output)', images };
}
