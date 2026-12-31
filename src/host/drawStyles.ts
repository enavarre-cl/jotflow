/**
 * How each family of image models reads a prompt. Backends publish limits per model (the longest
 * prompt, steps…) but no prompting guide; what a family needs is known from how it was trained:
 *
 *  - `prose` — models with a language-model text encoder (Flux, Qwen Image, Z-Image, Seedream, SD 3.5,
 *    GPT Image, Nano Banana, Hunyuan, Chroma…): they follow full, detailed sentences.
 *  - `tags`  — Stable Diffusion XL checkpoints (CLIP encoders, windows of 75 tokens): short keyword
 *    phrases, the most important first; a long paragraph is diluted or cut.
 *  - `booru` — anime checkpoints trained on Danbooru tags (Illustrious, Pony, NoobAI, Animagine).
 *
 * The chat's model is told which one it is writing for, so the same scene becomes a different prompt
 * for each family among the chosen drawing models.
 */

export type PromptStyle = 'prose' | 'tags' | 'booru';

export interface DrawStyle {
  key: PromptStyle;
  /** Longest prompt asked for, in characters. */
  limit: number;
  /** Told to the chat's model: how this image model reads a prompt. */
  guide: string;
  /** The usual negative prompt of the family. Present only for models that honour one: checked
   *  against Venice with a fixed seed — SD 3.5 and the SDXL checkpoints change the image with it,
   *  Z-Image and Chroma return the very same image, and OpenRouter's Images API has no such field. */
  negative?: string;
}

/** Longest description asked for by default: every prose model listed accepts at least this much. */
export const SCENE_PROMPT_CHARS = 1400;
/** Keyword and tag prompts: about what two 75-token windows hold. Beyond it, tags stop counting. */
export const TAG_PROMPT_CHARS = 480;

const GUIDES: Record<PromptStyle, string> = {
  prose: 'It reads natural language and follows detailed descriptions. Write full sentences in a single ' +
    'paragraph: lead with the subject and what is happening, then the setting, the lighting, the framing ' +
    '(shot type, angle) and the art style or medium.',
  tags: 'It is a Stable Diffusion XL model: it reads short keyword phrases, not prose, gives the most ' +
    'weight to what comes first, and dilutes or drops anything long. Write comma-separated phrases in ' +
    'this order: medium and style; the subject (how many people, and for each: gender, age, build, hair, ' +
    'skin); clothing; pose and action; expression; setting; lighting; camera framing. No full sentences, ' +
    'no story, no names, nothing that cannot be seen.',
  booru: 'It is an anime model trained on Danbooru tags: it reads tags, not prose. Write comma-separated ' +
    'lowercase tags in this order: quality tags (masterpiece, best quality, absurdres); the subject-count ' +
    'tags (such as 1girl, 1boy, 2girls, solo); then tags for hair, eyes, body, clothing, pose and action, ' +
    'expression, setting, lighting and framing. Prefer established Danbooru tags; no sentences, and no ' +
    'names unless it is a well-known character.',
};

/** Reads prose, but is a Stable Diffusion model: it takes a negative prompt. */
const SD3 = /sd-?3\.?5?\b|stable-diffusion-3/;
const SD3_NEGATIVE = 'blurry, low quality, deformed, disfigured, extra limbs, watermark, signature, text';

const NEGATIVES: Partial<Record<PromptStyle, string>> = {
  tags: 'lowres, blurry, worst quality, low quality, jpeg artifacts, bad anatomy, bad hands, extra fingers, extra limbs, deformed, disfigured, watermark, signature, text',
  booru: 'worst quality, low quality, lowres, bad anatomy, bad hands, extra digits, jpeg artifacts, watermark, signature, text, username',
};

/** The family of an image model, from its id and name. Unknown models are taken as `prose`. */
export function promptStyleOf(id: string, name = ''): PromptStyle {
  const s = `${id} ${name}`.toLowerCase();
  if (/illustrious|pony|noob|animagine|\banime\b/.test(s)) return 'booru';
  if (/sd-?xl|stable-diffusion-xl|lustify|juggernaut|dreamshaper|realvis|sd-?1\.?5\b/.test(s)) return 'tags';
  return 'prose';
}

/** How to write for `model`: its family's guide, within the model's own prompt limit when known. */
export function drawStyle(model: { id: string; name?: string; promptLimit?: number }): DrawStyle {
  const key = promptStyleOf(model.id, model.name);
  const own = typeof model.promptLimit === 'number' && model.promptLimit > 0 ? model.promptLimit : Infinity;
  const limit = Math.min(key === 'prose' ? SCENE_PROMPT_CHARS : TAG_PROMPT_CHARS, own);
  const negative = NEGATIVES[key] ?? (SD3.test(`${model.id} ${model.name ?? ''}`.toLowerCase()) ? SD3_NEGATIVE : undefined);
  return { key, limit, guide: GUIDES[key], ...(negative ? { negative } : {}) };
}

/** The style assumed when the model is not known. */
export const DEFAULT_STYLE: DrawStyle = drawStyle({ id: '' });
