// The Drawing panel (drawing-mode settings of this chat): which drawing model of the current backend
// draws, and the standing instructions for what the chat's model writes in drawing mode, as inline
// text plus .md layers (like the system prompt). The drawing itself is done from the composer's
// drawing box (../features/scene.ts).
import { t } from '../core/i18n.js';
import { vscode } from '../core/vscode.js';
import { $ } from '../core/dom.js';
import { getDoc } from '../ui/store.js';
import { updateSide } from '../chat/panels.js';
import { layerRow } from './promptLayers.js';
import { adaptPromptTo, syncDrawBox } from '../features/scene.js';

const panel = $('drawPanel');
const body = $('drawBody');
const btn = $('drawCfgBtn');

// The backend's image models, as last sent by the host. `provider` says which backend they are for.
let catalog: { provider?: string; label?: string; models?: any[]; error?: string; unsupported?: boolean } = {};
let filter = '';

const isOpen = () => !panel.classList.contains('hidden');
const chosen = (doc) => (doc && doc.draw && doc.draw.models && doc.draw.models[doc.provider]) || [];

function requestModels() {
  const doc = getDoc();
  if (!doc) return;
  catalog = { provider: doc.provider }; // loading
  // Name the backend: a change of backend made just now may not be written to the chat yet.
  vscode.postMessage({ type: 'loadDrawModels', provider: doc.provider });
}

export function openDraw() {
  panel.classList.remove('hidden');
  updateSide();
  renderDraw();
}

export function initDraw() {
  btn.addEventListener('click', () => {
    if (isOpen()) { panel.classList.add('hidden'); updateSide(); } else openDraw();
  });
  $('drawClose').addEventListener('click', () => { panel.classList.add('hidden'); updateSide(); });
}

/** The host's answer to `loadDrawModels`. */
export function onDrawModels(msg) {
  catalog = { provider: msg.provider, label: msg.label, models: msg.models, error: msg.error, unsupported: !!msg.unsupported };
  renderDraw();
}

/** Stores the chosen model (of the current backend) in the chat. */
function setModels(ids) {
  const doc = getDoc();
  if (!doc) return;
  const listed = catalog.models || [];
  const before = listed.find((m) => m.id === chosen(doc)[0]);
  const models = Object.assign({}, doc.draw && doc.draw.models);
  if (ids.length) models[doc.provider] = ids; else delete models[doc.provider];
  doc.draw = Object.assign({}, doc.draw, { models });
  // The drawing box shows a negative prompt only for a model that takes one.
  const picked = listed.find((m) => m.id === ids[0]);
  doc.drawNegative = !!(picked && picked.takesNegative);
  syncDrawBox();
  // From a model that reads sentences to one that reads keywords (or back), the prompt at hand would
  // be misread: the host chooses the model AND rewrites the prompt for it, in one step.
  const readsDifferently = !!(before && picked && before.promptStyle !== picked.promptStyle);
  if (!(readsDifferently && adaptPromptTo(ids[0]))) vscode.postMessage({ type: 'setConfig', patch: { drawModels: ids } });
  renderDraw();
}

const priceOf = (m) => (typeof m.priceUsd === 'number' ? '$' + m.priceUsd : '');
// How the description is written for the model, when it is not plain prose.
const styleOf = (m) => [m.promptStyle === 'tags' ? t('keyword prompt') : m.promptStyle === 'booru' ? t('tag prompt') : '', m.takesNegative ? t('negative prompt') : ''].filter(Boolean).join(' · ');

function modelRow(m, picked) {
  const row = document.createElement('label');
  row.className = 'draw-model' + (picked ? ' picked' : '');
  if (m.description) row.title = m.description;
  const cb = document.createElement('input');
  cb.type = 'radio'; cb.name = 'drawModel'; cb.checked = picked;
  cb.addEventListener('change', () => { if (cb.checked) setModels([m.id]); });
  const text = document.createElement('span');
  text.className = 'draw-model-text';
  const name = document.createElement('span');
  name.className = 'draw-model-name';
  name.textContent = m.name || m.id;
  const meta = document.createElement('span');
  meta.className = 'draw-model-meta';
  meta.textContent = [m.name ? m.id : '', priceOf(m), ...(m.tags || []), styleOf(m)].filter(Boolean).join(' · ');
  text.appendChild(name); text.appendChild(meta);
  row.appendChild(cb); row.appendChild(text);
  return row;
}

/** Venice blurs what it classifies as adult content unless asked not to. */
function unblurredRow(doc) {
  const row = document.createElement('label');
  row.className = 'draw-model draw-option';
  row.title = t('Venice blurs the drawings it classifies as adult content. On: ask for them unblurred. Off: the setting of your API key on Venice decides.');
  const cb = document.createElement('input');
  cb.type = 'checkbox'; cb.checked = !!(doc.draw && doc.draw.unblurred);
  cb.addEventListener('change', () => {
    doc.draw = Object.assign({}, doc.draw, { unblurred: cb.checked || undefined });
    vscode.postMessage({ type: 'setConfig', patch: { drawUnblurred: cb.checked } });
  });
  const text = document.createElement('span');
  text.className = 'draw-model-name';
  text.textContent = t('Unblurred adult content');
  row.appendChild(cb); row.appendChild(text);
  return row;
}

