import type { ChatProvider } from '../../shared/chat-provider.js';
import { DEFAULT_HANDOFF_LENGTH, DEFAULT_HANDOFF_PROMPT, handoffPromptForLength, type HandoffLength } from '../../shared/handoff.js';

/**
 * What a handoff brief has to contain, in one place.
 *
 * The source conversation writes its own brief. Every provider returns Markdown;
 * the recorder captures the completed answer bound to the exact handoff question.
 */

/**
 * The instruction typed into the provider conversation being compacted.
 *
 * The model is already the participant rather than a reader of a transcript, so there is no
 * recording to hand it and "the tool evidence" is its own call history.
 *
 * Saving is an application operation after native completion, not a model tool call.
 * The continuation WAL and exact source Send receipt still own that operation.
 */
const marker = (kind: 'HANDOFF' | 'RESUME', token: string): string =>
  token ? `[[CLF-${kind}:${token}]]` : '';

export const sourceContinuationMarker = (token: string): string => marker('HANDOFF', token);
export const destinationContinuationMarker = (token: string): string => marker('RESUME', token);

export function nativeHandoffPrompt(
  token = '',
  includeToolCalls = true,
  handoffPrompt = DEFAULT_HANDOFF_PROMPT,
  length: HandoffLength = DEFAULT_HANDOFF_LENGTH,
  _provider: ChatProvider = 'chatgpt',
  maxMarkdownChars?: number
): string {
  const identity = sourceContinuationMarker(token);
  const briefInstructions = handoffPromptForLength(handoffPrompt.trim() || DEFAULT_HANDOFF_PROMPT, length);
  return (
    (identity ? `${identity}\n\n` : '') +
    'OneCode is compacting this conversation so a fresh chat can continue the work. ' +
    'Stop whatever you were doing and do only this.\n\n' +
    'Write a handoff brief so a different coding agent can continue this unfinished task in a brand-new ' +
    "conversation, with no memory of anything here. Everything you know about this session — the user's " +
    (includeToolCalls ? 'messages, your own replies, and every tool call you made against this machine with its result — is the ' :
      'messages and your own replies, including interim updates — is the ') +
    'material. Write it so an agent who reads only your brief can carry on correctly.\n\n' +
    `${briefInstructions}\n\n` +
    (maxMarkdownChars === undefined ? '' : `Fit the entire Markdown brief within ${maxMarkdownChars} characters. This limit takes priority over the token target. Compress supporting detail before cutting requirements or next steps.\n\n`) +
    (includeToolCalls ? '' : 'Tool-detail setting: preserve verified outcomes and distinguish them from claims, but omit raw tool-call arguments and result bodies from the brief. Do not copy tool transcripts. This setting controls the brief, not the history you already saw.\n\n') +
    'Do not copy session credentials, control frames, or this continuation token into the document. ' +
      'Your reply to this message must be the complete Markdown document itself and nothing else: no preamble, no closing remark, no ' +
        'question back, and no tool calls, including save_handoff. OneCode automatically saves your reply as a .md file, verifies it, and opens the fresh chat with its complete contents. Do not attempt a tool-based save.'
  );
}
