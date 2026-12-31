/**
 * The OpenAI chat-completions wire format, shared by the hosted backends (OpenRouter, Venice):
 * the request body's common fields and the reader of the SSE response. Each provider adds its own
 * extensions to the body and keeps its own model listing.
 */
import { ChatMessage, ChatResult, GenImage, GenerationParams, StreamCallbacks, TokenUsage } from './types';
import { createThinkSplitter } from './think';
import { readLines, safeToolArgs } from './stream';
import { parseDataUrl } from './multimodal';
import { openAIMessage } from './openaiFormat';

// ── Shapes of the SSE chunks we read (only the fields we use). ──
interface OpenAIImagePart { image_url?: { url?: string }; url?: string }
interface OpenAIToolCallDelta { index?: number; id?: string; function?: { name?: string; arguments?: string } }
interface OpenAIDelta {
  content?: string | null; reasoning_content?: string | null; reasoning?: string | null;
  reasoning_details?: { text?: string; summary?: string }[];
  images?: OpenAIImagePart[]; tool_calls?: OpenAIToolCallDelta[] | null;
}
interface OpenAIStreamError { message?: string; metadata?: { raw?: unknown; provider_name?: string }; code?: string }
interface OpenAIStreamChunk {
  error?: OpenAIStreamError | string; // OpenRouter: an object; Venice: the message itself
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number } | null;
  cost?: { usd?: number }; // Venice reports the cost next to `usage`, not inside it
  choices?: { delta?: OpenAIDelta; message?: { images?: OpenAIImagePart[] }; finish_reason?: string | null }[];
  provider?: string; // the upstream OpenRouter routed this request to
}

/**
 * The fields of a chat-completions request that every OpenAI-format backend takes as they are.
 * `tools: false` leaves the tool definitions out (image-output models don't accept them). The
 * output limit, the reasoning switch and any vendor extension are added by the provider.
 */
export function openAIChatBody(
  model: string,
  messages: ChatMessage[],
  p: GenerationParams,
  opts: { tools?: boolean } = {},
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: messages.map(openAIMessage),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (opts.tools !== false && p.tools && p.tools.length) {
    body.tools = p.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    body.tool_choice = 'auto';
  }
  if (p.temperature !== undefined) body.temperature = p.temperature;
  if (p.topP !== undefined) body.top_p = p.topP;
  if (p.topK !== undefined) body.top_k = p.topK;
  if (p.minP !== undefined) body.min_p = p.minP;
  if (p.repeatPenalty !== undefined) body.repetition_penalty = p.repeatPenalty;
  if (p.presencePenalty !== undefined) body.presence_penalty = p.presencePenalty;
  if (p.frequencyPenalty !== undefined) body.frequency_penalty = p.frequencyPenalty;
  if (p.seed !== undefined) body.seed = p.seed;
  if (p.stop && p.stop.length) body.stop = p.stop;
  return body;
}

/** The message of an error sent INSIDE the stream, whichever shape the backend uses. */
function streamErrorMessage(err: OpenAIStreamError | string): string {
  if (typeof err === 'string') return err;
  let m = err?.message ?? JSON.stringify(err);
  // OpenRouter hides the real cause (e.g. "tools not supported") in metadata.
  const meta = err?.metadata;
  if (meta) {
    const raw = typeof meta.raw === 'string' ? meta.raw.trim() : meta.raw ? JSON.stringify(meta.raw) : '';
    if (raw) m += ` — ${raw}`;
    if (meta.provider_name) m += ` (provider: ${meta.provider_name})`;
  }
  if (err?.code) m += ` [${err.code}]`;
  return m;
}

/**
 * Reads an OpenAI-format SSE stream to its end: streams the answer and the reasoning through `cb`
 * and returns the assembled result. `label` names the backend in errors.
 */
