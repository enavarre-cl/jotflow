import { ProviderId, isProviderId } from './providers';
import type { PromptStyle } from './drawStyles';

/**
 * The shapes a .chat stores for a prompt assembled from .md files — the system prompt's layers and
 * the «Draw the scene» settings, whose drawing prompt is built the same way — and their validation
 * on load. The files themselves are read by systemPrompt.ts.
 */

/** One .md layer of a prompt. `enabled` is only stored when false. */
export interface SysPromptFile {
  path: string;
  enabled?: boolean;
}

/** «Draw the scene» settings of a chat (the Drawing panel). */
export interface DrawConfig {
  /** The drawing model chosen per backend (image models differ from one backend to the next). A
   *  list for the file's sake; the first one draws. */
  models?: Partial<Record<ProviderId, string[]>>;
  /** Standing instructions for what the chat's model writes in drawing mode: inline text, then .md
   *  layers — the same shape as the system prompt. */
  prompt?: string;
  promptFiles?: SysPromptFile[];
  /** Drawing mode's working texts: the scene as the chat's model described it (and the user edited
   *  it), and the prompt last written for the image model. */
  scene?: string;
  imagePrompt?: string;
  /** The kind of image model `imagePrompt` was written for: a model that reads differently gets it
   *  rewritten before it draws. Absent for a prompt written by hand. */
  imagePromptStyle?: PromptStyle;
  /** What the image must not show — for image models that take a negative prompt. */
  negativePrompt?: string;
  /** Ask the backend for adult content unblurred (Venice's safe mode off). Only stored when true. */
  unblurred?: boolean;
}

/** Validates the `systemPromptFiles` array from a loaded .chat. Tolerates bare strings (hand-edited
 *  shorthand) and `{ path, enabled }` objects; drops anything without a usable path. `enabled` is only
 *  carried when explicitly false (default-on stays absent, keeping the serialized JSON clean). */
export function parseSysPromptFiles(raw: unknown): SysPromptFile[] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[])
    .map((it): SysPromptFile | null => {
      if (typeof it === 'string') return it.trim() ? { path: it } : null;
      if (it && typeof it === 'object') {
        const o = it as { path?: unknown; enabled?: unknown };
        if (typeof o.path === 'string' && o.path.trim()) {
          const part: SysPromptFile = { path: o.path };
          if (o.enabled === false) part.enabled = false;
          return part;
        }
      }
      return null;
    })
    .filter((p): p is SysPromptFile => !!p);
}

/** Validates `draw` («Draw the scene» settings); returns undefined when nothing in it is set. */
export function parseDraw(raw: unknown): DrawConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as { models?: unknown; prompt?: unknown; promptFiles?: unknown; unblurred?: unknown; scene?: unknown; imagePrompt?: unknown; negativePrompt?: unknown; imagePromptStyle?: unknown };
  const out: DrawConfig = {};
  const models: Partial<Record<ProviderId, string[]>> = {};
  for (const [k, v] of Object.entries(r.models && typeof r.models === 'object' ? r.models : {})) {
    const ids = Array.isArray(v) ? [...new Set(v.filter((s): s is string => typeof s === 'string' && !!s))] : [];
    if (isProviderId(k) && ids.length) models[k] = ids;
  }
  if (Object.keys(models).length) out.models = models;
  if (typeof r.prompt === 'string' && r.prompt.trim()) out.prompt = r.prompt;
  const files = parseSysPromptFiles(r.promptFiles);
  if (files.length) out.promptFiles = files;
  if (r.unblurred === true) out.unblurred = true;
  if (typeof r.scene === 'string' && r.scene.trim()) out.scene = r.scene;
  if (typeof r.imagePrompt === 'string' && r.imagePrompt.trim()) out.imagePrompt = r.imagePrompt;
  if (out.imagePrompt && (r.imagePromptStyle === 'prose' || r.imagePromptStyle === 'tags' || r.imagePromptStyle === 'booru')) out.imagePromptStyle = r.imagePromptStyle;
  if (typeof r.negativePrompt === 'string' && r.negativePrompt.trim()) out.negativePrompt = r.negativePrompt;
  return Object.keys(out).length ? out : undefined;
}
