import * as vscode from 'vscode';
import { buildProvider, providerInfo, LLMProvider, ProviderId } from './providers';
import { tr } from './i18n';
import { errMsg } from './chatHelpers';
import { ChatDoc } from './chatDocument';
import { log } from './log';

export interface LoadModelsDeps {
  webview: vscode.Webview;
  getDoc: () => ChatDoc | null;
  writeDoc: (doc: ChatDoc, opts?: { save?: boolean; prune?: boolean }) => Promise<void>;
  sendStatus: (state: 'checking' | 'ok' | 'error', detail?: string) => void;
  modelContextsRef: { value: Record<string, number> };
  /** Image input per model id — only for models whose backend reports it (see ModelInfo.vision). */
  modelVisionRef: { value: Record<string, boolean> };
  /** True while a turn (or another doc-writing operation) is in flight: the model fallback is then not written. */
  isBusy?: () => boolean;
  /** Test seam; defaults to the real provider factory. */
  buildProvider?: (id: ProviderId) => Pick<LLMProvider, 'listModels'>;
}

/**
 * Fetches the provider model list, updates the model-context map, and posts status/models.
 * Latest wins: a listing that a newer call (or a backend change) has superseded is dropped, so a slow
 * or unreachable backend can never overwrite — or hold up — the list of the one the user moved to.
 */
export function makeLoadModels(deps: LoadModelsDeps): () => Promise<void> {
  const { webview, getDoc, writeDoc, sendStatus, modelContextsRef, modelVisionRef } = deps;
    let seq = 0;
    const loadModels = async (): Promise<void> => {
      const doc = getDoc();
      if (!doc) return;
      const provider = doc.provider;
      const mine = ++seq;
      const t0 = Date.now();
      const info = providerInfo(provider);
      sendStatus('checking');

      if (info.needsKey && !info.hasKey) {
        webview.postMessage({
          type: 'models',
          provider,
          models: [],
          current: '',
          error: `${tr('Missing the API key for')} ${info.label}. ${tr('Set it in the settings (🔧).')}`,
        });
        sendStatus('error', tr('missing API key'));
        log(`models: ${provider} not listed — no API key`);
        return;
      }
      log(`models: listing ${provider}…`);

      try {
        let models = await (deps.buildProvider ?? buildProvider)(provider).listModels();
        // Global OpenRouter vendor filter (prefix before '/').
        if (provider === 'openrouter') {
          const cfg = vscode.workspace.getConfiguration('jotflow');
          const vendors = cfg.get<string[]>('openrouter.vendors', []);
          if (vendors.length) {
            models = models.filter((m) => vendors.includes(m.id.split('/')[0]));
          }
          // Custom model ids the API doesn't list (new/preview). Always included, before the vendor list.
          const custom = cfg.get<string[]>('openrouter.customModels', []).map((s) => (s || '').trim()).filter(Boolean);
          const present = new Set(models.map((m) => m.id));
          for (const id of [...custom].reverse()) {
            if (!present.has(id)) { models.unshift({ id }); present.add(id); }
          }
        }
        // The doc as it is NOW (the listing may have taken seconds). Superseded → drop the result.
        const now = getDoc();
        if (mine !== seq || !now || now.provider !== provider) {
          log(`models: ${provider} list ignored after ${Date.now() - t0} ms (superseded)`);
          return;
        }
        modelContextsRef.value = {};
        for (const m of models) if (m.contextLength) modelContextsRef.value[m.id] = m.contextLength;
        modelVisionRef.value = {};
        for (const m of models) if (typeof m.vision === 'boolean') modelVisionRef.value[m.id] = m.vision;
        const ids = models.map((m) => m.id);
        let current = now.model;
        // The chat's model is not offered by this backend: fall back to the first one. Not written
        // while a turn is in flight (it would race the turn's own writes); the next listing does it.
        if ((!current || !ids.includes(current)) && ids.length > 0 && !deps.isBusy?.()) {
          current = ids[0];
          now.model = current;
          await writeDoc(now);
        }
        webview.postMessage({ type: 'models', provider, models, current });
        sendStatus('ok', `${models.length} ${tr(models.length === 1 ? 'model' : 'models')}`);
        log(`models: ${provider} listed ${models.length} in ${Date.now() - t0} ms`);
      } catch (err) {
        log(`models: ${provider} failed after ${Date.now() - t0} ms — ${errMsg(err)}`);
        if (mine !== seq) return; // a newer listing owns the view now
        webview.postMessage({ type: 'models', provider, models: [], current: '', error: errMsg(err) });
        sendStatus('error', tr('no connection'));
      }
    };
  return loadModels;
}
