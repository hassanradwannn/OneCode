/** Browser-provider identity and URL routing shared by the app, renderer and companion. */
export const CHAT_PROVIDER_DEFINITIONS = {
  gemini: {
    transport: 'browser',
    label: 'Gemini',
    homeUrl: 'https://gemini.google.com/app',
    conversationPrefix: 'https://gemini.google.com/app/',
    conversationId: /^[0-9a-f]{16}$/i,
    capabilities: {
      maxMessageChars: 96_000,
      nativeProjects: false,
      nativePluginRefresh: false,
      generatedImageExport: true,
      handoff: 'markdown-tool' as const,
      receipt: 'native-question' as const
    }
  },
  chatgpt: {
    transport: 'browser',
    label: 'ChatGPT',
    homeUrl: 'https://chatgpt.com/',
    conversationPrefix: 'https://chatgpt.com/c/',
    conversationId: /^(?![0-9a-f]{16}$)[0-9a-z-]{8,64}$/i,
    capabilities: {
      maxMessageChars: 96_000,
      nativeProjects: true,
      nativePluginRefresh: true,
      generatedImageExport: true,
      handoff: 'native-answer' as const,
      receipt: 'fiber-question' as const
    }
  },
  claude: {
    transport: 'browser',
    label: 'Claude',
    homeUrl: 'https://claude.ai/new',
    conversationPrefix: 'https://claude.ai/chat/',
    conversationId: /^claude:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
    capabilities: {
      maxMessageChars: 96_000,
      nativeProjects: false,
      nativePluginRefresh: false,
      generatedImageExport: false,
      handoff: 'markdown-tool' as const,
      receipt: 'native-question' as const
    }
  },
  ollama: {
    transport: 'api',
    label: 'Ollama',
    homeUrl: '',
    conversationPrefix: '',
    conversationId: /^ollama:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
    capabilities: {
      maxMessageChars: 96_000,
      nativeProjects: false,
      nativePluginRefresh: false,
      generatedImageExport: false,
      handoff: 'markdown-tool' as const,
      receipt: 'native-question' as const
    }
  },
  strata: {
    transport: 'api',
    label: 'Strata',
    homeUrl: '',
    conversationPrefix: '',
    conversationId: /^strata:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
    capabilities: {
      maxMessageChars: 96_000,
      nativeProjects: false,
      nativePluginRefresh: false,
      generatedImageExport: false,
      handoff: 'markdown-tool' as const,
      receipt: 'native-question' as const
    }
  },
  'openai-compatible': {
    transport: 'api',
    label: 'OpenAI Compatible',
    homeUrl: '',
    conversationPrefix: '',
    conversationId: /^openai-compatible:[0-9a-f]{32}:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
    capabilities: {
      maxMessageChars: 96_000, nativeProjects: false, nativePluginRefresh: false,
      generatedImageExport: false, handoff: 'markdown-tool' as const, receipt: 'native-question' as const
    }
  },
  openrouter: {
    transport: 'api',
    label: 'OpenRouter',
    // An API chat has no provider browser. URL accessors reject this transport.
    homeUrl: '',
    conversationPrefix: '',
    conversationId: /^openrouter:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
    capabilities: {
      maxMessageChars: 96_000,
      nativeProjects: false,
      nativePluginRefresh: false,
      generatedImageExport: false,
      handoff: 'markdown-tool' as const,
      receipt: 'native-question' as const
    }
  }
} as const;
export type ChatProvider = keyof typeof CHAT_PROVIDER_DEFINITIONS;
export const CHAT_PROVIDERS: readonly ChatProvider[] = Object.freeze(Object.keys(CHAT_PROVIDER_DEFINITIONS) as ChatProvider[]);
/** Ollama executes in-process through the API runner. It never needs an MCP listener or public connector. */
export const MCP_CHAT_PROVIDERS = ['gemini', 'chatgpt', 'claude', 'openrouter'] as const;
export type McpChatProvider = typeof MCP_CHAT_PROVIDERS[number];
/** These transports use the native web site and paired Companion; API-backed chats do not. */
export const BROWSER_CHAT_PROVIDERS = ['gemini', 'chatgpt', 'claude'] as const;
export type BrowserChatProvider = typeof BROWSER_CHAT_PROVIDERS[number];
export function isBrowserChatProvider(provider: ChatProvider): provider is BrowserChatProvider {
  return providerDefinition(provider).transport === 'browser';
}
export function isLocalApiProvider(provider: ChatProvider): provider is 'ollama' | 'strata' {
  return provider === 'ollama' || provider === 'strata';
}
export function isApiChatProvider(provider: ChatProvider): boolean {
  return providerDefinition(provider).transport === 'api';
}
export const DEFAULT_CHAT_PROVIDER: ChatProvider = 'gemini';

