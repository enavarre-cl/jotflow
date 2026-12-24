import * as vscode from 'vscode';
import { ChatMessage, ChatResult, TokenUsage, Attachment, LLMProvider } from './providers/types';
import { ChatDoc, repairTrailingToolChain, resolveGenerationParams } from './chatDocument';
import { buildProvider, ProviderId } from './providers';
import { LoopGuard, LoopHit } from './providers/loopGuard';
import { ToolHub } from './tools';
import { ToolImage, normalizeToolReturn, expandToolImages, NO_VISION_NOTE } from './toolImages';
import { adoptTextToolCalls } from './textToolCalls';
import { log } from './log';
import { estTokens, msgTokens, addUsage, errMsg, answerFromReasoning } from './chatHelpers';
import { tr } from './i18n';

/** Streamed channels watched by the loop guard (each with its own detector). */
type LoopChannel = 'answer' | 'thinking' | 'tool';
/** Shown (as a persistent banner) when the guard cuts a stream; English keys, translated via tr(). */
export const LOOP_NOTICE: Record<LoopChannel, string> = {
  answer: '⚠️ Response stopped: the model got stuck repeating itself. The repeated text was dropped.',
  thinking: '⚠️ Response stopped: the model got stuck repeating itself while thinking. The repeated text was dropped.',
  tool: '⚠️ Response stopped: the model got stuck repeating itself in a tool call.',
};

/** Shown when the backend reports that the model stopped because it ran out of output tokens. */
export const CUT_NOTICE = '⚠️ The response was cut off: the model reached its output limit. Raise "Max tokens" in the settings (🔧), or ask it to continue.';

/** Explicit dependencies for runInference — narrow, typed, no globals. */
export interface InferenceDeps {
  webview: vscode.Webview;
  toolHub: ToolHub;
  modelContexts: Record<string, number>;
  /** Image input per model id, ONLY where the backend reports it (absent = unknown → assumed able). */
  modelVision: Record<string, boolean>;
  /** Persists inline-data attachments to the `.attach` sidecar, returning their `{…,ref}` form. */
  storeAttachments: (atts: Attachment[]) => Promise<Attachment[]>;
  resolveSystemPrompt: (doc: ChatDoc) => string;
  ensureSummary: (doc: ChatDoc, history: ChatMessage[], upTo: number) => Promise<string>;
  resolveAttachment: (a: Attachment) => Attachment;
  getDoc: () => ChatDoc | null;
  writeDoc: (doc: ChatDoc, opts?: { save?: boolean; prune?: boolean }) => Promise<void>;
  sendHistory: () => void;
  abortRef: { current: AbortController | undefined };
  /** Provider factory — a seam for tests. Defaults to the real `buildProvider`. */
  buildProvider?: (provider: ProviderId) => LLMProvider;
}

/**
 * Maps a stored message to its wire form: role/content/media and, if present, the tool fields.
 * Thinking is OMITTED. Text attachments are inlined into the content; attachment refs are resolved
 * against the `.attach` sidecar. Shared by the chat turn and the `/btw` side question.
 */
export function toWireMessage(m: ChatMessage, resolveAttachment: (a: Attachment) => Attachment): ChatMessage {
  let content = m.content;
  const resolved = (m.attachments ?? []).map(resolveAttachment);
  const hasData = (a: Attachment): boolean => typeof a.data === 'string' && a.data.length > 0;
  // A `ref`-only attachment whose blob can't be resolved (e.g. the `.attach` sidecar was
  // deleted) arrives with no `data`. Sending it empty makes the provider reject the whole
  // request (400/502), and the broken message replays every turn — so drop it and leave the
  // model a note instead of an empty image.
  for (const a of resolved.filter((x) => !hasData(x))) content += `\n\n[Attachment unavailable: ${a.name}]`;
  const media = resolved.filter((a) => (a.kind === 'image' || a.kind === 'document') && hasData(a));
  for (const f of resolved.filter((a) => a.kind === 'text' && hasData(a))) {
    content += `\n\n[Attached file: ${f.name}]\n${f.data}`;
  }
  const wm: ChatMessage = { role: m.role, content };
  if (media.length) wm.attachments = media;
  if (m.toolCalls) wm.toolCalls = m.toolCalls;
  if (m.toolCallId) wm.toolCallId = m.toolCallId;
  if (m.toolName) wm.toolName = m.toolName;
  return wm;
}

