/**
 * Dispatches messages from the extension host to the right feature module. The single window
 * 'message' listener lives in main.js and forwards each event here.
 */
import { $ } from '../core/dom.js';
import { getDoc, setDoc } from '../ui/store.js';
import { onFileResults } from '../features/autocomplete.js';
import { tts } from '../features/tts.js';
import { applySpellLang } from '../features/spell.js';
import { renderConfig } from '../panels/config.js';
import { renderStatus, renderModels, updateModelCtx, updateUsage, updateContextBar } from '../panels/models.js';
import {
  renderConversation, streamStart, streamReasoning, streamDelta, streamEnd, streamError,
  toolCall, toolResult,
} from '../chat/conversation.js';
import { setStreaming, setSummarizing, applyDocZoom } from '../chat/composer.js';
import { applyPanelState } from '../chat/panels.js';
import { notice, showDrawing, showSummarizing, hideSummarizing, showTtsProgress, hideTtsProgress } from '../ui/notifications.js';
import { onDrawModels, openDraw, renderDraw } from '../panels/draw.js';
import { showPrompt } from '../ui/prompt.js';
import { btwDelta, btwEnd, btwError } from '../features/btw.js';
import { onDrawState, syncDrawBox } from '../features/scene.js';

const providerSelect = $('providerSelect') as HTMLSelectElement;
const spellSelect = $('spellSelect') as HTMLSelectElement;
const configPanel = $('config');

// Applies a language: translates static HTML and re-renders dynamic content. `bundle` is the
// active language's translations (sent fresh on a live change so any locale works, not just es).
function applyLanguage(lang, bundle) {
  window.LangI18n.set(lang);
  if (bundle) window.LangI18n.setBundle(bundle);
  window.LangI18n.applyStatic(document);
  document.documentElement.lang = lang;
  if (getDoc()) { renderConfig(); renderConversation(); updateUsage(); updateContextBar(); }
  updateModelCtx(); // refresh capability/context tooltips + status
}

export function handleMessage(msg) {
  switch (msg.type) {
    case 'lang':
      applyLanguage(msg.lang, msg.bundle);
      break;
    case 'prompt':
      showPrompt(msg);
      break;
    case 'atFilesResult':
      onFileResults(msg.q, msg.files, msg.reqId);
      break;
    case 'spellWords':
      if (window.LangSpell) window.LangSpell.setWords(msg.words || []);
      break;
    case 'piperVoices':
      // Downloaded Piper voices: the chat selector only offers these (+ Custom).
      tts.downloadedVoices = new Set(msg.ids || []);
      if (getDoc() && !configPanel.classList.contains('hidden')) renderConfig();
      break;
    case 'chatterboxVoices':
      // Cloned Chatterbox voices available in the selector.
      tts.chatterboxVoices = Array.isArray(msg.voices) ? msg.voices : [];
      if (getDoc() && !configPanel.classList.contains('hidden')) renderConfig();
      break;
    case 'doc': {
      const doc = msg.doc;
      setDoc(doc);
      providerSelect.value = doc.provider;
      if (spellSelect) spellSelect.value = doc.spellLang || 'auto'; // per-chat spell-checker language
      applySpellLang();
      applyPanelState(doc); // restore the per-conversation Reasoning/Tools panel visibility
      applyDocZoom(doc);    // restore the per-conversation chat zoom
      renderDraw();         // the Drawing panel (model and instructions of this chat)
      syncDrawBox();        // drawing mode's scene and image prompt
      renderConfig();
      renderConversation();
      updateContextBar();
      updateUsage();
      break;
    }
    case 'status':
      renderStatus(msg.info, msg.state, msg.detail);
      break;
    case 'models': {
      // The host owns the backend choice and only sends the list of the one in effect (a superseded
      // listing is dropped there). If the view drifted from it — a change it sent was not applied —
      // snap back, instead of ignoring the list and sitting on "Loading…".
      const doc = getDoc();
      if (msg.provider && doc && msg.provider !== doc.provider) {
        doc.provider = msg.provider;
        providerSelect.value = msg.provider;
        renderConfig();
      }
      renderModels(msg.models, msg.current, msg.error);
      renderDraw(); // the backend in effect may have changed: its drawing models are others
      break;
    }
    case 'streamStart':
      streamStart();
      setStreaming(true);
      break;
    case 'streamReasoning':
      streamReasoning(msg.delta);
      break;
    case 'toolCall':
      toolCall(msg.name, msg.args);
      break;
    case 'toolResult':
      toolResult(msg.name, msg.content);
      break;
    case 'streamDelta':
      streamDelta(msg.delta);
      break;
    case 'streamEnd':
      streamEnd();
      setStreaming(false);
      break;
    case 'btwDelta':
      btwDelta(msg.id, msg.delta);
      break;
    case 'btwEnd':
      btwEnd(msg.id, msg.text, msg.notice);
      break;
    case 'btwError':
      btwError(msg.id, msg.message);
      break;
    case 'history': {
      // Authoritative history after send/delete/merge: re-render with indices and actions.
      const doc = getDoc();
      if (doc) {
        doc.messages = msg.messages; // doc.usage is unused: updateUsage() recalculates from messages
        if ('summary' in msg) doc.summary = msg.summary || undefined; // keep the summary in sync
      }
      renderConversation();
      updateContextBar();
      updateUsage();
      break;
    }
    case 'summarizing':
      setSummarizing(!!msg.active); // block sending for the duration
      if (msg.active) showSummarizing(msg.message); else hideSummarizing();
      break;
    case 'notice':
      notice(msg.message, false);
      break;
    case 'drawModels': // the backend's image models, for the Drawing panel
      onDrawModels(msg);
      break;
    case 'openDraw':
      openDraw();
      break;
    case 'drawState': // drawing mode: the scene and the image prompt as the host just wrote them
      onDrawState(msg);
      break;
    case 'drawStatus':
      // Drawing mode is running (its stage) or over (null). It locks the composer like a turn, so
      // Stop cancels it.
      showDrawing(msg.stage);
      setStreaming(!!msg.stage);
      break;
    case 'error':
      notice(msg.message, true);
      // Close the mid-stream turn so a late delta does not write into the old bubble.
      streamError();
      setStreaming(false);
      break;
    case 'ttsProgress':
      // Slow neural TTS (Chatterbox): show a fill bar while the audio is synthesised.
      if (msg.id === undefined || msg.id === tts.reqId) showTtsProgress(msg.pct, msg.text);
      break;
    case 'ttsAudio':
      hideTtsProgress(); // synthesis finished → about to play
      tts.playWav(msg.data, msg.id);
      break;
    case 'ttsDone':
      hideTtsProgress();
      break;
    case 'ttsError':
      hideTtsProgress();
      if (msg.id === undefined || msg.id === tts.reqId) { // ignore errors from stale requests
        tts.stop();
        notice(msg.message, true);
      }
      break;
  }
}
