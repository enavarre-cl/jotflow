import * as vscode from 'vscode';
import { Attachment, ChatMessage, ImageModelInfo, LLMProvider, SceneImage } from './providers/types';
import { ChatDoc, resolveGenerationParams } from './chatDocument';
import { buildProvider, isProviderId, providerInfo, ProviderId } from './providers';
import { LoopGuard } from './providers/loopGuard';
import { buildSideWire } from './btw';
import { drawStyle, PromptStyle } from './drawStyles';
import { adaptRequest, cleanScenePrompt, PROMPT_WRITER, promptRequest, reviseRequest, SCENE_SUMMARY_CHARS, sceneRequest, splitPrompt } from './sceneRequests';
import { errMsg, isHiddenToolMsg } from './chatHelpers';
import { log } from './log';
import { tr } from './i18n';

/**
 * Drawing mode. The chat's model writes two things and an image model draws the second:
 *
 *  - the SCENE: what the conversation looks like right now, in plain prose (`doc.draw.scene`);
 *  - the IMAGE PROMPT: that scene put the way the chosen image model reads (`doc.draw.imagePrompt`,
 *    see drawStyles.ts) — and, for a model that takes one, the NEGATIVE PROMPT: what must not be
 *    drawn (`doc.draw.negativePrompt`).
 *
 * Both are kept in the chat and shown in the composer's drawing box, where the user edits them, has
 * either written again, and — once there is a drawing — says what came out wrong: the model then
 * sees the drawing, the scene, the prompt it was made from and that correction, reasons about it,
 * and rewrites the prompt. Drawings are kept on the last message (`scenes`), in the `.attach`
 * sidecar, and are never sent to the model as part of the conversation. One image model draws (the
 * first chosen for the backend): a correction is about one drawing.
 */

/** What the drawing box asks for. `draw`: draw the prompt, writing first whatever is missing.
 *  `adapt`: the drawing model changed — rewrite the prompt if the new one reads differently. */
export type DrawStep = 'draw' | 'summary' | 'prompt' | 'revise' | 'adapt';
export interface DrawAsk {
  step?: string;
  /** The scene and the prompt as the drawing box shows them now (they may have just been edited). */
  scene?: string;
  prompt?: string;
  negative?: string;
  /** `revise`: what to change in the last drawing. */
  instruction?: string;
  /** `adapt`: the drawing model just chosen for the chat's backend. */
  model?: string;
}

export interface SceneDeps {
  webview: vscode.Webview;
  getDoc: () => ChatDoc | null;
  writeDoc: (doc: ChatDoc) => Promise<void>;
  sendHistory: () => void;
  modelContexts: () => Record<string, number>;
  modelVision: () => Record<string, boolean>;
  resolveSystemPrompt: (doc: ChatDoc) => string;
  /** The chat's drawing prompt (inline text + .md layers) and the layers that could not be read. */
  readDrawPrompt: (doc: ChatDoc) => { text: string; failures: string[] };
  resolveAttachment: (a: Attachment) => Attachment;
  storeAttachments: (atts: Attachment[]) => Promise<Attachment[]>;
  /** The turn's Stop: while a scene is being drawn it cancels the drawing. */
  abortRef: { current: AbortController | undefined };
  /** Seam for tests. Default: the real provider factory. */
  buildProvider?: (provider: ProviderId) => LLMProvider;
}