/** Runs one chat turn: context trimming, the wire build, and the agentic tool loop. */
export async function runInference(
  doc: ChatDoc, context: ChatMessage[], allowTools: boolean, deps: InferenceDeps
): Promise<{ answer: string; thinking: string; failed: boolean; usage?: TokenUsage; images: { mime: string; data: string }[]; usedTools: boolean }> {
  const { webview, toolHub, modelContexts, resolveSystemPrompt, ensureSummary, resolveAttachment, getDoc, writeDoc, sendHistory, abortRef } = deps;
      // Can this model look at an image a tool returns? Only a KNOWN "no" withholds it (see toolImages).
      const canSee = deps.modelVision[doc.model] !== false;
      const buildLLM = deps.buildProvider ?? buildProvider; // seam: tests inject a fake provider
      // Copy + drop any trailing unfinished tool exchange (crash/reload recovery) so we never replay
      // an assistant tool_call without its tool reply → provider 400. On a normal send this is a no-op.
      let history = context.slice();
      repairTrailingToolChain(history);
      let summaryText = '';
      // Resolve ONCE: used both to budget the trimming below and as the system message sent. Must be
      // the effective prompt (file content included) or the budget under-counts and can overflow the window.
      const sysPrompt = resolveSystemPrompt(doc);

      const cmCfg = doc.params.contextMessages;
      const lastNActive = cmCfg.enabled && cmCfg.value > 0;
      if (lastNActive) {
        // PRIORITY: "last N messages" wins over the summary (which becomes stale as the chat advances).
        // The token budget (auto = 75% of the model window) also caps: the tighter cut wins
        // (to avoid blowing the window).
        const modelCtx = modelContexts[doc.model];
        const budget = modelCtx ? Math.floor(modelCtx * 0.75) : 16000;
        let acc = estTokens(sysPrompt);
        let start = history.length;
        for (let i = history.length - 1; i >= 0; i--) {
          if (history.length - i > cmCfg.value) break;            // cap: N messages
          const tk = msgTokens(history[i]);
          if (acc + tk > budget && start < history.length) break; // cap: token budget
          acc += tk;
          start = i;
        }
        history = history.slice(start);
      } else if (doc.params.autoSummary) {
        // TOKEN-based compaction against the real model window (auto = 75% of the window).
        const modelCtx = modelContexts[doc.model];
        const budget = modelCtx ? Math.floor(modelCtx * 0.75) : 16000;

        // Start from the existing summary: never resend what has already been summarised.
        let upTo = doc.summary ? doc.summary.upTo : 0;
        summaryText = doc.summary?.text ?? '';

        const fixed = estTokens(sysPrompt) + estTokens(summaryText);
        let total = fixed;
        for (let i = upTo; i < history.length; i++) total += msgTokens(history[i]);

        if (total > budget) {
          // Keeps recent messages that fit within ~half the budget.
          const keepBudget = Math.max(1, Math.floor(budget / 2));
          let acc = 0;
          let keepFrom = history.length;
          for (let i = history.length - 1; i >= upTo; i--) {
            const t = msgTokens(history[i]);
            if (acc + t > keepBudget && keepFrom < history.length) break;
            acc += t;
            keepFrom = i;
          }
          const targetUpTo = Math.max(upTo, keepFrom);
          if (targetUpTo > upTo) {
            try {
              summaryText = await ensureSummary(doc, history, targetUpTo);
              upTo = targetUpTo;
            } catch (err) {
              webview.postMessage({ type: 'notice', message: tr('⚠️ Could not summarize context: ') + errMsg(err) });
              summaryText = doc.summary?.text ?? '';
            }
          }
        }
        history = history.slice(upTo);
      }

      // After trimming, don't start with assistant/tool (would break function calling).
      while (history.length && (history[0].role === 'assistant' || history[0].role === 'tool')) {
        history = history.slice(1);
      }

      const wire: ChatMessage[] = [];
      if (sysPrompt.trim()) wire.push({ role: 'system', content: sysPrompt });
      if (summaryText) {
        wire.push({ role: 'system', content: `Summary of the previous conversation (compacted context):\n${summaryText}` });
      }
      // Role/content/media per message; images that tools returned earlier are re-delivered in a
      // `user` message after their tool results (a tool message itself is text-only on the wire).
      wire.push(...expandToolImages(history.map((m) => toWireMessage(m, resolveAttachment)), canSee));

      const params = resolveGenerationParams(doc.params);
      if (allowTools && doc.params.tools) {
        try {
          await toolHub.ensureStarted();
          const schemas = toolHub.schemas();
          if (schemas.length) params.tools = schemas;
          if (toolHub.mcpErrors().length) {
            webview.postMessage({ type: 'notice', message: tr('⚠️ Some MCP servers failed to start: ') + toolHub.mcpErrors().join('; ') });
          }
        } catch { /* toolHub start failed: continue without tools (graceful degradation) */ }
      }

      let answer = '';
      let thinking = '';
      let failed = false;
      let aborted = false;
      let usage: TokenUsage | undefined = undefined;
      let images: { mime: string; data: string }[] = [];
      let usedTools = false; // true once a tool call was persisted → the caller must close the chain
      let looped = false; // true once the loop guard cut a stream (the turn ends there)

      // Agentic loop: if the model requests tools, they are executed and fed back.
      // A single AbortController for the ENTIRE turn: so Stop also cuts between
      // iterations and before executing the next tool (not only during chat()).
      const ac = new AbortController();
      abortRef.current = ac;
      // Runaway-repetition guard (`la la la la…` until max_tokens): on by default, opt-out setting.
      const stopOnRepetition = vscode.workspace.getConfiguration('jotflow').get<boolean>('stopOnRepetition', true) !== false;
      // Max agentic tool-loop iterations (configurable). 0 = unlimited: the loop still ends when the
      // model stops requesting tools or the user presses Stop (the AbortController breaks it).
      const cfgIters = vscode.workspace.getConfiguration('jotflow').get<number>('tools.maxIterations', 8);
      const MAX_ITERS = Number.isFinite(cfgIters) && cfgIters >= 0 ? Math.floor(cfgIters) : 8;
      const HARD_ITER_CAP = 100; // backstop even when the user sets 0 (unlimited): a model stuck in a
      for (let iter = 0; (MAX_ITERS === 0 || iter < MAX_ITERS) && iter < HARD_ITER_CAP; iter++) { // tool loop won't run away on cost
        if (ac.signal.aborted) { aborted = true; break; }
        const id = `m_${Date.now().toString(36)}_${iter}`;
        webview.postMessage({ type: 'streamStart', id });
        let res: ChatResult = { answer: '', thinking: '' };
        // What this call has streamed so far: adopted as the answer when the stream is cut short
        // (Stop, or the loop guard) so a partial response is kept instead of vanishing.
        let partialAnswer = '';
        let partialThinking = '';
        // Per-call controller chained to the turn's: the loop guard cuts ONE stream through it,
        // while the turn-level `ac` keeps meaning "the user pressed Stop".
        const callAc = new AbortController();
        const onTurnAbort = (): void => callAc.abort();
        ac.signal.addEventListener('abort', onTurnAbort, { once: true });
        let loop: { channel: LoopChannel; hit: LoopHit } | undefined;
        const guards = stopOnRepetition
          ? { answer: new LoopGuard(), thinking: new LoopGuard(), tool: new LoopGuard() } : undefined;
        const watch = (channel: LoopChannel, text: string): void => {
          const hit = guards?.[channel].push(text);
          if (hit && !loop) { loop = { channel, hit }; callAc.abort(); }
        };
        try {
          res = await buildLLM(doc.provider).chat(doc.model, wire, params, {
            signal: callAc.signal,
            onDelta: (delta) => {
              if (loop) return; // the guard already cut this stream: drop the chunk in flight
              partialAnswer += delta;
              webview.postMessage({ type: 'streamDelta', id, delta });
              watch('answer', delta);
            },
            onReasoning: (delta) => {
              if (loop) return;
              partialThinking += delta;
              webview.postMessage({ type: 'streamReasoning', id, delta });
              watch('thinking', delta);
            },
            onToolDelta: (delta) => { if (!loop) watch('tool', delta); },
          });
        } catch (err) {
          if (ac.signal.aborted) aborted = true;
          else if (!loop) { webview.postMessage({ type: 'error', message: errMsg(err) }); failed = true; }
        } finally {
          ac.signal.removeEventListener('abort', onTurnAbort);
        }
        webview.postMessage({ type: 'streamEnd', id });
        if (res.usage) usage = addUsage(usage, res.usage);
        if (res.images?.length) images = images.concat(res.images);
        if (loop) {
          // Cut by the loop guard: keep what came before the degenerate run and drop the run itself
          // (fed back next turn it would only make the model loop again). The turn ends here — a
          // model in this state can't be trusted with tool calls either.
          looped = true;
          const { channel, hit } = loop;
          const cut = (text: string, c: LoopChannel): string => (c === channel ? text.slice(0, hit.start).trimEnd() : text);
          answer = cut(partialAnswer, 'answer');
          thinking = cut(partialThinking, 'thinking');
          webview.postMessage({ type: 'error', message: tr(LOOP_NOTICE[channel]) });
          break;
        }
        if (aborted) {
          // Stop keeps what was streamed so far (it used to vanish as if the turn had never run).
          answer = partialAnswer;
          thinking = partialThinking;
          break;
        }
        if (failed) break;
        // A tool call the backend passed along as text instead of as a structured call (it would
        // otherwise end the turn with the markup as the reply): run it like any other.
        const adopted = adoptTextToolCalls(res, params.tools, id);
        if (adopted) log(`chat: ${doc.model} sent ${adopted} tool call(s) as text (the backend did not convert them): running them`);
        answer = res.answer;
        thinking = res.thinking;
        // Diagnostics only (sizes, never content): which channel the model's output arrived on.
        log(`chat: ${doc.model} finish=${res.finishReason ?? '?'} answer=${answer.length} reasoning=${thinking.length} tools=${res.toolCalls?.length ?? 0}${res.diag ? ' | ' + res.diag : ''}`);
        if (!res.toolCalls || !res.toolCalls.length) {
          // The whole reply came on the reasoning channel: it is the answer (see answerFromReasoning).
          const out = { content: answer, thinking, attachments: res.images };
          answerFromReasoning(out);
          answer = out.content;
          thinking = out.thinking ?? '';
          if (res.finishReason === 'length') webview.postMessage({ type: 'error', message: tr(CUT_NOTICE) });
          break;
        }

        // The model requested tools: persist the call, execute, and feed back.
        usedTools = true;
        const callMsg: ChatMessage = { role: 'assistant', content: res.answer, toolCalls: res.toolCalls };
        if (res.thinking) callMsg.thinking = res.thinking;
        wire.push(callMsg);
        const fresh = getDoc();
        fresh?.messages.push(callMsg);

        // Run the requested tools CONCURRENTLY: the model asked for them in a single turn without
        // seeing intermediate results, so they're independent and can't rely on intra-turn ordering.
        // Results are collected in request order to keep tool_result ↔ tool_call pairing intact.
        const toolResults = await Promise.all(res.toolCalls.map(async (tc): Promise<{ tc: typeof tc; out: string; images: ToolImage[] }> => {
          let args: Record<string, unknown> = {};
          let parseError = false;
          try { args = JSON.parse(tc.arguments || '{}'); } catch { parseError = true; }
          webview.postMessage({ type: 'toolCall', name: tc.name, args: tc.arguments || '' });
          let out: string;
          let images: ToolImage[] = [];
          if (parseError) {
            // Tell the model its arguments were invalid JSON so it can retry, instead of silently
            // running the tool with {} (which masks the real problem).
            out = `Error: tool arguments were not valid JSON: ${(tc.arguments || '').slice(0, 200)}`;
          } else {
            try {
              ({ text: out, images } = normalizeToolReturn(await toolHub.call(tc.name, args, ac.signal))); // Stop cancels in-flight tools too
            } catch (e) {
              out = 'Error: ' + (errMsg(e));
            }
          }
          // A model known to lack image input never gets the image (the backend would reject the
          // request, now and on every later turn): the tool result says so instead.
          if (images.length && !canSee) { images = []; out += NO_VISION_NOTE; }
          webview.postMessage({ type: 'toolResult', name: tc.name, content: out });
          return { tc, out, images };
        }));
        // Images a tool returned ride as attachments of its tool message: inline on this turn's wire,
        // as `.attach` refs in the doc. `expandToolImages` then hands them to the model in a `user`
        // message after the whole batch (tool results must stay contiguous).
        const batch: ChatMessage[] = [];
        for (const { tc, out, images } of toolResults) {
          const toolMsg: ChatMessage = { role: 'tool', content: out, toolCallId: tc.id, toolName: tc.name };
          const wireMsg: ChatMessage = { ...toolMsg };
          if (images.length) {
            wireMsg.attachments = images.map((im): Attachment => ({ kind: 'image', name: im.name, mime: im.mime, data: im.data }));
            if (fresh) toolMsg.attachments = await deps.storeAttachments(wireMsg.attachments);
          }
          batch.push(wireMsg);
          fresh?.messages.push(toolMsg);
        }
        wire.push(...expandToolImages(batch, canSee));
        if (ac.signal.aborted) aborted = true; // a Stop during the concurrent batch cancels the turn
        // If the turn was aborted mid tool-loop, drop the dangling assistant(toolCalls) + any partial
        // tool replies before persisting: the model never produced its answer, so writing that chain
        // would leave a broken turn on disk (an assistant with toolCalls missing their tool results).
        if (aborted && fresh) repairTrailingToolChain(fresh.messages);
        // Intermediate write in the tool-loop: no save() or prune (done once at the end of the turn).
        if (fresh) await writeDoc(fresh, { save: false, prune: false });
        sendHistory();
        if (aborted) break;
        // next iteration: the model sees the results
      }
      if (abortRef.current === ac) abortRef.current = undefined; // release the turn's controller

      if (!failed && !answer && !thinking && !images.length && !aborted && !looped) {
        webview.postMessage({
          type: 'error',
          message: tr('The model returned no content. Try another model; on OpenRouter, check the key\'s credits/limits.'),
        });
      }
      return { answer, thinking, failed, usage, images, usedTools };
}
