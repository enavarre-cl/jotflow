import * as vscode from 'vscode';
import { LLMProvider } from './types';
import { OpenRouterProvider } from './openrouter';
import { VeniceProvider } from './venice';
import { OllamaProvider } from './ollama';
import { validateBaseUrl } from './baseUrl';

export * from './types';
export { validateBaseUrl } from './baseUrl';

/** Single source of truth for supported backends. */
export const PROVIDER_IDS = ['ollama', 'openrouter', 'venice'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** Type guard for a valid backend id. */
export function isProviderId(v: unknown): v is ProviderId {
  return PROVIDER_IDS.includes(v as ProviderId);
}

/** The backend used when none (or a no-longer-supported one) is configured. */
export const DEFAULT_PROVIDER: ProviderId = 'ollama';

/**
 * Normalizes a value to a valid backend id (defaults to Ollama). This is also the migration path for
 * `.chat` files / settings that still name a removed backend (`openai`, `gemini`, `anthropic`).
 */
export function validateProvider(v: unknown): ProviderId {
  return isProviderId(v) ? v : DEFAULT_PROVIDER;
}

/**
 * Builds the provider for a specific backend. The backend choice lives in each
 * `.chat` file; connection URLs/credentials are global settings.
 */
// API keys live ONLY in SecretStorage (encrypted), loaded into these overrides on activation by
// apiKeys.ts. There is no settings-based key path — plaintext keys in settings.json would sync in
// the clear, so they were removed entirely.
const keyOverrides: Partial<Record<ProviderId, string>> = {};
export function setApiKeyOverride(id: ProviderId, key: string | undefined): void {
  if (key) keyOverrides[id] = key; else delete keyOverrides[id];
}
/** Resolves the API key for a backend — SecretStorage only (via the overrides loaded on activation). */
export function resolveApiKey(id: ProviderId): string {
  return keyOverrides[id] || '';
}

// baseUrl of the managed Ollama server (set by OllamaManager when ready).
let managedOllamaBaseUrl: string | undefined;
export function setManagedOllamaBaseUrl(url: string | undefined): void { managedOllamaBaseUrl = url; }
/** Ollama baseUrl: the managed one if active and ready; otherwise the one from settings. */
function ollamaBaseUrl(cfg: vscode.WorkspaceConfiguration): string {
  if (managedOllamaBaseUrl && cfg.get<boolean>('ollama.managed', true)) return managedOllamaBaseUrl;
  return cfg.get<string>('ollama.baseUrl', 'http://localhost:11434');
}

/** The hosted backends: a fixed public endpoint (overridable in the user's settings) and an API key. */
const HOSTED = {
  openrouter: { label: 'OpenRouter', urlSetting: 'openrouter.baseUrl', defaultUrl: 'https://openrouter.ai/api/v1' },
  venice: { label: 'Venice', urlSetting: 'venice.baseUrl', defaultUrl: 'https://api.venice.ai/api/v1' },
} as const;
type HostedId = keyof typeof HOSTED;
function isHosted(id: ProviderId): id is HostedId { return id in HOSTED; }
function hostedUrl(cfg: vscode.WorkspaceConfiguration, id: HostedId): string {
  return cfg.get<string>(HOSTED[id].urlSetting, HOSTED[id].defaultUrl);
}

export function buildProvider(providerId: ProviderId): LLMProvider {
  const cfg = vscode.workspace.getConfiguration('jotflow');
  if (isHosted(providerId)) {
    const key = resolveApiKey(providerId);
    const url = validateBaseUrl(hostedUrl(cfg, providerId), { hasKey: !!key });
    return providerId === 'venice'
      ? new VeniceProvider(url, key)
      : new OpenRouterProvider(url, key, cfg.get<string>('openrouter.sort', ''));
  }
  // Managed Ollama is local and trusted; a user-set remote URL still gets sanity-checked. No key.
  return new OllamaProvider(validateBaseUrl(ollamaBaseUrl(cfg), { hasKey: false }));
}

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  endpoint: string;
  needsKey: boolean;
  hasKey: boolean;
}

/** Describes the active backend: human-readable label, endpoint, and API key status. */
export function providerInfo(id: ProviderId): ProviderInfo {
  const cfg = vscode.workspace.getConfiguration('jotflow');
  if (isHosted(id)) {
    return { id, label: HOSTED[id].label, endpoint: hostedUrl(cfg, id), needsKey: true, hasKey: !!resolveApiKey(id) };
  }
  return {
    id,
    label: 'Ollama',
    endpoint: ollamaBaseUrl(cfg),
    needsKey: false,
    hasKey: true,
  };
}

/** Default values for new `.chat` files. */
export function chatDefaults() {
  const cfg = vscode.workspace.getConfiguration('jotflow');
  return {
    // validateProvider: a settings.json that still names a removed backend falls back to the default.
    provider: validateProvider(cfg.get<string>('provider', DEFAULT_PROVIDER)),
    temperature: cfg.get<number>('temperature', 0.7),
    maxTokens: cfg.get<number>('maxTokens', 2048),
  };
}
