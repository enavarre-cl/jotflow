import { ChatMessage, ChatResult, GeneratedImage, GenerationParams, ImageModelInfo, ImageRequest, LLMProvider, ModelInfo, StreamCallbacks } from './types';
import { postJsonReply, postStream } from './request';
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
interface VenicePrice { usd?: number }
interface VeniceImageModel {
  id?: string; type?: string;
  model_spec?: {
    name?: string; description?: string; offline?: boolean; privacy?: string; uncensored?: boolean; traits?: string[];
    pricing?: { generation?: VenicePrice; resolutions?: Record<string, VenicePrice> };
    constraints?: { promptCharacterLimit?: number };
  };
}
interface VeniceImageReply { images?: string[]; content_policy_violation_count?: number }

/** Venice answers a drawing its moderation rejects with a blacked-out image, not with an error. */
const BLOCKED = 'Venice blocked this drawing: its content filter flagged the image and blacked it out. That filter is Venice\'s own and cannot be switched off here.';
const BLANK_IMAGE_BYTES = 4096;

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

  /** Venice's image-generation models (its `type=image` catalog), cheapest price first known. */
  async listImageModels(): Promise<ImageModelInfo[]> {
    const res = await httpFetch(this.url('/models?type=image'), { headers: this.headers(), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Could not list models (${res.status} ${res.statusText})`);
    const json = await res.json() as { data?: VeniceImageModel[] };
    return (Array.isArray(json?.data) ? json.data : [])
      .filter((m) => typeof m?.id === 'string' && (m.type === undefined || m.type === 'image') && !m.model_spec?.offline)
      .map((m) => {
        const spec = m.model_spec ?? {};
        const prices = [spec.pricing?.generation?.usd, ...Object.values(spec.pricing?.resolutions ?? {}).map((r) => r?.usd)]
          .filter((n): n is number => typeof n === 'number');
        const tags = [
          ...(spec.traits ?? []).filter((t) => t === 'default' || t === 'fastest' || t === 'highest_quality' || t === 'most_uncensored'),
          ...(spec.privacy === 'private' ? ['private'] : []),
          ...(spec.uncensored ? ['uncensored'] : []),
        ];
        return {
          id: m.id as string, // guaranteed by the filter above
          name: spec.name, description: spec.description,
          priceUsd: prices.length ? Math.min(...prices) : undefined,
          tags: tags.length ? tags : undefined,
          promptLimit: typeof spec.constraints?.promptCharacterLimit === 'number' ? spec.constraints.promptCharacterLimit : undefined,
        };
      });
  }

  /**
   * Draws `req.prompt`. Size and steps are left to the model's defaults. `safe_mode` is only sent to
   * turn the blur off; left out, the API key's own setting on Venice decides it. Venice reports what
   * its moderation did in headers: a blurred image is still an image, a blacked-out one is not.
   */
  async generateImage(model: string, req: ImageRequest, signal: AbortSignal): Promise<GeneratedImage> {
    const body: Record<string, unknown> = { model, prompt: req.prompt, format: 'webp', hide_watermark: true };
    if (req.negativePrompt) body.negative_prompt = req.negativePrompt;
    if (req.unblurred) body.safe_mode = false;
    const { json, headers } = await postJsonReply<VeniceImageReply>(this.url('/image/generate'), this.headers(), body, signal, 'Venice', paymentHint);
    if (headers.get('x-venice-is-content-violation') === 'true') throw new Error(BLOCKED);
    const raw = Array.isArray(json?.images) ? json.images.find((i) => typeof i === 'string' && i) : undefined;
    if (!raw) {
      throw new Error(json?.content_policy_violation_count
        ? 'Venice: the drawing model refused this prompt (content policy).'
        : 'Venice: the drawing model returned no image.');
    }
    // A real WebP of this size is tens of KB; a solid black one is under 2 KB.
    if (raw.length * 0.75 < BLANK_IMAGE_BYTES) throw new Error(BLOCKED);
    const blurred = headers.get('x-venice-is-blurred') === 'true';
    return { mime: 'image/webp', data: raw.replace(/^data:[^;,]+;base64,/, ''), ...(blurred ? { blurred } : {}) };
  }
}