function modelsSection(doc) {
  const wrap = document.createElement('div');
  wrap.className = 'draw-section';
  const head = document.createElement('div');
  head.className = 'draw-head';
  const title = document.createElement('span');
  const ids = chosen(doc).slice(0, 1); // one model draws
  title.textContent = t('Drawing model') + (catalog.label ? ' — ' + catalog.label : '');
  const reload = document.createElement('button');
  reload.className = 'draw-reload';
  reload.textContent = '⟳';
  reload.title = t('Reload models');
  reload.addEventListener('click', () => { requestModels(); renderDraw(); });
  head.appendChild(title); head.appendChild(reload);
  wrap.appendChild(head);

  const note = (text, cls = '') => { const n = document.createElement('div'); n.className = 'draw-note ' + cls; n.textContent = text; wrap.appendChild(n); };
  if (catalog.unsupported) { note(t('Drawing the scene needs Venice or OpenRouter as the chat\'s backend.')); return wrap; }
  if (catalog.error) note(t('Could not list the drawing models:') + ' ' + catalog.error, 'error');
  else if (!catalog.models) note(t('Loading…'));
  else if (!catalog.models.length) note(t('This backend lists no drawing models.'));

  // The chosen one first (kept listed even when the backend no longer lists it), then the backend's
  // default, then the rest as listed.
  const listed = catalog.models || [];
  const byId = new Map(listed.map((m) => [m.id, m]));
  const rest = listed.filter((m) => !ids.includes(m.id))
    .sort((a, b) => Number((b.tags || []).includes('default')) - Number((a.tags || []).includes('default')));
  const all = [...ids.map((id) => byId.get(id) || { id }), ...rest];
  if (all.length > 8) {
    const search = document.createElement('input');
    search.type = 'text';
    search.className = 'sysglob-input draw-filter';
    search.placeholder = t('Filter models…');
    search.value = filter;
    search.addEventListener('input', () => {
      filter = search.value;
      const q = filter.trim().toLowerCase();
      for (const r of list.children as any) r.classList.toggle('hidden', !!q && !r.dataset.search.includes(q));
    });
    wrap.appendChild(search);
  }
  const list = document.createElement('div');
  list.className = 'draw-models';
  const q = filter.trim().toLowerCase();
  for (const m of all) {
    const row = modelRow(m, m.id === ids[0]);
    row.dataset.search = [m.id, m.name, ...(m.tags || [])].filter(Boolean).join(' ').toLowerCase();
    row.classList.toggle('hidden', !!q && !row.dataset.search.includes(q));
    list.appendChild(row);
  }
  if (all.length) wrap.appendChild(list);
  if (doc.provider === 'venice') wrap.appendChild(unblurredRow(doc));
  return wrap;
}

function promptSection(doc) {
  const wrap = document.createElement('div');
  wrap.className = 'draw-section';
  const head = document.createElement('div');
  head.className = 'draw-head';
  head.textContent = t('Standing instructions');
  wrap.appendChild(head);
  const hint = document.createElement('div');
  hint.className = 'draw-note';
  hint.textContent = t('Rules the chat\'s model follows every time it describes the scene or writes the image prompt: style, what to show, what to leave out. Empty = the built-in instructions.');
  wrap.appendChild(hint);

  const area = document.createElement('textarea');
  area.className = 'sys-area';
  area.spellcheck = true; area.lang = window.LangI18n.get();
  area.rows = 3; area.value = (doc.draw && doc.draw.prompt) || '';
  area.placeholder = t('Drawing instructions…');
  const autosize = () => { area.style.height = 'auto'; area.style.height = Math.min(area.scrollHeight, 320) + 'px'; };
  area.addEventListener('input', autosize);
  area.addEventListener('change', () => {
    doc.draw = Object.assign({}, doc.draw, { prompt: area.value.trim() ? area.value : undefined });
    vscode.postMessage({ type: 'setConfig', patch: { drawPrompt: area.value } });
  });
  requestAnimationFrame(autosize);
  wrap.appendChild(area);

  const addRow = document.createElement('div');
  addRow.className = 'sysglob';
  const add = document.createElement('button');
  add.textContent = '+ ' + t('Add .md files');
  add.title = t('Append one or more existing .md files as layers');
  add.addEventListener('click', () => vscode.postMessage({ type: 'pickSysPrompt', target: 'draw' }));
  addRow.appendChild(add);
  wrap.appendChild(addRow);

  const layers = (doc.draw && Array.isArray(doc.draw.promptFiles)) ? doc.draw.promptFiles : [];
  if (layers.length) {
    const missing = Array.isArray(doc.drawPromptMissing) ? doc.drawPromptMissing : [];
    const list = document.createElement('div');
    list.className = 'syslayers';
    layers.forEach((layer, i) => list.appendChild(layerRow(layer, i, layers.length, !!missing[i], 'draw')));
    wrap.appendChild(list);
  }
  return wrap;
}

/** Re-renders the panel from the doc (and the button's tooltip). Loads the model list when the panel
 *  is open and the list at hand is for another backend. */
export function renderDraw() {
  const doc = getDoc();
  if (!doc) return;
  const ids = chosen(doc).slice(0, 1);
  btn.title = t('Drawing settings') + (ids.length ? ': ' + ids[0] : '');
  if (!isOpen()) return;
  if (catalog.provider !== doc.provider) requestModels();
  // Keep what is being typed: a re-render while the prompt has the focus would drop it.
  const active = document.activeElement as HTMLElement | null;
  if (active && body.contains(active) && active.tagName === 'TEXTAREA') return;
  const refocus = !!(active && active.classList && active.classList.contains('draw-filter'));
  body.innerHTML = '';
  body.appendChild(modelsSection(doc));
  body.appendChild(promptSection(doc));
  if (refocus) (body.querySelector('.draw-filter') as HTMLElement | null)?.focus();
}
