import * as vscode from 'vscode';
import { ChatMessage, Attachment, LLMProvider } from './providers/types';
import { ChatDoc, resolveGenerationParams } from './chatDocument';
import { buildProvider, ProviderId } from './providers';
import { LoopGuard, LoopHit } from './providers/loopGuard';
import { toWireMessage, LOOP_NOTICE } from './inference';
import { NO_VISION_NOTE } from './toolImages';
import { estTokens, msgTokens, errMsg } from './chatHelpers';
import { tr } from './i18n';

/**
 * `/btw` — a side question about the conversation. It is answered from the conversation as it stands
 * (system prompt + summary + history), with NO tools, in a single reply, and it is EPHEMERAL: nothing
 * is written to the `.chat`, so it never becomes part of the context of later turns. It runs on its
 * own AbortController and outside the turn's busy lock, so it can be asked while a turn is streaming.
 */

/** Wraps the question so the model answers it instead of carrying on with the main task. */
export function btwPrompt(question: string): string {
  return '[Side question — "by the way"]\n' +
    'The user is asking a quick side question about the conversation so far. Answer it directly and ' +
    'concisely, in a single reply, in the language of the question. You have no tools here: answer ' +
    'only from what is already in this conversation and from your own knowledge, and say so if that ' +
    'is not enough. Do not continue or redo the main task, and do not answer any earlier message that ' +
    'is still waiting for a reply — only the question below.\n\n' +
    'Question: ' + question;
}

export interface BtwWireOpts {
  /** The effective system prompt (inline base + enabled layers). */
  sysPrompt: string;
  /** The model's context window in tokens, when the backend reports it. */
  modelCtx?: number;
  resolveAttachment: (a: Attachment) => Attachment;
  /** False when the model is known to lack image input: images a tool returned are then left out. */
  canSee?: boolean;
}

/**
 * Builds the wire for a side question (pure). Mirrors the turn's context selection — "last N
 * messages", or the existing summary + what follows it — but never summarizes (that would write the
 * doc): when the context is over budget the oldest messages are dropped instead.
 *
 * Tool exchanges are FLATTENED to text, since the request carries no tool schemas (several backends
 * reject tool-call blocks without them) and consecutive same-role messages are merged — a question
 * asked mid-turn follows the user message that is still being answered.
 */
export function buildBtwWire(doc: ChatDoc, question: string, o: BtwWireOpts): ChatMessage[] {
  return buildSideWire(doc, btwPrompt(question), o);
}

/**
 * The same wire for ANY one-off request about the conversation (`instruction` is its last, `user`
 * message): the side question above, and the scene description of «Draw the scene».
 */
export function buildSideWire(doc: ChatDoc, instruction: string, o: BtwWireOpts): ChatMessage[] {
  let history = doc.messages.slice();
  let summaryText = '';
  let trim = false;
  const cm = doc.params.contextMessages;
  if (cm.enabled && cm.value > 0) {
    history = history.slice(-cm.value);
    trim = true;
  } else if (doc.params.autoSummary) {
    if (doc.summary) { summaryText = doc.summary.text; history = history.slice(doc.summary.upTo); }
    trim = true;
  }
  if (trim) {
    // Same budget as a turn (75% of the model window): keep the newest messages that fit.
    const budget = o.modelCtx ? Math.floor(o.modelCtx * 0.75) : 16000;
    let acc = estTokens(o.sysPrompt) + estTokens(summaryText) + estTokens(instruction);
    let start = history.length;
    for (let i = history.length - 1; i >= 0; i--) {
      const tk = msgTokens(history[i]);
      if (acc + tk > budget && start < history.length) break;
      acc += tk;
      start = i;
    }
    history = history.slice(start);
  }
  // After trimming, don't start mid-exchange (an assistant/tool message without its question).
  while (history.length && (history[0].role === 'assistant' || history[0].role === 'tool')) history = history.slice(1);

  const flat: ChatMessage[] = [];
  const push = (m: ChatMessage): void => {
    if (!m.content && !m.attachments?.length) return;
    const last = flat[flat.length - 1];
    if (last && last.role === m.role) {
      last.content = [last.content, m.content].filter(Boolean).join('\n\n');
      if (m.attachments?.length) last.attachments = [...(last.attachments ?? []), ...m.attachments];
    } else {
      flat.push(m);
    }
  };
  for (const m of history) {
    const wm = toWireMessage(m, o.resolveAttachment);
    if (m.role === 'tool') {
      // Flattened to a `user` message, which CAN carry the images the tool returned.
      const imgs = wm.attachments ?? [];
      const seen = imgs.length && o.canSee !== false;
      const flatTool: ChatMessage = { role: 'user', content: `[Tool result: ${m.toolName || 'tool'}]\n${wm.content}${imgs.length && !seen ? NO_VISION_NOTE : ''}` };
      if (seen) flatTool.attachments = imgs;
      push(flatTool);
      continue;
    }
    const calls = (wm.toolCalls ?? []).map((tc) => `[Tool call: ${tc.name}(${tc.arguments || ''})]`);
    const out: ChatMessage = { role: wm.role, content: [wm.content, ...calls].filter(Boolean).join('\n\n') };
    if (wm.attachments?.length) out.attachments = wm.attachments;
    push(out);
  }
  push({ role: 'user', content: instruction });

  const wire: ChatMessage[] = [];
  if (o.sysPrompt.trim()) wire.push({ role: 'system', content: o.sysPrompt });
  if (summaryText) wire.push({ role: 'system', content: `Summary of the previous conversation (compacted context):\n${summaryText}` });
  wire.push(...flat);
  return wire;
}

