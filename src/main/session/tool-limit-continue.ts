/**
 * Detects when a browser provider cut off an active tool-using turn because of its own
 * per-turn tool-call cap (e.g., Gemini reporting "0 remaining" tool calls), without
 * matching account usage/rate limits or ordinary completed responses.
 */
const ACCOUNT_OR_QUOTA_LIMIT = /\b(?:rate[- ]?limit|usage limit|account limit|daily limit|monthly limit|credit|insufficient credits|upgrade your plan|try again later|quota exceeded|too many requests|429)\b/i;

const EXPLICIT_TOOL_CALL_EXHAUSTION = [
  /\bno tool calls? (?:are |is )?available\b/i,
  /\b0\s+remaining\b[\s\S]{0,80}\btool/i,
  /\btool[- ]?call(?:s)?\b[^\n.]{0,80}\b(?:0\s+remaining|exhausted|depleted|reached|hit|exceeded|cap|limit|budget)\b/i,
  /\b(?:per[- ]?turn|turn)\s+tool[- ]?call\s+(?:cap|limit|budget)\b/i,
  /\b(?:ran out of|out of|hit (?:my|the|gemini'?s|claude'?s|chatgpt'?s)?)\s+tool[- ]?call(?:s|\s+budget|\s+limit|\s+cap)?\b/i,
  /\btool[- ]?call\s+(?:cap|limit|budget)\s+(?:reached|hit|exhausted|exceeded)\b/i
];

export const TOOL_LIMIT_CONTINUE_PROMPT =
  'Continue the remaining work from where you left off. Batch related local reads, edits, and commands inside Core exec (up to 256 calls per run) so you do not hit per-turn tool limits.';

export function isToolLimitCutoffText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 16_000) return false;
  if (ACCOUNT_OR_QUOTA_LIMIT.test(trimmed)) return false;
  return EXPLICIT_TOOL_CALL_EXHAUSTION.some(pattern => pattern.test(trimmed));
}
