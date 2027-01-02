import { isBrowserChatProvider, isLocalApiProvider, type ChatProvider } from './chat-provider.js';
import { DEFAULT_COMPATIBLE_CONTEXT_TOKENS } from './openai-compatible.js';
import type { Config } from './types.js';

export const MIN_PROVIDER_CONTEXT_TOKENS = 2048;
export const MAX_PROVIDER_CONTEXT_TOKENS = 4_000_000;

export interface ProviderCompactionSettings {
  /** A reference window for browser chats, or a cap on the detected API model window. */
  contextTokens?: number;
  auto?: boolean;
  autoTokens?: number;
}

export interface SessionContextView {
  tokens: number;
  limit: number;
  auto: boolean;
  threshold: number;
}

export function providerContextPolicy(config: Pick<Config, 'sessions' | 'compaction'>, provider: ChatProvider, modelLimit = 0) {
  const settings = config.compaction.byProvider?.[provider];
  const auto = settings?.auto ?? config.compaction.auto;
  if (isBrowserChatProvider(provider)) {
    const limit = settings?.contextTokens ?? config.sessions.limitTokens;
    const defaultThreshold = settings?.contextTokens
      ? Math.min(config.compaction.autoTokens, Math.floor(limit * .75))
      : config.compaction.autoTokens;
    const threshold = settings?.autoTokens === undefined
      ? defaultThreshold
      : Math.min(settings.autoTokens, limit);
    return { auto, limit, threshold, warn: settings?.autoTokens !== undefined || settings?.contextTokens ? threshold : config.sessions.advisoryTokens };
  }

  const limit = modelLimit > 0 ? Math.min(modelLimit, settings?.contextTokens ?? modelLimit)
    : settings?.contextTokens ?? (provider === 'openai-compatible' ? DEFAULT_COMPATIBLE_CONTEXT_TOKENS : 0);
  const defaultThreshold = Math.floor(limit * (isLocalApiProvider(provider) ? .68 : .72));
  const threshold = settings?.autoTokens === undefined || !limit ? defaultThreshold
    : Math.min(settings.autoTokens, Math.floor(limit * (isLocalApiProvider(provider) ? .85 : .9)));
  return { auto, limit, threshold, warn: threshold };
}
