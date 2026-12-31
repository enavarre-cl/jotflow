import { ChatMessage, ChatResult, GeneratedImage, GenerationParams, ImageModelInfo, ImageRequest, LLMProvider, ModelInfo, StreamCallbacks } from './types';
import { postJson, postStream } from './request';
import { httpFetch } from '../http';
import { isImageOutputModel } from './multimodal';
import { openAIChatBody, readOpenAIStream } from './openaiStream';

// ── Shape of OpenRouter's model listing (only the fields we use). ──
interface OpenAIArchitecture { input_modalities?: string[]; modality?: string }
interface OpenAIModel {
  id?: string; architecture?: OpenAIArchitecture; supported_parameters?: string[];
  context_length?: number;
}
interface OpenAIModelsResponse { data?: OpenAIModel[] }
interface ImageModel { id?: string; name?: string; description?: string }
interface ImageReply {
  data?: { b64_json?: string; url?: string; media_type?: string }[];
  usage?: { cost?: number };
}

/**
 * Provider for OpenRouter (hosted models behind an OpenAI-format chat-completions API, plus
 * OpenRouter's own extensions: `reasoning`, `top_a`, `repetition_penalty`, provider routing and
 * image-output `modalities`).
 */
export class OpenRouterProvider implements LLMProvider {
  readonly id = 'openrouter';

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    // Routing preference across upstream providers: '' | 'throughput' | 'latency' | 'price'.
    private readonly routeSort: string = ''
  ) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) {
      h['Authorization'] = `Bearer ${this.apiKey}`;
    }
    return h;
  }

  private url(path: string): string {
    return `${this.baseUrl.replace(/\/+$/, '')}${path}`;
  }

  async listModels(): Promise<ModelInfo[]> {
    const res = await httpFetch(this.url('/models'), { headers: this.headers(), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      throw new Error(`Could not list models (${res.status} ${res.statusText})`);
    }
    const json = await res.json() as OpenAIModelsResponse;
    const data = Array.isArray(json?.data) ? json.data : [];
    return data
      .filter((m) => typeof m?.id === 'string')
      .map((m) => {
        const arch = m.architecture ?? {};
        const inputs: string[] = Array.isArray(arch.input_modalities) ? arch.input_modalities : [];
        const modality: string = typeof arch.modality === 'string' ? arch.modality : '';
        const params: string[] = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
        const hasIn = (k: string) => inputs.includes(k) || modality.includes(k);
        return {
          id: m.id as string, // guaranteed by the typeof m?.id === 'string' filter above
          contextLength: typeof m.context_length === 'number' ? m.context_length : undefined,
          // A real boolean (not `|| undefined`): OpenRouter always reports input modalities, so a
          // `false` here is a KNOWN "no image input" — tool images are withheld from such a model.
          vision: hasIn('image'),
          files: hasIn('file') || undefined,
          audio: hasIn('audio') || undefined,
          tools: params.includes('tools') || undefined,
          reasoning: params.includes('reasoning') || params.includes('include_reasoning') || undefined,
        };
      });
  }

  async chat(
    model: string,
    messages: ChatMessage[],
    p: GenerationParams,
    cb: StreamCallbacks
  ): Promise<ChatResult> {
    // Image-output models (nano-banana / *-flash-image): request the image modality
    // and skip tools, which they don't support.
    const imageOut = isImageOutputModel(model);

    const body = openAIChatBody(model, messages, p, { tools: !imageOut });
    if (imageOut) body.modalities = ['image', 'text'];
    if (p.maxTokens !== undefined && p.maxTokens > 0) body.max_tokens = p.maxTokens;
    if (p.topA !== undefined) body.top_a = p.topA; // OpenRouter's own sampler
    // Ask the reasoning model to return its thinking tokens.
    if (p.thinking) body.reasoning = { enabled: true };
    // Routing preference across upstream providers (speed/price).
    if (this.routeSort) body.provider = { sort: this.routeSort };

    const reader = await postStream(this.url('/chat/completions'), {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: cb.signal,
    }, 'OpenRouter');
    return readOpenAIStream(reader, cb, 'OpenRouter');
  }

  /** The models of OpenRouter's Images API (`/images/models`) — not the chat models. */
  async listImageModels(): Promise<ImageModelInfo[]> {
    const res = await httpFetch(this.url('/images/models'), { headers: this.headers(), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Could not list models (${res.status} ${res.statusText})`);
    const json = await res.json() as { data?: ImageModel[] };
    return (Array.isArray(json?.data) ? json.data : [])
      .filter((m) => typeof m?.id === 'string')
      .map((m) => ({ id: m.id as string, name: m.name, description: m.description })); // id guaranteed by the filter
  }

  /** Draws `req.prompt` through OpenRouter's Images API; size and format are left to the model's defaults. */
  async generateImage(model: string, req: ImageRequest, signal: AbortSignal): Promise<GeneratedImage> {
    const json = await postJson<ImageReply>(this.url('/images'), this.headers(), { model, prompt: req.prompt, response_format: 'b64_json' }, signal, 'OpenRouter');
    const item = Array.isArray(json?.data) ? json.data.find((d) => d?.b64_json || d?.url) : undefined;
    if (!item) throw new Error('OpenRouter: the drawing model returned no image.');
    let data = item.b64_json ?? '';
    let mime = item.media_type || 'image/png';
    if (!data && item.url) {
      // Asked for base64, but a provider may still answer with a (signed, short-lived) URL.
      const img = await httpFetch(item.url, { signal });
      if (!img.ok) throw new Error(`OpenRouter: could not download the image (${img.status}).`);
      data = Buffer.from(await img.arrayBuffer()).toString('base64');
      mime = img.headers.get('content-type')?.split(';')[0] || mime;
    }
    const cost = json.usage?.cost;
    return { mime, data: data.replace(/^data:[^;,]+;base64,/, ''), ...(typeof cost === 'number' ? { cost } : {}) };
  }
}
