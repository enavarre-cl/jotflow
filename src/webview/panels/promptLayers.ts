// One row of a prompt's .md layer list — shared by the system prompt (Settings panel) and the drawing
// prompt (Drawing panel, `target: 'draw'`). Every action posts a message; the host rewrites the list
// and pushes the doc back, which re-renders the panel.
import { t } from '../core/i18n.js';
import { vscode } from '../core/vscode.js';

// [☑ enabled] 📄 name … [↑] [↓] [Open] [✕] (red when the file can't be found)
export function layerRow(layer, i, count, missing, target?: string) {
  const post = (type, extra = {}) => vscode.postMessage({ type, index: i, ...extra, ...(target ? { target } : {}) });
  const enabled = layer.enabled !== false;
  const row = document.createElement('div');
  row.className = 'syslayer' + (enabled ? '' : ' disabled') + (missing ? ' missing' : '');

  const cb = document.createElement('input');
  cb.type = 'checkbox'; cb.checked = enabled;
  cb.title = t('Include this layer in the prompt');
  cb.addEventListener('change', () => post('toggleSysPrompt', { enabled: cb.checked }));

  // Name = a fixed 📄 + the path. The path truncates from the START (CSS `direction: rtl`), so the
  // END — the part that actually differs between layers, plus the extension — is always visible.
  const name = document.createElement('span');
  name.className = 'syslayer-name';
  name.title = missing ? t('File not found — it will be skipped') + ': ' + layer.path : layer.path;
  const ico = document.createElement('span');
  ico.className = 'syslayer-ico';
  ico.textContent = missing ? '⚠️' : '📄';
  const pathEl = document.createElement('span');
  pathEl.className = 'syslayer-path';
  pathEl.textContent = layer.path;
  name.appendChild(ico); name.appendChild(pathEl);

  // Actions live in their own box, revealed on hover/focus so the name owns the full width at rest.
  const actions = document.createElement('span');
  actions.className = 'syslayer-actions';
  actions.appendChild(layerBtn('↑', t('Move up'), i > 0, () => post('moveSysPrompt', { to: i - 1 })));
  actions.appendChild(layerBtn('↓', t('Move down'), i < count - 1, () => post('moveSysPrompt', { to: i + 1 })));
  actions.appendChild(layerBtn(t('Open'), t('Open the .md file'), true, () => post('openSysPrompt')));
  actions.appendChild(layerBtn('✕', t('Remove layer'), true, () => post('removeSysPrompt')));

  row.appendChild(cb); row.appendChild(name); row.appendChild(actions);
  return row;
}

function layerBtn(label, title, enabled, onClick) {
  const b = document.createElement('button');
  b.textContent = label; b.title = title;
  b.disabled = !enabled;
  if (enabled) b.addEventListener('click', onClick);
  return b;
}
