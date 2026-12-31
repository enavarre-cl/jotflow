import { DrawStyle, SCENE_PROMPT_CHARS } from './drawStyles';

/**
 * What the chat's model is asked in drawing mode. Three requests, one per thing it writes:
 *
 *  1. `sceneRequest`  — over the conversation: the SCENE, a plain description of what can be seen
 *     right now. The user reads it, edits it and can have it written again.
 *  2. `promptRequest` — from the scene alone: the IMAGE PROMPT, in the form the chosen image model
 *     reads (drawStyles.ts).
 *  3. `reviseRequest` — from the scene, the prompt that was used, the user's correction and (when
 *     the model can see) the image that came out: the corrected image prompt.
 *
 * And `adaptRequest`, when the drawing model changes to one that reads differently: the same image
 * prompt, rewritten for it.
 *
 * `instructions` is the chat's standing drawing instructions (the Drawing panel): they go into all
 * three and win over the built-in guidance.
 */

/** Longest negative prompt asked for. */
export const NEGATIVE_CHARS = 400;

/** Longest scene description asked for. */
export const SCENE_SUMMARY_CHARS = 1500;

/** The system message of the two requests that do not read the conversation. */
export const PROMPT_WRITER = 'You write prompts for image generators. You answer with the prompt alone.';

const rules = (instructions: string): string => {
  const own = instructions.trim();
  return own ? `\nInstructions for the drawing:\n${own}\n` : '';
};
const reads = (style: DrawStyle): string => `\nHow this image generator reads a prompt:\n${style.guide}\n`;
const output = (style: DrawStyle, what: string): string =>
  '\nWrite it in English whatever the language of the scene, and describe people by how they look, not by ' +
  'name. ' + (style.negative
    // This image model takes a second text: what must NOT be drawn.
    ? `Output exactly two lines and nothing else:\nPROMPT: ${what}, at most ${style.limit} characters\n` +
      `NEGATIVE: what must not appear in the image, as comma-separated keywords, at most ${NEGATIVE_CHARS} ` +
      `characters — the usual ones for this model (${style.negative}) plus whatever this scene needs kept out`
    : `Output only ${what}, at most ${style.limit} characters: no preface, no quotes, no explanation.`);

/** The last, `user`, message of a side wire over the conversation: describe the scene as it is now. */
export function sceneRequest(instructions = '', limit = SCENE_SUMMARY_CHARS): string {
  return '[Draw the scene]\n' +
    'Describe the scene this conversation is in right now — its most recent moment — for an ' +
    `illustrator who has not read the conversation. ${instructions.trim() ? 'Unless the instructions below say otherwise, describe' : 'Describe'} ` +
    'only what can be seen: who is present (for each one: appearance, clothing, pose, expression), ' +
    'where they are, what is happening, the lighting and the mood, and the art style if the ' +
    'conversation has established one. Stay faithful to the details the conversation already gave, ' +
    'and say what each person looks like: a name alone tells the illustrator nothing. Write plain ' +
    'prose, in the language of the conversation.\n' +
    rules(instructions) +
    `\nOutput only that description, at most ${limit} characters: no preface, no quotes, no explanation. ` +
    'Do not continue the story and do not answer any earlier message.';
}

/** Asks for the image prompt of `scene`, written the way the image model reads. */
export function promptRequest(scene: string, style: DrawStyle, instructions = ''): string {
  return 'Write the prompt for an image generator that will draw the scene below.\n' +
    `\nScene:\n${scene.trim()}\n` +
    reads(style) + rules(instructions) + output(style, 'the prompt');
}

export interface Revision {
  /** The scene description; may be empty when the user wrote the prompt by hand. */
  scene: string;
  /** The prompt the drawing was made from, and its negative prompt when the model takes one. */
  prompt: string;
  negative?: string;
  /** What the user wants changed. */
  instruction: string;
  style: DrawStyle;
  instructions?: string;
  /** The drawing itself is attached to the message. */
  image: boolean;
}

