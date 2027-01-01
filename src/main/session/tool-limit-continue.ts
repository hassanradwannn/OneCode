/**
 * Detects when a browser provider cut off an active tool-using turn because of its own
 * per-turn tool-call cap (e.g., Gemini reporting "0 remaining" tool calls), without
 * matching account usage/rate limits or ordinary completed responses.
 */
const ACCOUNT_OR_QUOTA_LIMIT = /\b(?:rate[- ]?limit|usage limit|account limit|daily limit|monthly limit|credit|insufficient credits|upgrade your plan|try again later|quota exceeded|too many requests|429)\b/i;

const THIS_TURN = String.raw`(?:this|the current) (?:turn|response)`;
const TURN_SCOPE = String.raw`(?:per[- ](?:turn|response)|this (?:turn|response)['’]s)`;
const BUDGET = String.raw`(?:cap|limit|budget)\b`;
// A bare "tool limit" needs a turn scope. An explicit tool-use budget also identifies the resource.
const TOOL_BUDGET = '(?:' + [
  String.raw`(?:${TURN_SCOPE}\s+tool(?:[- ](?:calls?|use))?|tool[- ]?(?:calls?|use))\s+${BUDGET}`,
  String.raw`tool\s+${BUDGET}\s+(?:in|for) ${THIS_TURN}\b`,
  String.raw`maximum (?:number of )?tool calls?\s+(?:in|for) ${THIS_TURN}\b`
].join('|') + ')';
const EXHAUSTED = String.raw`(?:reached|hit|exhausted|exceeded)`;
const SPEAKER = String.raw`(?:I|we)(?:['’]ve|\s+have)?`;
const OWNER = String.raw`(?:(?:my|our|the|Gemini['’]s|Claude['’]s|ChatGPT['’]s)\s+)?`;

const EXPLICIT_TOOL_CALL_EXHAUSTION = [
  /^(?:no tool calls? (?:are |is )?available (?:in|for) this turn\b|(?:zero|0) (?:remaining tool calls?|tool calls? (?:remain|left|available))\b)/i,
  /^tool[- ]?calls?\s+remaining\s*:\s*0\b/i,
  new RegExp(String.raw`^${SPEAKER}\s+(?:ran|run) out of tool calls?\b`, 'i'),
  new RegExp(String.raw`^${OWNER}${TOOL_BUDGET}\s+(?:(?:is|was|has been)\s+)?${EXHAUSTED}\b`, 'i'),
  // A final progress recap can report the cutoff in an aside, with the subject implied.
  new RegExp(String.raw`(?:^|\()\s*(?:${SPEAKER}\s+)?${EXHAUSTED}\s+${OWNER}${TOOL_BUDGET}`, 'i')
];

export const TOOL_LIMIT_CONTINUE_PROMPT =
  'Continue the remaining work from where you left off. Check any already-started jobs by their existing IDs and use the saved results before taking another action. Batch related local reads, edits, and commands inside Core exec when available (up to 256 calls per run).';

export function isToolLimitCutoffText(text: string): boolean {
  const trimmed = text.trim().replace(/[\u2010\u2011]/g, '-');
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
