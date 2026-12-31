// Drawing mode. A switch in the composer turns the chat box into a drawing box: the SCENE (what the
// conversation looks like now, written by the chat's model), the IMAGE PROMPT (what goes to the
// image model) and, for an image model that takes one, the NEGATIVE PROMPT (what must not be drawn)
// — all editable, the first two with a button to have them written again — and, in the message
// field, what to change in the last drawing. Send draws; with a correction typed, the chat's model
// first rewrites the prompt, looking at the drawing. Also here: the drawings shown under the
// message they were made for. Model and standing instructions live in the Drawing panel
// (../panels/draw.ts); the work itself happens in the host (src/host/scene.ts).
import { t } from '../core/i18n.js';
import { vscode } from '../core/vscode.js';
import { ICONS } from '../core/icons.js';
import { $, iconButton, setImageSrc } from '../core/dom.js';
import { getDoc } from '../ui/store.js';

const drawBtn = $('drawBtn');
const box = $('drawBox');
const inputEl = $('input') as HTMLTextAreaElement;
const inputBox = $('inputBox');

let on = false;
let busy: () => boolean = () => false;
let chatPlaceholder = '';
let sceneArea: HTMLTextAreaElement;
let promptArea: HTMLTextAreaElement;
let negativeArea: HTMLTextAreaElement;

/** Asks the host for one step: `draw`, `summary` (scene again), `prompt` (prompt again) or `revise`. */
function ask(step: string, instruction = '') {
  vscode.postMessage({ type: 'drawScene', step, scene: sceneArea.value, prompt: promptArea.value, negative: negativeArea.value, instruction });
}

/** One text of the box: a title, a button that has the chat's model write it again, and the text. */
function field(o: { title: string; hint: string; again?: string; step?: string; patch: string; key: string; rows?: number }): HTMLTextAreaElement {
  const wrap = document.createElement('div');
  wrap.className = 'draw-field';
  const head = document.createElement('div');
  head.className = 'draw-field-head';
  const title = document.createElement('span');
  title.textContent = o.title;
  head.appendChild(title);
  if (o.again && o.step) { const step = o.step; head.appendChild(iconButton(ICONS.retry, o.again, () => { if (!busy()) ask(step); })); }
  const area = document.createElement('textarea');
  area.rows = o.rows || 3;
  area.spellcheck = false;
  area.placeholder = o.hint;
  area.addEventListener('change', () => {
    const doc = getDoc();
    if (doc) doc.draw = Object.assign({}, doc.draw, { [o.key]: area.value.trim() ? area.value : undefined });
    vscode.postMessage({ type: 'setConfig', patch: { [o.patch]: area.value } });
  });
  wrap.appendChild(head); wrap.appendChild(area);
  box.appendChild(wrap);
  return area;
}

function setMode(next: boolean) {
  on = next;
  box.classList.toggle('hidden', !on);
  drawBtn.classList.toggle('active', on);
  inputBox.classList.toggle('drawing', on);
  if (on) chatPlaceholder = inputEl.placeholder;
  inputEl.placeholder = on ? t('What should change in the drawing? Empty = draw.  (Enter to draw)') : chatPlaceholder;
  if (on) inputEl.focus();
}

/**
 * The drawing model was changed to `model`, one that reads a prompt differently: has the host choose
 * it and rewrite the prompt at hand for it. False when there is no prompt to rewrite, or the host
 * is busy — the caller then just stores the choice.
 */
export function adaptPromptTo(model: string): boolean {
  if (busy() || !promptArea.value.trim()) return false;
  vscode.postMessage({ type: 'drawScene', step: 'adapt', model, scene: sceneArea.value, prompt: promptArea.value, negative: negativeArea.value });
  return true;
}

/** Shows the chat's scene and prompts in the box (a chat was loaded, or its drawing model changed).
 *  The negative prompt is only there for an image model that takes one. */
