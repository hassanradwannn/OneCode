/** Public application identity only; never include user, device or chat data.
 * https://openrouter.ai/docs/app-attribution
 * Categories describe OneCode's local coding and personal-agent harness.
 * Attribution does not guarantee access to a provider's restricted models.
 */
export const OPENROUTER_ATTRIBUTION_HEADERS = Object.freeze({
  'HTTP-Referer': 'https://github.com/hassanradwannn/OneCode',
  'X-OpenRouter-Title': 'OneCode',
  'X-OpenRouter-Categories': 'programming-app,personal-agent'
});