/** Asks for the image prompt again, corrected with the user's feedback on the last drawing. */
export function reviseRequest(r: Revision): string {
  return `An image generator drew ${r.scene.trim() ? 'the scene below' : 'a scene'} from the prompt below` +
    `${r.image ? ', and the attached image is what it drew' : ''}. The result needs the changes asked for. ` +
    'Rewrite the prompt so that the next drawing has them, keeping everything that already works.\n' +
    (r.scene.trim() ? `\nScene:\n${r.scene.trim()}\n` : '') +
    `\nPrompt that was used:\n${r.prompt.trim()}\n` +
    (r.style.negative && r.negative?.trim() ? `\nNegative prompt that was used:\n${r.negative.trim()}\n` : '') +
    `\nChanges asked for:\n${r.instruction.trim()}\n` +
    reads(r.style) + rules(r.instructions ?? '') +
    (r.image ? '\nLook at the image first: compare it with the scene and with the changes asked for, and work out what in the prompt led to each difference.\n' : '') +
    output(r.style, 'the new prompt');
}

export interface Adaptation {
  scene: string;
  /** The prompt as it stands — written for another kind of image model — and its negative prompt. */
  prompt: string;
  negative?: string;
  /** How the image model that will draw it now reads. */
  style: DrawStyle;
  instructions?: string;
}

/** Asks for the same image prompt put the way another image model reads (the drawing model changed). */
export function adaptRequest(a: Adaptation): string {
  return 'The prompt below was written for a different image generator. Rewrite it for the one ' +
    'described here: keep everything it depicts — every detail, including the ones that are not in ' +
    'the scene — and change only how it is written.\n' +
    (a.scene.trim() ? `\nScene:\n${a.scene.trim()}\n` : '') +
    `\nPrompt to rewrite:\n${a.prompt.trim()}\n` +
    (a.negative?.trim() ? `\nNegative prompt that went with it:\n${a.negative.trim()}\n` : '') +
    reads(a.style) + rules(a.instructions ?? '') + output(a.style, 'the new prompt');
}

/** Tidies what the model wrote: no fences, labels or wrapping quotes; one paragraph within `limit`. */
export function cleanScenePrompt(text: string, limit = SCENE_PROMPT_CHARS): string {
  let s = (text ?? '').replace(/```[a-z]*\n?/gi, '').replace(/\s+/g, ' ').trim();
  s = s.replace(/^\**\s*((image|new|revised)\s+)?(prompt|scene)\s*\**\s*:\s*\**\s*/i, '');
  s = s.replace(/\s*\**negative prompt\**\s*:.*$/i, ''); // the negative prompt is not the model's to write
  s = s.replace(/^["'“‘«]+|["'”’»]+$/g, '').trim();
  if (s.length <= limit) return s;
  // Too long: cut at the last sentence that fits, else at the last comma (a keyword list), else at a word.
  const cut = s.slice(0, limit);
  const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
  if (sentence > limit * 0.6) return cut.slice(0, sentence + 1);
  const comma = cut.lastIndexOf(', ');
  if (comma > limit * 0.6) return cut.slice(0, comma);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), 1)).trim();
}

/**
 * Splits what the model wrote into the prompt and, when it wrote one, the negative prompt — the
 * `PROMPT:` / `NEGATIVE:` lines asked of it, or anything close (a model that was not asked may still
 * append a «Negative prompt: …»).
 */
export function splitPrompt(text: string, limit = SCENE_PROMPT_CHARS): { prompt: string; negative?: string } {
  const raw = (text ?? '').replace(/```[a-z]*\n?/gi, '');
  const m = /(?:^|\s)\**\s*negative(?:\s+prompt)?\s*\**\s*:\s*\**/i.exec(raw);
  if (!m) return { prompt: cleanScenePrompt(raw, limit) };
  const negative = cleanScenePrompt(raw.slice(m.index + m[0].length), NEGATIVE_CHARS);
  return { prompt: cleanScenePrompt(raw.slice(0, m.index), limit), ...(negative ? { negative } : {}) };
}