export function syncDrawBox() {
  const doc = getDoc() || {};
  const draw = doc.draw || {};
  if (document.activeElement !== sceneArea) sceneArea.value = draw.scene || '';
  if (document.activeElement !== promptArea) promptArea.value = draw.imagePrompt || '';
  if (document.activeElement !== negativeArea) negativeArea.value = draw.negativePrompt || '';
  negativeArea.parentElement.classList.toggle('hidden', !doc.drawNegative);
}

/** The host wrote the scene and/or the image prompt: show them. */
export function onDrawState(msg) {
  const doc = getDoc();
  if (doc) {
    doc.draw = Object.assign({}, doc.draw, { scene: msg.scene || undefined, imagePrompt: msg.prompt || undefined, negativePrompt: msg.negative || undefined });
    doc.drawNegative = !!msg.takesNegative;
  }
  sceneArea.value = msg.scene || '';
  promptArea.value = msg.prompt || '';
  negativeArea.value = msg.negative || '';
  negativeArea.parentElement.classList.toggle('hidden', !msg.takesNegative);
}

/**
 * `isBusy()` says whether a turn (or a drawing) is running: the host would ignore the request.
 * `setSendHook` lets drawing mode take the composer's Send.
 */
export function initScene(isBusy: () => boolean, setSendHook: (fn: (text: string) => boolean) => void) {
  busy = isBusy;
  sceneArea = field({
    title: t('Scene'), key: 'scene', patch: 'drawSceneText', step: 'summary',
    hint: t('What the conversation looks like right now. The chat\'s model writes it when you draw; edit it freely.'),
    again: t('Describe the scene again from the conversation'),
  });
  promptArea = field({
    title: t('Image prompt'), key: 'imagePrompt', patch: 'drawImagePrompt', step: 'prompt',
    hint: t('What is sent to the image model. Edit it, or say below what to change.'),
    again: t('Write the prompt again from the scene'),
  });
  negativeArea = field({
    title: t('Negative prompt'), key: 'negativePrompt', patch: 'drawNegativePrompt', rows: 2,
    hint: t('What must not appear in the image. Empty = the usual one for this model.'),
  });
  negativeArea.parentElement.classList.add('hidden');
  drawBtn.addEventListener('click', () => setMode(!on));
  setSendHook((text) => {
    if (!on) return false;
    // With a drawing's prompt at hand, what was typed is a correction; otherwise it only draws.
    ask(text && promptArea.value.trim() ? 'revise' : 'draw', text);
    return true;
  });
}

/** The drawings of message `index`, each with its description and its own actions. */
export function renderScenes(scenes, index) {
  const wrap = document.createElement('div');
  wrap.className = 'msg-scenes';
  scenes.forEach((s, ordinal) => {
    const fig = document.createElement('figure');
    fig.className = 'scene';
    const img = document.createElement('img');
    setImageSrc(img, s.mime, s.data);
    img.alt = s.prompt || t('Scene');
    fig.appendChild(img);
    const cap = document.createElement('figcaption');
    const text = document.createElement('span');
    text.className = 'scene-prompt';
    text.textContent = s.prompt || '';
    if (s.model) text.dataset.tip = s.model;
    text.addEventListener('click', () => text.classList.toggle('open')); // show the whole description
    const acts = document.createElement('span');
    acts.className = 'scene-actions';
    if (s.prompt) {
      const copy = iconButton(ICONS.copy, t('Copy the description'), () => {
        void navigator.clipboard.writeText(s.prompt).then(() => {
          copy.innerHTML = ICONS.check;
          setTimeout(() => { copy.innerHTML = ICONS.copy; }, 1200);
        });
      });
      acts.appendChild(copy);
    }
    acts.appendChild(iconButton(ICONS.download, t('Save image'), () => vscode.postMessage({ type: 'saveImage', index, ordinal })));
    acts.appendChild(iconButton(ICONS.trash, t('Delete this drawing'), () => vscode.postMessage({ type: 'removeScene', index, ordinal })));
    cap.appendChild(text);
    cap.appendChild(acts);
    fig.appendChild(cap);
    wrap.appendChild(fig);
  });
  return wrap;
}
