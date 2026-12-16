/**
 * `/btw` side question: a card over the composer that shows the question and streams its answer.
 * The exchange is ephemeral — the host answers it from the conversation but never writes it to the
 * `.chat`, and dismissing the card (× / Esc) drops it. One card at a time; a new question replaces it.
 * It lives in its own host element (`#btw`), so a later send / notice clear does not wipe it.
 */
import { vscode } from '../core/vscode.js';
import { $, iconButton } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { ICONS } from '../core/icons.js';
import { renderRaw } from '../render/markdown.js';

interface BtwCard { id: number; scroll: HTMLElement; body: HTMLElement; status: HTMLElement; text: string; done: boolean; queued: boolean }

const hostEl = $('btw');
let seq = 0;
let cur: BtwCard | null = null;

/** Is a side-question card on screen? (The composer uses it to route Esc.) */
export function btwOpen(): boolean { return !!cur; }

/** Closes the card; if its answer is still streaming, tells the host to cancel it. */
export function dismissBtw(): void {
  if (!cur) return;
  if (!cur.done) vscode.postMessage({ type: 'btwStop' });
  cur = null;
  if (hostEl) { hostEl.innerHTML = ''; hostEl.classList.add('hidden'); }
}

function paint(card: BtwCard): void {
  card.queued = false;
  if (cur !== card) return;
  card.body.innerHTML = renderRaw(card.text);
  card.scroll.classList.toggle('hidden', !card.text);
  if (!card.done) card.scroll.scrollTop = card.scroll.scrollHeight; // follow the stream
}

/** Opens a card for `question` and asks the host to answer it. */
export function askBtw(question: string): void {
  if (!hostEl) return;
  dismissBtw(); // one at a time (also cancels a still-streaming previous answer)
  const id = ++seq;

  const card = document.createElement('div');
  card.className = 'btw-card';

  const head = document.createElement('div');
  head.className = 'btw-head';
  const tag = document.createElement('span');
  tag.className = 'btw-tag';
  tag.textContent = '/btw';
  const q = document.createElement('span');
  q.className = 'btw-question';
  q.textContent = question;
  q.title = question;
  const copyBtn = iconButton(ICONS.copy, t('Copy'), () => {
    if (!cur || cur.id !== id || !cur.text) return;
    vscode.postMessage({ type: 'copy', text: cur.text });
    copyBtn.innerHTML = ICONS.check;
    setTimeout(() => { copyBtn.innerHTML = ICONS.copy; }, 1200);
  });
  const closeBtn = document.createElement('button');
  closeBtn.className = 'banner-x';
  closeBtn.textContent = '×';
  closeBtn.dataset.tip = t('Dismiss') + ' (Esc)';
  closeBtn.setAttribute('aria-label', t('Dismiss'));
  closeBtn.addEventListener('click', dismissBtw);
  head.append(tag, q, copyBtn, closeBtn);

  // `.msg > .body` so the answer picks up the chat's Markdown styles (bubble chrome reset in CSS).
  const scroll = document.createElement('div');
  scroll.className = 'msg btw-msg';
  const body = document.createElement('div');
  body.className = 'body';
  scroll.appendChild(body);

  const status = document.createElement('div');
  status.className = 'btw-status';
  const spin = document.createElement('span');
  spin.className = 'banner-spin';
  const note = document.createElement('span');
  note.textContent = t('Side question — not saved to the conversation');
  status.append(spin, note);

  card.append(head, scroll, status);
  hostEl.appendChild(card);
  hostEl.classList.remove('hidden');
  scroll.classList.add('hidden'); // nothing streamed yet
  cur = { id, scroll, body, status, text: '', done: false, queued: false };
  vscode.postMessage({ type: 'btw', text: question, id });
}

/** A streamed chunk of the answer (stale ids — a dismissed/replaced card — are ignored). */
export function btwDelta(id: number, delta: string): void {
  const card = cur;
  if (!card || card.id !== id || card.done) return;
  card.text += delta || '';
  if (!card.queued) { card.queued = true; requestAnimationFrame(() => paint(card)); } // coalesce renders
}

function finish(card: BtwCard): void {
  card.done = true;
  const spin = card.status.querySelector('.banner-spin');
  if (spin) spin.remove();
}

/** The answer is complete: `text` is authoritative (it may have been trimmed by the loop guard). */
export function btwEnd(id: number, text: string, noticeText?: string): void {
  const card = cur;
  if (!card || card.id !== id) return;
  card.text = text || card.text;
  finish(card);
  paint(card);
  if (noticeText) {
    const warn = document.createElement('div');
    warn.className = 'btw-error';
    warn.textContent = noticeText;
    card.status.before(warn);
  }
}

/** The question failed: keep whatever streamed and show the error in the card. */
export function btwError(id: number, message: string): void {
  const card = cur;
  if (!card || card.id !== id) return;
  if (!message && !card.text) { dismissBtw(); return; } // nothing to show (the host already reported it)
  finish(card);
  paint(card);
  if (message) {
    const err = document.createElement('div');
    err.className = 'btw-error';
    err.textContent = message;
    card.status.before(err);
  }
}
