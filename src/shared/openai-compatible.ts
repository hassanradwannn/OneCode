export interface OpenAICompatibleSettings {
  baseUrl: string;
  toolsWhenUnknown: boolean;
}

export const DEFAULT_COMPATIBLE_CONTEXT_TOKENS = 32_768;

export function normalizeCompatibleBaseUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return url.href.replace(/\/+$/, '');
  } catch { return null; }
}
