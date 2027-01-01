/**
 * Detects when a browser provider cut off an active tool-using turn because of its own
 * per-turn tool-call cap (e.g., Gemini reporting "0 remaining" tool calls), without
 * matching account usage/rate limits or ordinary completed responses.
 */
const ACCOUNT_OR_QUOTA_LIMIT = /\b(?:rate[- ]?limit|usage limit|account limit|daily limit|monthly limit|credit|insufficient credits|upgrade your plan|try again later|quota exceeded|too many requests|429)\b/i;

const EXPLICIT_TOOL_CALL_EXHAUSTION = [
  /^(?:no tool calls? (?:are |is )?available (?:in|for) this turn\b|(?:zero|0) (?:remaining tool calls?|tool calls? (?:remain|left|available))\b)/i,
  /^tool[- ]?calls?\s+(?:remaining\s*:\s*0\b|(?:cap|limit|budget)\s+(?:(?:is|was|has been)\s+)?(?:reached|hit|exhausted|exceeded)\b)/i,
  /^I\s+(?:ran out of tool calls?(?: for this turn)?|(?:hit|reached|exhausted) (?:my |the |Gemini['’]s |Claude['’]s |ChatGPT['’]s )?(?:per[- ]turn )?tool[- ]call (?:cap|limit|budget))\b/i,
  // A final progress recap can report the cutoff in an aside, with the subject implied.
  /(?:^|\()\s*(?:(?:I|we) )?(?:hit|reached|exhausted) (?:(?:my|our|the) )?per[- ]turn tool[- ]call (?:cap|limit|budget)\b/i
];

export const TOOL_LIMIT_CONTINUE_PROMPT =
  'Continue the remaining work from where you left off. Check any already-started jobs by their existing IDs and use the saved results before taking another action. Batch related local reads, edits, and commands inside Core exec when available (up to 256 calls per run).';

export function isToolLimitCutoffText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 16_000) return false;
  if (ACCOUNT_OR_QUOTA_LIMIT.test(trimmed)) return false;
  const prose = trimmed
    .replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1[ \t]*(?:\n|$)/gm, '')
    .replace(/^[ \t]*>[^\n]*/gm, '')
    .replace(/`[^`\n]*`/g, '');
  return prose.split(/\n+|(?<=[.!?])\s+/).some(line => {
    const sentence = line.trim();
    return EXPLICIT_TOOL_CALL_EXHAUSTION.some(pattern => pattern.test(sentence));
  });
}