/** Reject unknown persisted or external provider keys before any adapter lookup. */
function providerDefinition(provider: ChatProvider) {
  if (!Object.hasOwn(CHAT_PROVIDER_DEFINITIONS, provider)) throw new Error('Unsupported chat provider');
  return CHAT_PROVIDER_DEFINITIONS[provider];
}

export interface ProviderTrustSettings {
  /** Legacy value used by configs saved before provider-specific trust settings existed. */
  strictChatAllowlist?: boolean;
  strictChatAllowlistByProvider?: Partial<Record<ChatProvider, boolean>>;
}

/** Identifies a stored provider conversation without consulting the new-chat preference. */
export function chatProviderForStoredConversation(value: unknown): ChatProvider | null {
  const id = typeof value === 'string' ? value.trim() : '';
  const matches = CHAT_PROVIDERS.filter(provider => CHAT_PROVIDER_DEFINITIONS[provider].conversationId.test(id));
  return matches.length === 1 ? matches[0]! : null;
}

/** Applies the selected provider's conversation-id contract at trust and block boundaries. */
export function isChatProviderConversationId(value: unknown, provider?: ChatProvider): value is string {
  const id = typeof value === 'string' ? value.trim() : '';
  const expected = provider ?? chatProviderForStoredConversation(id);
  return !!expected && Object.hasOwn(CHAT_PROVIDER_DEFINITIONS, expected) && CHAT_PROVIDER_DEFINITIONS[expected].conversationId.test(id);
}

/**
 * Provider selection controls new chats only. Existing chats keep their provider in their
 * conversation id, so a settings change never strands an open Gemini or ChatGPT session.
 */
export function chatProviderForConversation(value: unknown, fallback: ChatProvider = DEFAULT_CHAT_PROVIDER): ChatProvider {
  return chatProviderForStoredConversation(value) ?? fallback;
}

export function chatProviderHomeUrl(provider: ChatProvider): string {
  if (!isBrowserChatProvider(provider)) throw new Error('API-backed chats have no provider browser');
  return providerDefinition(provider).homeUrl;
}

/** Native connection settings for the explicitly selected provider. */
export function chatProviderConnectionsUrl(provider: ChatProvider): string {
  providerDefinition(provider);
  return {
    gemini: 'https://gemini.google.com/customize/connectors',
    chatgpt: 'https://chatgpt.com/plugins',
    claude: 'https://claude.ai/customize/connectors',
    openrouter: 'https://openrouter.ai/settings/keys',
    ollama: '',
    strata: '',
    'openai-compatible': ''
  }[provider];
}

export function chatProviderConversationUrl(provider: ChatProvider, conversationId: string): string {
  if (!isBrowserChatProvider(provider)) throw new Error('API-backed chats have no provider browser');
  if (provider === 'claude' && !isChatProviderConversationId(conversationId, provider)) throw new Error('Unsupported provider conversation');
  const nativeId = provider === 'claude'
    ? conversationId.trim().slice('claude:'.length).toLowerCase()
    : conversationId;
  return providerDefinition(provider).conversationPrefix + encodeURIComponent(nativeId);
}

/** A native service UUID is namespaced before it enters shared session storage. */
export function chatProviderConversationIdFromUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (url.hostname === 'claude.ai') {
      const native = /^\/chat\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i.exec(url.pathname)?.[1];
      return native ? `claude:${native.toLowerCase()}` : null;
    }
    if (url.hostname === 'gemini.google.com') return /^\/(?:u\/\d+\/)?app\/([0-9a-f]{16})\/?$/i.exec(url.pathname)?.[1]?.toLowerCase() ?? null;
    if (url.hostname === 'chatgpt.com' || url.hostname === 'chat.openai.com') {
      const id = /^\/(?:g\/[^/]+\/)?c\/([0-9a-z-]+)\/?$/i.exec(url.pathname)?.[1];
      return id && isChatProviderConversationId(id, 'chatgpt') ? id : null;
    }
  } catch { /* Invalid URLs supply no provider identity. */ }
  return null;
}

export function chatProviderLabel(provider: ChatProvider): string {
  return providerDefinition(provider).label;
}

/** Reads the independent trust-validation switch for one provider, with legacy migration. */
export function providerTrustValidationEnabled(settings: ProviderTrustSettings, provider: ChatProvider): boolean {
  return settings.strictChatAllowlistByProvider?.[provider] ?? settings.strictChatAllowlist === true;
}

export function chatProviderCapabilities(provider: ChatProvider) {
  // Conservative application transport budgets; these are not model context sizes or account quotas.
  return providerDefinition(provider).capabilities;
}
