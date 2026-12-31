import { ChatMessage, ChatResult, GenerationParams, LLMProvider, ModelInfo, StreamCallbacks } from './types';
import { postStream } from './request';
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
}