/** Explicit dependencies — note there is no `writeDoc`: a side question cannot persist anything. */
export interface BtwDeps {
  webview: vscode.Webview;
  getDoc: () => ChatDoc | null;
  modelContexts: () => Record<string, number>;
  /** Image input per model id, where the backend reports it (absent = unknown → assumed able). */
  modelVision?: () => Record<string, boolean>;
  resolveSystemPrompt: (doc: ChatDoc) => string;
  resolveAttachment: (a: Attachment) => Attachment;
  /** Provider factory — a seam for tests. Defaults to the real `buildProvider`. */
  buildProvider?: (provider: ProviderId) => LLMProvider;
}

/** The side-question runner of one chat: at most one question in flight (a new one replaces it). */
export function makeBtw(deps: BtwDeps) {
  const { webview, getDoc, modelContexts, resolveSystemPrompt, resolveAttachment } = deps;
  const buildLLM = deps.buildProvider ?? buildProvider;
  let current: AbortController | undefined;

  /** Cancels the question in flight (the card was dismissed, or the chat closed). */
  const stopBtw = (): void => { current?.abort(); current = undefined; };

  /** Answers `text` as a side question, streaming `btwDelta` and closing with `btwEnd`/`btwError`. */
  const handleBtw = async (text: string, id: number): Promise<void> => {
    const question = (text ?? '').trim();
    if (!question) return;
    stopBtw(); // one at a time: a new question replaces the one in flight
    const post = (m: Record<string, unknown>): void => { void webview.postMessage({ ...m, id }); };
    const doc = getDoc();
    if (!doc) { post({ type: 'btwError', message: '' }); return; } // getDoc already surfaced the parse error
    if (!doc.model) {
      post({ type: 'btwError', message: tr('No model selected. Make sure the backend is active and press ⟳.') });
      return;
    }
    const wire = buildBtwWire(doc, question, {
      sysPrompt: resolveSystemPrompt(doc), modelCtx: modelContexts()[doc.model], resolveAttachment,
      canSee: deps.modelVision?.()[doc.model] !== false,
    });
    const params = resolveGenerationParams(doc.params); // the chat's sampling, but never any tools

    const ac = new AbortController();
    current = ac;
    const guardOn = vscode.workspace.getConfiguration('jotflow').get<boolean>('stopOnRepetition', true) !== false;
    const guard = guardOn ? new LoopGuard() : undefined;
    let loop: LoopHit | undefined;
    let partial = '';
    let reasoning = '';
    let answer = '';
    try {
      const res = await buildLLM(doc.provider).chat(doc.model, wire, params, {
        signal: ac.signal,
        onDelta: (delta) => {
          if (loop) return; // the guard already cut this stream: drop the chunk in flight
          partial += delta;
          post({ type: 'btwDelta', delta });
          const hit = guard?.push(delta);
          if (hit) { loop = hit; ac.abort(); }
        },
        onReasoning: (delta) => { reasoning += delta; },
      });
      answer = res.answer || partial || res.thinking || reasoning; // some reasoning models answer only in thinking
    } catch (err) {
      if (!loop) {
        // A dismissed/replaced question is not an error: its card is already gone.
        if (!ac.signal.aborted) post({ type: 'btwError', message: errMsg(err) });
        if (current === ac) current = undefined;
        return;
      }
    }
    if (current === ac) current = undefined;
    if (loop) {
      // Cut by the loop guard: keep what came before the degenerate run.
      post({ type: 'btwEnd', text: partial.slice(0, loop.start).trimEnd(), notice: tr(LOOP_NOTICE.answer) });
    } else if (!answer.trim()) {
      post({ type: 'btwError', message: tr('The model returned no content. Try another model; on OpenRouter, check the key\'s credits/limits.') });
    } else {
      post({ type: 'btwEnd', text: answer });
    }
  };

  return { handleBtw, stopBtw };
}
