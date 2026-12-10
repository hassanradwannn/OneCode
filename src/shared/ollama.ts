export interface OllamaSettings { enabled: boolean; port: number; contextTokens: number }
export const DEFAULT_OLLAMA: OllamaSettings = { enabled: false, port: 11434, contextTokens: 32768 };