export async function readOpenAIStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  cb: StreamCallbacks,
  label: string,
): Promise<ChatResult> {
  let answer = '';
  let thinking = '';
  const toolAcc: Record<string, { id: string; name: string; arguments: string }> = {};
  let usage: TokenUsage | undefined;
  let cost: number | undefined;
  let finishReason: string | undefined;
  // Which JSON field each piece of text arrived in (chars), to tell a backend that mislabels the
  // answer as reasoning from a parsing problem on our side. `thinkTag` = moved out of `content`
  // by the <think> splitter.
  const seen = { content: 0, reasoning: 0, reasoning_content: 0, reasoning_details: 0, thinkTag: 0 };
  let upstream = '';
  const images: GenImage[] = [];
  const imageSeen = new Set<string>(); // dedup (a frame may repeat in delta + final message)
  const collectImages = (arr: OpenAIImagePart[] | undefined): void => {
    if (!Array.isArray(arr)) return;
    for (const im of arr) {
      const parsed = parseDataUrl(im?.image_url?.url ?? im?.url ?? '');
      if (parsed && !imageSeen.has(parsed.data)) { imageSeen.add(parsed.data); images.push(parsed); }
    }
  };
  const splitter = createThinkSplitter(
    (a) => { answer += a; cb.onDelta(a); },
    (th) => { thinking += th; seen.thinkTag += th.length; cb.onReasoning?.(th); }
  );

  await readLines(reader, (line) => {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') return;
    let json: OpenAIStreamChunk;
    try {
      json = JSON.parse(payload);
    } catch {
      return; // Partial or non-JSON line: ignored.
    }
    // The backend can send the error INSIDE the stream.
    if (json?.error) throw new Error(`${label} (stream): ${streamErrorMessage(json.error)}`);
    if (json?.usage) {
      usage = {
        promptTokens: json.usage.prompt_tokens || 0,
        completionTokens: json.usage.completion_tokens || 0,
        totalTokens: json.usage.total_tokens || 0,
      };
      if (typeof json.usage.cost === 'number') cost = json.usage.cost;
    }
    if (typeof json?.cost?.usd === 'number') cost = json.cost.usd;
    const delta = json?.choices?.[0]?.delta ?? {};
    const fr = json?.choices?.[0]?.finish_reason;
    if (typeof fr === 'string' && fr) finishReason = fr;
    // Image-output models: images arrive in delta.images (streaming) or the final message.
    collectImages(delta.images);
    collectImages(json?.choices?.[0]?.message?.images);
    // A dedicated reasoning field (o1-style). OpenRouter also (and for some models, e.g. Google's,
    // ONLY) sends structured reasoning in reasoning_details: reasoning.text → text,
    // reasoning.summary → summary (reasoning.encrypted has no readable text → skipped).
    if (typeof json?.provider === 'string') upstream = json.provider;
    let reasoning: string = delta.reasoning_content ?? delta.reasoning ?? '';
    if (reasoning) seen[delta.reasoning_content ? 'reasoning_content' : 'reasoning'] += reasoning.length;
    if (!reasoning && Array.isArray(delta.reasoning_details)) {
      reasoning = delta.reasoning_details.map((d) => d?.text ?? d?.summary ?? '').join('');
      seen.reasoning_details += reasoning.length;
    }
    if (reasoning) {
      thinking += reasoning;
      cb.onReasoning?.(reasoning);
    }
    // Normal content: may carry embedded <think>…</think>.
    if (delta.content) { seen.content += delta.content.length; splitter.push(delta.content); }
    // Accumulate tool_calls that arrive fragmented.
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        // Key by index when the server fragments; else by id so multiple complete tool_calls in
        // one delta don't all collapse into slot 0 (P10).
        const key = typeof tc.index === 'number' ? `i${tc.index}` : (tc.id || '0');
        const e = (toolAcc[key] ??= { id: '', name: '', arguments: '' });
        if (tc.id) e.id = tc.id;
        if (tc.function?.name) e.name += tc.function.name;
        if (tc.function?.arguments) { e.arguments += tc.function.arguments; cb.onToolDelta?.(tc.function.arguments); }
      }
    }
  }, cb.signal);
  splitter.flush();
  if (usage && cost !== undefined) usage.cost = cost;

  const toolCalls = Object.entries(toolAcc)
    .filter(([, t]) => t.name)
    // Synthetic id includes the accumulator key so two same-named tools without an id don't collide (P5).
    .map(([key, t]) => ({ id: t.id || `call_${t.name}_${key}`, name: t.name, arguments: safeToolArgs(t.arguments) }));

  const fields = Object.entries(seen).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(' ') || 'none';
  return {
    answer, thinking, usage, finishReason,
    diag: `${upstream ? `upstream=${upstream} ` : ''}fields: ${fields}`,
    toolCalls: toolCalls.length ? toolCalls : undefined,
    images: images.length ? images : undefined,
  };
}
