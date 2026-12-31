export interface StrataSettings { enabled: boolean; port: number; contextTokens: number }
export const DEFAULT_STRATA: StrataSettings = { enabled: false, port: 8080, contextTokens: 131072 };
