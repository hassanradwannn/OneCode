/** Transport framing, not a second prompt source. Length keeps marker-like user text literal. */
import { DEFAULT_CHAT_PROVIDER, chatProviderCapabilities } from './chat-provider.js';
export const MAX_BROWSER_MESSAGE_CHARS = chatProviderCapabilities(DEFAULT_CHAT_PROVIDER).maxMessageChars;
/** @deprecated Legacy test/import compatibility. Runtime delivery uses the provider policy. */
export const MAX_CHATGPT_MESSAGE_CHARS = MAX_BROWSER_MESSAGE_CHARS;
const continuation = (text: string): string => /^\[\[CLF-(?:HANDOFF|RESUME):[A-Za-z0-9_-]{16,64}\]\]\n\n/.exec(text)?.[0] ?? '';
/**
 * The same bytes as the composer hands them back.
 *
 * Gemini's editor treats what it is given as Markdown source and escapes it on readback: a
 * backslash before ASCII punctuation, and a backslash before a newline for a hard line break.
 * The frame is punctuation and newlines almost entirely, so an escaped readback matches none of
 * it — and the declared instruction length stops matching too, because escaping adds characters.
 *
 * Measured from a page readback in issue #374: `[[COS_CONTEXT:45]]` came back as
 * `\[\[COS\_CONTEXT\:45\]\]\` and the closing boundary as `\[\[/COS\_CONTEXT\]\]\`.
 * Read exactly, the whole frame then belongs to the message: the app shows the internal
 * instructions as if the user had typed them, the page keeps them visible and titles the
 * conversation with them, and the recorder files the framed text as a second user message
 * beside the authored one.
 *
 * It also writes the first space of an indented line as `&#x20;`, and only that one: measured
 * in issue #821, a 96,000-character opening read back with 47 of them, every one opening a
 * line, and replacing them gave the sent bytes exactly. An `&#x20;` inside a line stays as typed.
 *
 * Same rule as `unescapeMarkdown()` in shared/session.ts, which readers of the continuation
 * marker already follow: try the exact text first, and only then this.
 */
function asTyped(text: string): string {
  return text.replace(/\\\n/g, '\n').replace(/\\([!-/:-@[-`{-~])/g, '$1').replace(/(^|\n)&#x20;/g, '$1 ');
}

/** Compare a complete app-authored message with the provider's optional Markdown escaping. */
export function matchesAppPrompt(actual: string, expected: string): boolean {
  actual = actual.replace(/\r\n?/g, '\n');
  expected = expected.replace(/\r\n?/g, '\n');
  return actual === expected || asTyped(actual) === expected;
}

function readFrame(text: string): string | null {
  const identity = continuation(text);
  const header = /^\[\[COS_CONTEXT:(\d{1,6})\]\]\n/.exec(text.slice(identity.length));
  if (!header) return null;
  const end = identity.length + header[0].length + Number(header[1]);
  const boundary = '\n[[/COS_CONTEXT]]\n\n';
  return text.startsWith(boundary, end) ? identity + text.slice(end + boundary.length) : null;
}

export function userPromptText(text: string): string | null {
  text = text.replace(/\r\n?/g, '\n');
  // Exact first: authored text that happens to contain a backslash keeps it, and only a frame
  // that cannot be read as sent is read as one the page escaped.
  const exact = readFrame(text);
  if (exact !== null) return exact;
  const typed = asTyped(text);
  return typed === text ? null : readFrame(typed);
}

/** Gemini can echo the selected connector before the app's length-framed prompt. */
export function geminiConnectorPrompt(value: string): { prompt: string; authored: string; bare: boolean } | null {
  const text = value.trimStart();
  const boundary = /\[\[COS_CONTEXT:|\\\[\\\[COS\\_CONTEXT\\:/.exec(text);
  if (!boundary || boundary.index <= 0 || boundary.index > 165) return null;
  const prefix = text.slice(0, boundary.index);
  const label = prefix.trimEnd(), prompt = text.slice(boundary.index);
  const authored = userPromptText(prompt);
  if (authored === null) return null;
  if (/^@[^\r\n\[\]\\]{1,160}$/.test(label)) return { prompt, authored, bare: false };
  if (!/\s$/.test(prefix) || !/^OneCode Core(?: [^\r\n\[\]\\]{1,147})?$/.test(label)) return null;
  // A bare label is trusted for presentation only if the length-checked frame
  // declares that same connector in its instructions, before any authored text.
  const decoded = readFrame(prompt) !== null ? prompt : asTyped(prompt);
  const instructions = decoded.slice(0, decoded.length - authored.length);
  const declaration = `Current Core connector: ${JSON.stringify(label)}.`;
  return instructions.split('\n').some(line => line.startsWith(declaration)) ? { prompt, authored, bare: true } : null;
}

/** User-facing projection of recorded text. Native Gemini labels are scoped to native user IDs. */
export function recordedUserPromptText(text: string, messageId?: string): string | null {
  return userPromptText(text) ?? (messageId?.startsWith('gemini:') ? geminiConnectorPrompt(text)?.authored ?? null : null);
}

export function prependUserPrompt(text: string, instructions: string): string {
  text = text.replace(/\r\n?/g, '\n');
  instructions = instructions.replace(/\r\n?/g, '\n');
  const authored = userPromptText(text) ?? text;
  const identity = continuation(authored);
  return `${identity}[[COS_CONTEXT:${instructions.length}]]\n${instructions}\n[[/COS_CONTEXT]]\n\n${authored.slice(identity.length)}`;
}
