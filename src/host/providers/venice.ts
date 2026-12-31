import { ChatMessage, ChatResult, GenerationParams, LLMProvider, ModelInfo, StreamCallbacks } from './types';
import { postStream } from './request';
import { httpFetch } from '../http';
import { openAIChatBody, readOpenAIStream } from './openaiStream';

// ── Shape of Venice's model listing (only the fields we use). ──
interface VeniceCapabilities {
  supportsVision?: boolean; supportsFunctionCalling?: boolean; supportsReasoning?: boolean;
  supportsAudioInput?: boolean;
}
interface VeniceModel {
  id?: string; type?: string; context_length?: number;
  model_spec?: { availableContextTokens?: number; offline?: boolean; capabilities?: VeniceCapabilities };
}
interface VeniceModelsResponse { data?: VeniceModel[] }

/** What a 402 from Venice means: it answers 402 (not 401) both without a valid key and without balance. */
function paymentHint(detail: string): string {
  if (/insufficient|spend limit|balance/i.test(detail)) return '\n\nThe Venice account (or this API key\'s spend limit) has no balance left.';
  if (/authentication required|x402/i.test(detail)) return '\n\nVenice did not accept the API key. Check it in the settings (🔧).';
  return '';
}

/**
 * Provider for Venice (https://venice.ai): hosted models behind an OpenAI-format chat-completions
 * API. Differences from OpenRouter that matter here: reasoning arrives in `reasoning_content` and
 * is switched per request with `reasoning.enabled`; the output limit is `max_completion_tokens`;
 * the cost comes next to `usage`; and Venice adds its own system prompt unless told not to.
 */
export class VeniceProvider implements LLMProvider {
  readonly id = 'venice';

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
  ) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) h['Authorization'] = `Bearer ${this.apiKey}`;
    return h;
  }

  private url(path: string): string {
    return `${this.baseUrl.replace(/\/+$/, '')}${path}`;
  }

  /** The text (chat) models. Venice's catalog also holds image, video, audio… models: not chat. */
  async listModels(): Promise<ModelInfo[]> {
    const res = await httpFetch(this.url('/models?type=text'), { headers: this.headers(), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      throw new Error(`Could not list models (${res.status} ${res.statusText})`);
    }
    const json = await res.json() as VeniceModelsResponse;
    const data = Array.isArray(json?.data) ? json.data : [];
    return data
      .filter((m) => typeof m?.id === 'string' && (m.type === undefined || m.type === 'text') && !m.model_spec?.offline)
      .map((m) => {
        const spec = m.model_spec ?? {};
        const caps = spec.capabilities ?? {};
        const ctx = spec.availableContextTokens ?? m.context_length;
        return {
          id: m.id as string, // guaranteed by the filter above
          contextLength: typeof ctx === 'number' ? ctx : undefined,
          // A real boolean when Venice says so: `false` is a KNOWN "no image input" (tool images
          // are withheld from such a model); absent stays unknown.
          vision: typeof caps.supportsVision === 'boolean' ? caps.supportsVision : undefined,
          // Venice extracts the text of attached documents (PDF, DOCX…) itself, for any model.
          files: true,
          audio: caps.supportsAudioInput || undefined,
          tools: caps.supportsFunctionCalling || undefined,
          reasoning: caps.supportsReasoning || undefined,
        };
      });
  }

  async chat(
    model: string,
    messages: ChatMessage[],
    p: GenerationParams,
    cb: StreamCallbacks
  ): Promise<ChatResult> {
    const body = openAIChatBody(model, messages, p);
    // Covers the answer AND the reasoning tokens (`max_tokens` is deprecated on Venice).
    if (p.maxTokens !== undefined && p.maxTokens > 0) body.max_completion_tokens = p.maxTokens;
    // Always explicit: left out, a reasoning model reasons by default (and bills for it) even with
    // «Reasoning / thinking» off. Models that cannot reason, or cannot stop, accept it and ignore it.
    body.reasoning = { enabled: !!p.thinking };
    // The chat's own system prompt is the only one: Venice would otherwise add its own before it.
    body.venice_parameters = { include_venice_system_prompt: false };

    const reader = await postStream(this.url('/chat/completions'), {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: cb.signal,
    }, 'Venice', paymentHint);
    return readOpenAIStream(reader, cb, 'Venice');
  }
}