export function makeScene(deps: SceneDeps) {
  const { webview, getDoc, writeDoc, sendHistory } = deps;
  const buildLLM = deps.buildProvider ?? buildProvider;
  const notice = (message: string): void => { void webview.postMessage({ type: 'notice', message }); };
  const status = (stage: 'describe' | 'prompt' | 'revise' | 'adapt' | 'draw' | null): void => { void webview.postMessage({ type: 'drawStatus', stage }); };

  /** The backend of a chat when it can draw. */
  const drawer = (provider: ProviderId): LLMProvider | undefined => {
    const llm = buildLLM(provider);
    return llm.generateImage && llm.listImageModels ? llm : undefined;
  };

  // The image models of a backend, as last listed: what each model's prompt is shaped by.
  let catalog: { provider: ProviderId; models: ImageModelInfo[] } | undefined;
  const catalogOf = async (llm: LLMProvider, provider: ProviderId): Promise<ImageModelInfo[]> => {
    if (catalog?.provider === provider) return catalog.models;
    try {
      const models = await llm.listImageModels?.() ?? [];
      catalog = { provider, models };
      return models;
    } catch (e) {
      log(`draw: could not list the image models (${errMsg(e)}); writing for them by name alone`);
      return []; // the family is still told from the id; only the model's own limit is unknown
    }
  };

  /** Sends the Drawing panel the image models of the chat's backend (or why there are none). */
  const loadDrawModels = async (wanted?: string): Promise<void> => {
    const doc = getDoc();
    if (!doc) return;
    const provider = isProviderId(wanted) ? wanted : doc.provider;
    const post = (extra: { models?: (ImageModelInfo & { promptStyle: string; takesNegative: boolean })[]; error?: string; unsupported?: boolean }): void => {
      void webview.postMessage({ type: 'drawModels', provider, label: providerInfo(provider).label, ...extra });
    };
    try {
      const llm = drawer(provider);
      if (!llm?.listImageModels) { post({ unsupported: true }); return; }
      const models = await llm.listImageModels();
      catalog = { provider, models };
      // `promptStyle`: how the description will be written for it (shown next to the model).
      post({ models: models.map((m) => { const style = drawStyle(m); return { ...m, promptStyle: style.key, takesNegative: !!style.negative }; }) });
    } catch (e) {
      post({ error: errMsg(e) });
    }
  };

  /** Runs one request of the drawing box (see DrawStep) under the turn's lock and Stop. */
  const handleDraw = async (ask: DrawAsk = {}): Promise<void> => {
    const doc = getDoc();
    if (!doc) return;
    let llm: LLMProvider | undefined;
    try { llm = drawer(doc.provider); } catch (e) { notice(errMsg(e)); return; }
    if (!llm?.generateImage) { notice(tr('Drawing the scene needs Venice or OpenRouter as the chat\'s backend.')); return; }
    const chat = llm.chat.bind(llm);
    const draw = llm.generateImage.bind(llm);
    const lister = llm;
    if (!doc.model) { notice(tr('No model selected. Make sure the backend is active and press ⟳.')); return; }
    const target = [...doc.messages].reverse().find((m) => !isHiddenToolMsg(m));
    if (!target) { notice(tr('There is nothing to draw yet: the conversation is empty.')); return; }
    // `adapt` also chooses the model: the change and the rewrite it needs are one request.
    const chosen = ask.step === 'adapt' && typeof ask.model === 'string' && ask.model ? ask.model : undefined;
    const model = chosen ?? doc.draw?.models?.[doc.provider]?.[0];
    if (!model) {
      notice(tr('Choose a drawing model first.'));
      void webview.postMessage({ type: 'openDraw' }); // the Drawing panel, where it is chosen
      return;
    }
    const own = deps.readDrawPrompt(doc);
    if (own.failures.length) notice(`${tr('Some drawing-prompt files were skipped (missing, empty, or outside the workspace):')} ${own.failures.join(', ')}`);

    // What the box shows wins over what was saved: it may have been edited a moment ago.
    const state = {
      scene: (typeof ask.scene === 'string' ? ask.scene : doc.draw?.scene ?? '').trim(),
      prompt: (typeof ask.prompt === 'string' ? ask.prompt : doc.draw?.imagePrompt ?? '').trim(),
      negative: (typeof ask.negative === 'string' ? ask.negative : doc.draw?.negativePrompt ?? '').trim(),
      style: doc.draw?.imagePromptStyle as PromptStyle | undefined, // what kind of model the prompt was written for
    };
    const instruction = (ask.instruction ?? '').trim();
    const wanted: DrawStep = ask.step === 'summary' || ask.step === 'prompt' || ask.step === 'revise' || ask.step === 'adapt' ? ask.step : 'draw';
    const step: DrawStep = wanted === 'revise' && !(instruction && state.prompt) ? 'draw' : wanted; // nothing to correct yet
    // Applied to the doc as it stands when it is written (`getDoc` reads it anew each time).
    const keep = (d: ChatDoc): void => { d.draw = { ...d.draw, ...(chosen ? { models: { ...d.draw?.models, [d.provider]: [chosen] } } : {}), scene: state.scene || undefined, imagePrompt: state.prompt || undefined, negativePrompt: state.negative || undefined, imagePromptStyle: state.prompt ? state.style : undefined }; };
    let takesNegative = false; // both known once the model's family is
    let styleKey: PromptStyle | undefined;
    /** Saves the scene and the prompts in the chat and shows them in the drawing box. */
    const save = async (): Promise<void> => {
      const fresh = getDoc();
      if (fresh) { keep(fresh); await writeDoc(fresh); }
      void webview.postMessage({ type: 'drawState', scene: state.scene, prompt: state.prompt, negative: state.negative, takesNegative });
    };

    const ac = new AbortController();
    deps.abortRef.current = ac;

    /** One answer of the chat's model, as it wrote it. */
    const write = async (wire: ChatMessage[], thinking = false): Promise<string> => {
      const guard = new LoopGuard();
      const callAc = new AbortController(); // lets the loop guard cut this call only
      const onStop = (): void => callAc.abort();
      ac.signal.addEventListener('abort', onStop, { once: true });
      let partial = '';
      let reasoning = '';
      let looped = false;
      let text = '';
      try {
        const params = { ...resolveGenerationParams(doc.params), ...(thinking ? { thinking: true } : {}) };
        const res = await chat(doc.model, wire, params, {
          signal: callAc.signal,
          onDelta: (d) => {
            if (looped) return;
            partial += d;
            const hit = guard.push(d);
            if (hit) { looped = true; partial = partial.slice(0, hit.start); callAc.abort(); }
          },
          onReasoning: (d) => { reasoning += d; },
        });
        // Some models answer only in reasoning — but when reasoning was asked for, it is not the answer.
        text = res.answer || partial || (thinking ? '' : res.thinking || reasoning);
      } catch (e) {
        if (!looped) throw e;
        text = partial; // cut by the loop guard: what came before the repetition is the answer
      } finally {
        ac.signal.removeEventListener('abort', onStop);
      }
      return text;
    };
    /** Takes the model's answer as the new prompt (and negative prompt, for a model that has one). */
    const take = (text: string, limit: number): boolean => {
      const got = splitPrompt(text, limit);
      if (!got.prompt) return false;
      state.prompt = got.prompt;
      state.style = styleKey;
      if (takesNegative && got.negative) state.negative = got.negative;
      return true;
    };

    try {
      const style = drawStyle((await catalogOf(lister, doc.provider)).find((m) => m.id === model) ?? { id: model });
      takesNegative = !!style.negative;
      styleKey = style.key;

      // 0) A prompt written for another kind of image model is rewritten for this one — when the model
      //    is changed, and as a safeguard before drawing. A hand-written prompt (kind unknown) is only
      //    rewritten when the change of model asks for it.
      const stale = !!state.prompt && (state.style ? state.style !== style.key : step === 'adapt');
      if (stale && (step === 'adapt' || step === 'draw')) {
        status('adapt');
        log(`draw: rewriting the ${state.style ?? 'hand-written'} prompt as ${style.key} for ${model}`);
        const text = await write([{ role: 'system', content: PROMPT_WRITER }, { role: 'user', content: adaptRequest({ scene: state.scene, prompt: state.prompt, negative: state.negative, style, instructions: own.text }) }]);
        if (ac.signal.aborted) return;
        if (!take(text, style.limit)) throw new Error(tr('The model did not write the image prompt. Try again, or use another chat model.'));
        await save();
      } else if (step === 'adapt') {
        await save(); // nothing to rewrite: the model is chosen, and the box shows what it takes
      }
      if (step === 'adapt') return;

      // 1) The scene, read from the conversation — asked for, or missing with no prompt to draw.
      if (step === 'summary' || (!state.scene && (step === 'prompt' || !state.prompt))) {
        status('describe');
        const wire = buildSideWire(doc, sceneRequest(own.text), {
          sysPrompt: deps.resolveSystemPrompt(doc), modelCtx: deps.modelContexts()[doc.model],
          resolveAttachment: deps.resolveAttachment, canSee: deps.modelVision()[doc.model] !== false,
        });
        const scene = cleanScenePrompt(await write(wire), SCENE_SUMMARY_CHARS);
        if (ac.signal.aborted) return;
        if (!scene) throw new Error(tr('The model did not describe the scene. Try again, or use another chat model.'));
        state.scene = scene;
        state.prompt = ''; // the old prompts were for another scene
        state.negative = '';
        await save();
      }

      // 2) The image prompt: corrected with the user's feedback, or written from the scene.
      if (step === 'revise') {
        status('revise');
        const last = [...doc.messages].reverse().find((m) => m.scenes?.length)?.scenes?.slice(-1)[0];
        const seen = last && deps.modelVision()[doc.model] !== false ? deps.resolveAttachment(last) : undefined;
        const user: ChatMessage = {
          role: 'user',
          content: reviseRequest({ scene: state.scene, prompt: state.prompt, negative: state.negative, instruction, style, instructions: own.text, image: !!seen?.data }),
        };
        if (seen?.data) user.attachments = [{ kind: 'image', name: seen.name, mime: seen.mime, data: seen.data }];
        log(`draw: correcting the prompt for ${model} with ${doc.model}, reasoning on, ${seen?.data ? 'with' : 'without'} the last drawing`);
        const text = await write([{ role: 'system', content: PROMPT_WRITER }, user], true);
        if (ac.signal.aborted) return;
        if (!take(text, style.limit)) throw new Error(tr('The model did not write the image prompt. Try again, or use another chat model.'));
        await save();
      } else if (step === 'prompt' || !state.prompt) {
        status('prompt');
        // Something typed with no drawing to correct yet is a wish for this first prompt.
        const wishes = [own.text, instruction].filter(Boolean).join('\n');
        const text = await write([{ role: 'system', content: PROMPT_WRITER }, { role: 'user', content: promptRequest(state.scene, style, wishes) }]);
        if (ac.signal.aborted) return;
        if (!take(text, style.limit)) throw new Error(tr('The model did not write the image prompt. Try again, or use another chat model.'));
        await save();
      }
      if (step === 'summary' || step === 'prompt') return; // written to be read first: drawing it is the user's call

      // 3) The drawing, kept on the message it was drawn for as the doc stands now.
      status('draw');
      log(`draw: ${doc.provider} ${model}, ${style.key} prompt of ${state.prompt.length} chars`);
      const img = await draw(model, {
        prompt: state.prompt,
        ...(style.negative ? { negativePrompt: state.negative || style.negative } : {}), // empty box: the family's usual one
        ...(doc.draw?.unblurred ? { unblurred: true } : {}),
      }, ac.signal);
      if (ac.signal.aborted) return;
      if (!img.data) throw new Error(tr('The drawing model returned no image.'));
      log(`draw: ${model} drew ${Math.round(img.data.length * 0.75 / 1024)} KB${img.blurred ? ', blurred by the backend' : ''}`);
      if (img.blurred) notice(tr('The backend blurred a drawing it classified as adult content. To get it unblurred, turn on «Unblurred adult content» in the Drawing panel.'));
      const fresh = getDoc();
      const onto = fresh?.messages.find((m) => !!target.id && m.id === target.id)
        ?? [...(fresh?.messages ?? [])].reverse().find((m) => !isHiddenToolMsg(m));
      if (fresh && onto) {
        const ext = /jpe?g/i.test(img.mime) ? 'jpg' : /webp/i.test(img.mime) ? 'webp' : 'png';
        const [stored] = await deps.storeAttachments([{ kind: 'image', name: `scene-${(onto.scenes?.length ?? 0) + 1}.${ext}`, mime: img.mime, data: img.data }]);
        const scene: SceneImage = { ...stored, prompt: state.prompt, model };
        onto.scenes = [...(onto.scenes ?? []), scene];
        keep(fresh);
        await writeDoc(fresh);
        sendHistory();
      }
    } catch (e) {
      if (!ac.signal.aborted) {
        log(`draw: failed — ${errMsg(e)}`);
        void webview.postMessage({ type: 'error', message: errMsg(e) });
      }
    } finally {
      if (deps.abortRef.current === ac) deps.abortRef.current = undefined;
      status(null);
    }
  };

  /** Deletes one drawing of a message (its blob goes with the next prune, done by writeDoc). */
  const removeScene = async (index: number, ordinal: number): Promise<void> => {
    const doc = getDoc();
    const m = doc?.messages[index];
    if (!doc || !m?.scenes || !Number.isInteger(ordinal) || ordinal < 0 || ordinal >= m.scenes.length) return;
    m.scenes.splice(ordinal, 1);
    if (!m.scenes.length) delete m.scenes;
    await writeDoc(doc);
    sendHistory();
  };

  return { handleDraw, loadDrawModels, removeScene };
}
