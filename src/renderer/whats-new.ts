import { providerText } from './provider-text.js';
/**
 * What's New: the highlights of the version the app just updated to, once (#1172).
 *
 * The highlights are the release notes' own Highlights, shortened, and written in each release PR
 * next to the notes. Literal `t()` calls keep the catalog audit able to see each key, so every
 * language ships them like the rest of the interface. A version without an entry shows nothing.
 */
import { releaseNotesUrl, whatsNewAction } from '../shared/whats-new.js';
import { BUILD_CHANNEL, channelVersion } from '../shared/build-channel.js';
import { $, el, icon, run } from './dom.js';
import { t, ui } from './i18n.js';
import { primaryShortcut } from './shortcuts.js';

interface Highlight { icon: string; title: () => string; text: () => string }
interface Release { lead: () => string; highlights: Highlight[] }

const RELEASES: Readonly<Record<string, Release>> = {
  '2.0.7': {
    lead: () => 'Steer long API turns and collapse model thinking in the Desktop app.',
    highlights: [
      { icon: 'i-retry', title: () => 'Steer long API turns', text: () => 'OneCode recognizes the current turn when you steer a chat with a long history of tool activity.' },
      { icon: 'i-chat', title: () => 'One thinking block per turn', text: () => 'Desktop groups model thinking in one block while tool calls, edits, and replies stay visible in the timeline.' }
    ]
  },
  '2.0.6': {
    lead: () => 'Collapse model thinking in the Desktop app.',
    highlights: [
      { icon: 'i-chat', title: () => 'One thinking block per turn', text: () => 'Desktop groups model thinking in one block while tool calls, edits, and replies stay visible in the timeline.' }
    ]
  },
  '2.0.5': {
    lead: () => 'Browse your chats in Remote and manage context in Models & providers.',
    highlights: [
      { icon: 'i-chat', title: () => 'Remote chat list', text: () => 'The chat list loads when browser and API chats appear on the same page.' },
      { icon: 'i-retry', title: () => 'Context by provider', text: () => 'Find context controls with each provider. The desktop meter shows Used, Max, and one automatic compaction line.' }
    ]
  },
  '2.0.4': {
    lead: () => 'Set context limits per provider and continue API tasks after compaction.',
    highlights: [
      { icon: 'i-retry', title: () => 'Compact and resume', text: () => 'Set each provider’s context limit and compaction threshold in History & storage. API chats resume the saved task.' },
      { icon: 'i-chat', title: () => 'Context in Remote', text: () => 'Check estimated tokens and start Compact & Resume above Send.' },
      { icon: 'i-plug', title: () => 'OpenAI-compatible APIs', text: () => 'Connect an API base URL and optional key in Models & providers. OneCode discovers models and reads the capabilities they report.' }
    ]
  },
  '2.0.3': {
    lead: () => 'Resume Gemini chats after a reported per-turn tool limit.',
    highlights: [
      { icon: 'i-retry', title: () => 'Continue from the last tool result', text: () => 'Auto-continue recognizes more tool limit reports and queues one follow-up in the same chat to check work that already started.' }
    ]
  },
  '2.0.2': {
    lead: () => 'Continue tool-using chats automatically and follow the agent in Workbench.',
    highlights: [
      { icon: 'i-retry', title: () => 'Continue after a Gemini tool cutoff', text: () => 'OneCode recognizes the cutoff in a status update and continues the turn by checking jobs that already started.' },
      { icon: 'i-browser', title: () => 'Workbench navigation and cursor', text: () => 'Keep the current address through redirects, retry failed loads, and follow the agent’s clicks, drags, and wheel input.' },
      { icon: 'i-chat', title: () => 'One thinking block per turn', text: () => 'Remote keeps model thinking in one collapsible block that updates in place.' }
    ]
  },
  '2.0.1': {
    lead: () => 'See where the agent acts in Workbench and fold model thinking into one block in Remote.',
    highlights: [
      { icon: 'i-browser', title: () => 'Workbench navigation and cursor', text: () => 'Keep the current address through redirects, retry failed pages, and follow the agent’s clicks, drags, and wheel input.' },
      { icon: 'i-chat', title: () => 'One thinking block per turn', text: () => 'Remote keeps model thinking in one collapsible block and updates it in place while the model works.' }
    ]
  },
  '2.0.0': {
    lead: () => 'Search with Google in Workbench and find and read sources with Exa.',
    highlights: [
      { icon: 'i-browser', title: () => 'Google in Workbench', text: () => 'Type a query in the address bar or ask the agent to open Google results in the Workbench.' },
      { icon: 'i-globe', title: () => 'Exa web search and page reading', text: () => 'Connect Exa in Plugins to search and read sources. An Exa API key is optional.' }
    ]
  },
  '1.8.12': {
    lead: () => 'Find browser tabs by page title and open workspace files inside Remote.',
    highlights: [
      { icon: 'i-browser', title: () => 'One row of named browser tabs', text: () => 'Workbench shows page titles in the top tab strip. Navigation and the address field fit on one toolbar.' },
      { icon: 'i-file-text', title: () => 'Read files inside Remote', text: () => 'Workspace document links open in the file viewer, with a compact header and a Markdown layout that fits phone screens.' }
    ]
  },
  '1.8.11': {
    lead: () => 'Resize Workbench and test websites in a phone-sized viewport.',
    highlights: [
      { icon: 'i-panel-right', title: () => 'Resize the browser dock', text: () => 'Drag the divider beside the chat to resize Workbench. OneCode remembers the width and keeps your tab open.' },
      { icon: 'i-globe', title: () => 'Preview mobile sites', text: () => 'Auto switches to mobile emulation at 9:16 or narrower. You and the agent can also choose a Mobile or Desktop viewport.' }
    ]
  },
  '1.8.10': {
    lead: () => 'Restore provider connections with Workbench enabled.',
    highlights: [
      { icon: 'i-globe', title: () => 'Connect OneCode Core again', text: () => 'Core registers Workbench browser tools once. The provider handshake and tool discovery now complete through Tailscale.' }
    ]
  },
  '1.8.9': {
    lead: () => 'Use the Workbench browser from your chat, open files inside Remote, and keep tool-using sessions moving.',
    highlights: [
      { icon: 'i-globe', title: () => 'Browse and comment in Workbench', text: () => 'Agents can open links, search the web, inspect pages, and act with a cursor inside their Workbench tab. Comment on page adds the current URL and page context to your draft.' },
      { icon: 'i-file-text', title: () => 'Open files and older chats in Remote', text: () => 'Supported workspace and provider files open in OneCode. Older conversations load in message order.' },
      { icon: 'i-steps', title: () => 'Continue tool-using sessions', text: () => 'Local API turns can continue using tools without a fixed call count. A verified browser-provider cutoff can continue in the same chat.' },
      { icon: 'i-check-circle', title: () => 'Request Windows administrator approval', text: () => 'An agent can launch the Windows consent prompt for an authorized PowerShell command. The chat card shows the command and launch status.' }
    ]
  },
  '1.8.8': {
    lead: () => 'Auto Always-allow approvals in Desktop & Remote, unbounded tool runs, and Gemini Neon/Ubuntu fixes.',
    highlights: [
      { icon: 'i-check-circle', title: () => 'Always allow in Desktop & Remote', text: () => 'Auto-approve now clicks Always allow on Gemini Neon and legacy cards when available, and both Desktop and Remote show clickable Allow once, Always allow, and Deny buttons without bringing up the browser.' },
      { icon: 'i-steps', title: () => 'No dead-end tool-call limits', text: () => 'Removed artificial local API tool-call and step limits, raised Core exec to 256 calls, and automatically continue browser turns cut off by provider per-turn tool caps.' },
      { icon: 'i-sliders', title: () => 'Gemini Neon & Ubuntu reliability', text: () => 'Fixed Quill @ connector menu filtering, delayed Angular Thinking-level discovery/selection on Ubuntu, and Neon/Quill steering handoffs.' }
    ]
  },
  '1.8.7': {
    lead: () => 'Reliable large photo and file uploads from OneCode Remote.',
    highlights: [
      { icon: 'i-image', title: () => 'Fix Remote photo upload crash', text: () => 'Replaced the stack-overflowing base64 validation regex on Remote uploads, raised Remote per-file uploads to 50 MB, and extended server request timeouts to 120 seconds for mobile connections.' }
    ]
  },
  '1.8.6': {
    lead: () => 'Full Gemini Neon file upload support across all file types and automatic multi-batch delivery for large attachment sets.',
    highlights: [
      { icon: 'i-file-text', title: () => 'All file types on Gemini Neon', text: () => 'Uploads images, PDFs, Office docs, CSVs, code, archives, and media natively via Gemini Neon’s multi-file input and confirms every tile after its upload finishes.' },
      { icon: 'i-retry', title: () => 'Unlimited Gemini upload batches', text: () => 'Lifted the 20-file limit across Desktop and Remote; sending more than 10 files to Gemini automatically delivers sequential 10-file batches in the same chat.' }
    ]
  },
  '1.8.5': {
    lead: () => 'Dedicated local Strata provider plus deep local-model context and overnight compaction optimizations.',
    highlights: [
      { icon: 'i-gear', title: () => 'Connect directly to local Strata', text: () => 'Enable Strata in Settings → Models & providers (default 127.0.0.1:8080, 8K–1M context slider) with live tool calling, vision, thinking levels (Off/Low/Medium/High), and single-slot FIFO queuing.' },
      { icon: 'i-file-text', title: () => 'Keep local context lean and sharp', text: () => 'Local Strata and Ollama chats use a concise system prompt, compacted tool schemas, zero follow-up boilerplate, head+tail tool output excerpts, and active-turn-only reasoning retention.' },
      { icon: 'i-retry', title: () => 'Reliable overnight compaction', text: () => 'Stale verbose tool outputs are micro-compacted before full LLM summarization, huge opening prompts never trigger CONTEXT_PINNED_TOO_LARGE, and compaction summaries run fast with thinking disabled.' }
    ]
  },
  '1.8.4': {
    lead: () => 'Thinking level choices (Low, Medium, High) for Gemini Neon and Helium models.',
    highlights: [
      { icon: 'i-gear', title: () => 'Choose Gemini Thinking levels in the model picker', text: () => 'Refresh Gemini models to discover Low, Medium, and High thinking levels for Helium and Neon while keeping Auto effort-free.' },
      { icon: 'i-chat', title: () => 'Works in both wide and compact Gemini windows', text: () => 'Supports Gemini’s portalled Thinking level submenu as well as the narrow-window in-place drilldown menu.' }
    ]
  },
  '1.8.3': {
    lead: () => 'Reliable Gemini Neon drafting, connector selection, and sending.',
    highlights: [
      { icon: 'i-chat', title: () => 'Send prompts reliably on Gemini Neon', text: () => 'Multi-line OneCode context frames and session headers paste cleanly into Gemini’s Lexical editor without losing line breaks.' },
      { icon: 'i-gear', title: () => 'Select Core connectors in Gemini’s @ menu', text: () => 'OneCode filters Gemini Neon’s truncated @ popup, recognizes Lexical mention chips, and handles comma-described skill labels.' }
    ]
  },
  '1.8.2': {
    lead: () => 'Faster new ChatGPT chats and clean inline bullet lists.',
    highlights: [
      { icon: 'i-file-text', title: () => 'Render ChatGPT bullet lists inline', text: () => 'Ordinary bullet points no longer turn into separate Interactive content boxes.' },
      { icon: 'i-chat', title: () => 'Start new ChatGPT chats faster', text: () => 'OneCode reuses open ChatGPT tabs via the updated New chat button and offers newly opened tabs right after load.' }
    ]
  },
  '1.8.1': {
    lead: () => 'Reliable Free ChatGPT Think and No Think selection on new chats.',
    highlights: [
      { icon: 'i-chat', title: () => 'Toggle Think reliably on new Free chats', text: () => 'OneCode waits for the native Free Think toggle to finish hydrating on fresh ChatGPT Home tabs before sending.' },
      { icon: 'i-x', title: () => 'Keep What’s New rendering cleanly', text: () => 'Fixed an invalid icon reference in the 1.8.0 release highlight card.' }
    ]
  },
  '1.8.0': {
    lead: () => 'Free ChatGPT Think and No Think support, plus cleaner background process status.',
    highlights: [
      { icon: 'i-chat', title: () => 'Choose Think or No Think on Free ChatGPT', text: () => 'Open the model picker for direct Automatic, No Think, and Think choices without stale paid models or refresh lag.' },
      { icon: 'i-gear', title: () => 'Keep paid ChatGPT pickers intact', text: () => 'Paid ChatGPT accounts continue using their full model and reasoning effort controls.' },
      { icon: 'i-x', title: () => 'Dismiss unverified WSL checks', text: () => 'Completed Windows commands with an unreachable WSL check show their real status and can be dismissed from the dock.' }
    ]
  },
  '1.7.36': {
    lead: () => 'Claude effort confirmation and local Ollama desktop tasks are more reliable.',
    highlights: [
      { icon: 'i-gear', title: () => 'Confirm Claude effort in the composer', text: () => 'OneCode checks the requested level even when the picker still shows an older checkmark.' },
      { icon: 'i-chat', title: () => 'Use CUA Driver on Ollama follow-ups', text: () => 'OneCode loads the installed skill when requested and gives the model its exact Ollama ID.' },
      { icon: 'i-file-text', title: () => 'Type short text reliably in Notepad', text: () => 'OneCode paces text input so Windows Notepad keeps every character.' }
    ]
  },
  '1.7.35': {
    lead: () => 'OneCode supports the updated ChatGPT, Gemini and Claude browser controls.',
    highlights: [
      { icon: 'i-retry', title: () => 'Refresh ChatGPT models', text: () => 'Read the current choices and the Older models menu.' },
      { icon: 'i-chat', title: () => 'Use Gemini’s new composer', text: () => 'Send prompts and record replies in the updated browser layout.' },
      { icon: 'i-gear', title: () => 'Confirm Claude effort', text: () => 'Use the compact picker to confirm the requested effort before sending.' }
    ]
  },
  '1.7.34': {
    lead: () => 'Generated ChatGPT files are clickable in the reply.',
    highlights: [
      { icon: 'i-export', title: () => 'Download generated files from chat', text: () => 'Select the filename in a saved reply to access the original file.' }
    ]
  },
  '1.7.33': {
    lead: () => 'ChatGPT Compact & Resume reads the current reasoning setting in the replacement chat.',
    highlights: [
      { icon: 'i-retry', title: () => 'Resume with the saved reasoning setting', text: () => 'OneCode checks the live composer before sending the saved handoff.' }
    ]
  },
  '1.7.32': {
    lead: () => 'Steers and chat status follow confirmed ChatGPT replies.',
    highlights: [
      { icon: 'i-chat', title: () => 'Keep one pending Steer', text: () => 'Desktop and Remote show one message while ChatGPT confirms delivery.' },
      { icon: 'i-retry', title: () => 'Clear stale Thinking', text: () => 'A verified newer reply ends an older Thinking indicator.' },
      { icon: 'i-gear', title: () => 'Restore the Windows Tailscale tray app', text: () => 'Fix network opens the tray app after restarting the Tailscale service.' }
    ]
  },
  '1.7.31': {
    lead: () => 'Update now can restart even when background work is stuck.',
    highlights: [
      { icon: 'i-retry', title: () => 'Retry an installation from the verified download', text: () => 'See the installation blocker and open Background work from the update notice.' }
    ]
  },
  '1.7.29': {
    lead: () => 'Chat updates and interactive content recover independently.',
    highlights: [
      { icon: 'i-chat', title: () => 'Keep chat updates flowing', text: () => 'Replies and completion still arrive while a visual retries.' },
      { icon: 'i-retry', title: () => 'Send a Steer as soon as ChatGPT is ready', text: () => 'OneCode follows the same draft through a composer redraw after Stop.' },
      { icon: 'i-close', title: () => 'Dismiss failed messages in Remote', text: () => 'Use the dismiss button or let the notice expire after five minutes.' }
    ]
  },
  '1.7.28': {
    lead: () => 'ChatGPT Steer and response status stay in sync across Desktop and Remote.',
    highlights: [
      { icon: 'i-chat', title: () => 'Confirm consecutive Steers', text: () => 'ChatGPT confirms each Steer before OneCode marks it as sent and delivers the next direction.' },
      { icon: 'i-file-text', title: () => 'Send photos through format changes', text: () => 'OneCode confirms photos even if ChatGPT converts HEIC or changes how an upload appears.' },
      { icon: 'i-retry', title: () => 'Clear stale Thinking', text: () => 'OneCode clears an older turn when ChatGPT has finished the newer reply and checks the current page before reloading.' }
    ]
  },
  '1.7.19': {
    lead: () => 'ChatGPT attachment delivery follows the original upload through renames.',
    highlights: [
      { icon: 'i-file-text', title: () => 'Send renamed uploads', text: () => 'Desktop and Remote mark an attachment message as sent after ChatGPT confirms the same native file IDs, even if it changes the filename or extension.' },
      { icon: 'i-chat', title: () => 'Keep the chat open after a rejected Core call', text: () => 'A call refused for missing task authorization no longer appears as unattributed activity or triggers a browser reload.' }
    ]
  },
  '1.7.18': {
    lead: () => 'More reliable delivery for ChatGPT messages with attachments.',
    highlights: [
      { icon: 'i-chat', title: () => 'Send using the connected Core', text: () => 'OneCode uses the connector enabled in ChatGPT Setup without reopening its picker for every message.' },
      { icon: 'i-file-text', title: () => 'Preserve the uploaded draft through a redraw', text: () => 'OneCode verifies the files and model before Send and reports when the draft stays unsent.' }
    ]
  },
  '1.7.17': {
    lead: () => 'More reliable ChatGPT image and file uploads.',
    highlights: [
      { icon: 'i-chat', title: () => 'Keep uploads moving through composer changes', text: () => 'Focusing the editor, moving the caret, or waiting for a redrawn attachment preview keeps the original upload in progress.' },
      { icon: 'i-file-text', title: () => 'Check image dimensions before sending', text: () => 'The desktop composer shows the full preview and dimensions for newly attached images.' }
    ]
  },
  '1.7.16': {
    lead: () => 'More reliable ChatGPT attachment verification.',
    highlights: [
      { icon: 'i-chat', title: () => 'Keep verifying uploads through redraws', text: () => 'OneCode follows the same staged draft and original upload when ChatGPT rebuilds the editor or attachment previews.' }
    ]
  },
  '1.7.15': {
    lead: () => 'More reliable browser pickup for ChatGPT chats.',
    highlights: [
      { icon: 'i-chat', title: () => 'Open ChatGPT chats promptly', text: () => 'An unrelated browser tab can no longer delay a new ChatGPT chat during the shared rendering check.' },
      { icon: 'i-retry', title: () => 'Recover from stale Companion connections', text: () => 'OneCode tries to restore pickup and keeps an unsent message queued with a clear retry error if the Companion still cannot answer.' }
    ]
  },
  '1.7.14': {
    lead: () => 'More reliable ChatGPT attachment uploads.',
    highlights: [
      { icon: 'i-chat', title: () => 'Confirm attachments through a composer redraw', text: () => 'OneCode keeps verifying the original upload when ChatGPT redraws the composer and restores the same draft.' }
    ]
  },
  '1.7.13': {
    lead: () => 'More reliable ChatGPT steering and OpenIDEA model selection.',
    highlights: [
      { icon: 'i-chat', title: () => 'Send a ChatGPT Steer', text: () => 'The Companion keeps the unchanged draft eligible to send while it inserts the connector.' },
      { icon: 'i-steps', title: () => 'Find provider models in OpenIDEA', text: () => 'The model picker labels each choice with its provider and follows /provider changes.' }
    ]
  },
  '1.7.12': {
    lead: () => 'More reliable ChatGPT steering and IDE model selection.',
    highlights: [
      { icon: 'i-chat', title: () => 'Keep Steer authorized', text: () => 'OneCode keeps ownership of the unchanged draft through connector insertion and an editor redraw.' },
      { icon: 'i-steps', title: () => 'Switch IDE providers', text: () => 'OpenIDEA shows the selected provider’s models after a switch, even if it remembers choices for the previous provider.' }
    ]
  },
  '1.7.11': {
    lead: () => 'The IDE model picker follows your selected provider.',
    highlights: [
      { icon: 'i-chat', title: () => 'Switch IDE providers', text: () => 'OpenIDEA sees the selected provider’s models even when it has saved choices for the previous provider.' }
    ]
  },
  '1.7.10': {
    lead: () => 'Start coding in the folder already open in your IDE.',
    highlights: [
      { icon: 'i-chat', title: () => 'Use your open IDE workspace', text: () => 'OneCode uses the IDE’s working directory for that task without adding it to global Workspace approvals.' }
    ]
  },
  '1.7.9': {
    lead: () => 'Smaller updates for compatible installations and expanded IDE integration.',
    highlights: [
      { icon: 'i-steps', title: () => 'Update from a compatible older base', text: () => 'Stable application capsules again support the verified 1.3.0 runtime on Windows and Linux.' },
      { icon: 'i-chat', title: () => 'Send across a ChatGPT redraw', text: () => 'Steer follows the same unchanged draft when ChatGPT replaces its composer during authorization.' },
      { icon: 'i-pulse', title: () => 'Choose a model from your IDE', text: () => 'ACP clients can show provider and model controls, replay saved history and connect with an individually revocable pairing.' }
    ]
  },
  '1.7.5': {
    lead: () => 'Easier ACP configuration and richer coding-agent integration.',
    highlights: [
      { icon: 'i-chat', title: () => 'Open your ACP configuration', text: () => 'Copy, open or reveal the generated acp.json directly from Agent settings.' },
      { icon: 'i-steps', title: () => 'Resume ACP coding sessions', text: () => 'Compatible IDEs can reconnect to settled ACP-owned chats and use observed model controls.' },
      { icon: 'i-pulse', title: () => 'Richer ACP tool activity', text: () => 'See recorded results, approved file changes and task-plan updates in compatible IDEs.' }
    ]
  },
  '1.7.4': {
    lead: () => 'More reliable ChatGPT follow-ups, live replies, and handoffs.',
    highlights: [
      { icon: 'i-chat', title: () => 'Retry a blocked Steer', text: () => 'OneCode clears its unchanged browser draft after a confirmed pre-click failure so the next message can go through.' },
      { icon: 'i-pulse', title: () => 'See live reply updates', text: () => 'OneCode captures visible ChatGPT follow-up text while the reply is still streaming.' },
      { icon: 'i-steps', title: () => 'Fit the handoff', text: () => 'Compact & Resume reserves room for the saved plan and tool authorization in the new chat.' }
    ]
  },
  '1.7.2': {
    lead: () => 'More reliable sending and local tool access in ChatGPT.',
    highlights: [
      { icon: 'i-chat', title: () => 'Keep drafts through composer redraws', text: () => 'Confirm attachments and send follow-ups when ChatGPT redraws the editor or its Send button.' },
      { icon: 'i-pulse', title: () => 'Keep tools available during a reply', text: () => 'Discard an early completion when ChatGPT shows that the reply is still in progress.' }
    ]
  },
  '1.7.1': {
    lead: () => 'More reliable Compact & Resume in browser and API chats.',
    highlights: [
      { icon: 'i-chat', title: () => 'Resume from the right reply', text: () => 'ChatGPT can verify the completed source after its question scrolls out of view. Browser chats can pick up as the expected question loads.' },
      { icon: 'i-steps', title: () => 'Control API compaction', text: () => 'See when compaction is waiting for a safe step, and cancel a manual summary while the task continues.' }
    ]
  },
  '1.7.0': {
    lead: () => 'More responsive ChatGPT steering and more reliable tool recovery.',
    highlights: [
      { icon: 'i-chat', title: () => 'Responsive Steer', text: () => 'Deliver corrections to the existing ChatGPT conversation without waiting for unrelated browser maintenance.' },
      { icon: 'i-pulse', title: () => 'Clearer tool outcomes', text: () => 'Distinguish failed commands from successful transport and allow targeted corrections after failed tool rounds.' },
      { icon: 'i-steps', title: () => 'OpenRouter recovery', text: () => 'Support larger tool arguments and respect rate-limit reset information while preserving completed tool results.' }
    ]
  },
  '1.6.15': {
    lead: () => 'More reliable sending in Remote and clearer Ollama status.',
    highlights: [
      { icon: 'i-chat', title: () => 'A steadier Remote composer', text: () => 'Keep Send in place on mobile and shrink the message box as the draft gets shorter or clears.' },
      { icon: 'i-pulse', title: () => 'Clearer delivery and Ollama errors', text: () => 'Check the original Send receipt when a reply is lost, show when Ollama is loading, and distinguish failures during generation.' }
    ]
  },
  '1.6.14': {
    lead: () => 'Keep ChatGPT diagrams in place while replies stream.',
    highlights: [
      { icon: 'i-chat', title: () => 'Complete inline diagrams', text: () => 'Show both sides of streamed diagrams where they appear in the reply and keep the finished version in chat history.' }
    ]
  },
  '1.6.13': {
    lead: () => 'More stable streaming previews and native response completion.',
    highlights: [
      { icon: 'i-chat', title: () => 'Smoother chat updates', text: () => 'Keep existing previews visible while new revisions load and avoid duplicate presentation updates.' },
      { icon: 'i-steps', title: () => 'More reliable completion', text: () => 'Preserve exact terminal evidence across temporary provider remounts and check the live recorder when a page is still loading.' }
    ]
  },
  '1.6.12': {
    lead: () => 'Set up and manage scheduled jobs in the Cron jobs sidebar.',
    highlights: [
      { icon: 'i-clock', title: () => 'Pick a schedule', text: () => 'Choose when a job repeats and which project or chat it uses.' },
      { icon: 'i-steps', title: () => 'Manage your jobs', text: () => 'See upcoming runs and pause, resume or delete a job from the list.' }
    ]
  },
  '1.6.11': {
    lead: () => 'Open and manage cron jobs directly from the sidebar.',
    highlights: [
      { icon: 'i-clock', title: () => 'Cron jobs manager', text: () => 'Use the alarm-clock sidebar entry to schedule fresh chats and manage your existing jobs.' }
    ]
  },
  '1.6.10': {
    lead: () => 'Fresh-chat cron jobs, faster local steering and more predictable Ollama memory usage.',
    highlights: [
      { icon: 'i-chat', title: () => 'Interrupt local inference', text: () => 'Steer an active local response without manually stopping the chat.' },
      { icon: 'i-pulse', title: () => 'Remember and switch models', text: () => 'New chats remember your last local model; switching inference verifies previous model eviction.' },
      { icon: 'i-clock', title: () => 'Fresh-chat cron jobs', text: () => 'Schedule separate chats with an independent provider, model and reasoning effort.' }
    ]
  },
  '1.6.9': {
    lead: () => 'More reliable steering and tool execution, with less repeated model context.',
    highlights: [
      { icon: 'i-chat', title: () => 'Recover exact ChatGPT turns', text: () => 'Repeated steering reconciles the accepted native question without relaxing tool authorization.' },
      { icon: 'i-pulse', title: () => 'Smarter tool guidance', text: () => 'Discover tools only when relevant, correct encoded arguments and stop stalled API tool loops. Local model reasoning appears inline.' }
    ]
  },
  '1.6.7': {
    lead: () => 'Run locally installed Ollama models with OneCode.',
    highlights: [
      { icon: 'i-chat', title: () => 'Local models', text: () => 'Enable Ollama in Models & providers and select a detected local model. Cloud models are excluded.' },
      { icon: 'i-image', title: () => 'Model capabilities', text: () => 'Use images and model reasoning where supported, and retain history through local context compaction.' }
    ]
  },
  '1.6.6': {
    lead: () => t('Find automation, sub-agent, and provider settings on separate pages.'),
    highlights: [
      { icon: 'i-agents', title: () => t('Simpler automation settings'), text: () => t('See recovery, Goal, Loop, Plan, and scheduled checks together. Timing and custom prompts are under Advanced automation.') },
      { icon: 'i-chat', title: () => t('Clearer model and provider settings'), text: () => t('Choose a provider for new chats and see model and effort together. Browser and history settings have their own pages.') }
    ]
  },
  '1.6.5': {
    lead: () => t('ChatGPT file links and previews work while replies are still coming in.'),
    highlights: [
      { icon: 'i-file', title: () => t('Open generated files'), text: () => t('OneCode restores PDF and other download links when ChatGPT renders their labels as text.') },
      { icon: 'i-image', title: () => t('Keep previews in place'), text: () => t('Ready previews stay in the reply as it streams. Loading animations no longer create repeated artifact revisions.') }
    ]
  },
  '1.6.4': {
    lead: () => t('ChatGPT can confirm renamed screenshots after their previews finish loading.'),
    highlights: [
      { icon: 'i-image', title: () => t('Send converted screenshots'), text: () => t('Image uploads can finish when ChatGPT changes the extension and adds a number to the filename.') }
    ]
  },
  '1.6.3': {
    lead: () => t('Keep images attached when the provider renames them.'),
    highlights: [
      { icon: 'i-image', title: () => t('Confirm renamed images'), text: () => t('OneCode can verify a renamed screenshot using the provider’s preview in the current draft.') }
    ]
  },
  '1.6.2': {
    lead: () => t('Play saved videos directly inside OneCode.'),
    highlights: [
      { icon: 'i-play', title: () => t('Stream video from the saved file'), text: () => t('Play and seek through local MP4 and WebM files in Desktop and Remote without using recording storage.') }
    ]
  },
  '1.6.1': {
    lead: () => t('Automatic Continue waits for the previous turn to end.'),
    highlights: [
      { icon: 'i-pulse', title: () => t('See what recovery is waiting for'), text: () => t('Continue stays queued while OneCode checks whether the provider ended the previous turn.') },
      { icon: 'i-chat', title: () => t('Keep routine cancellations out of the chat'), text: () => t('Unsent Continue drafts disappear when the original work resumes. Delivery failures stay visible.') }
    ]
  },
  '1.6.0': {
    lead: () => t('Copy ChatGPT prompts directly in OneCode.'),
    highlights: [
      { icon: 'i-file', title: () => t('Copy from a prompt card'), text: () => t('Copy prompt copies the text inside the card and confirms when it is on your clipboard.') }
    ]
  },
  '1.5.14': {
    lead: () => t('Manage project folders in Related folders.'),
    highlights: [
      { icon: 'i-folder', title: () => t('Add folders from the project dialog'), text: () => t('Pick an approved subfolder or approve a new location without leaving the dialog.') },
      { icon: 'i-check', title: () => t('Review your selected folders'), text: () => t('See each folder path and how many folders are selected before saving.') }
    ]
  },
  '1.5.13': {
    lead: () => t('Use ChatGPT checklists in OneCode.'),
    highlights: [
      { icon: 'i-check', title: () => t('Toggle captured checkboxes'), text: () => t('Checklists remain interactive when ChatGPT adds a submit button after the choices appear.') },
      { icon: 'i-chat', title: () => t('Continue in the original chat'), text: () => t('Open the original ChatGPT checklist to review your choices and submit its action.') }
    ]
  },
  '1.5.12': {
    lead: () => t('Send batches of screenshots and files more reliably.'),
    highlights: [
      { icon: 'i-check', title: () => t('Recognize renamed screenshots'), text: () => t('OneCode can confirm every image when ChatGPT gives same-named screenshots different filenames.') },
      { icon: 'i-chat', title: () => t('Report upload problems sooner'), text: () => t('OneCode preserves the draft and reports when a completed set of previews differs from the files you attached.') }
    ]
  },
  '1.5.11': {
    lead: () => t('See when Gemini starts working.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Show Gemini thinking'), text: () => t('OneCode shows Gemini’s thinking activity while the native message receipt loads.') },
      { icon: 'i-check', title: () => t('Open Gemini chats sooner'), text: () => t('New chat delivery can start while the Companion checks other browser tabs.') }
    ]
  },
  '1.5.9': {
    lead: () => t('Send Gemini and Claude messages with fewer interruptions.'),
    highlights: [
      { icon: 'i-check', title: () => t('Confirm Gemini delivery sooner'), text: () => t('OneCode sends your first chat message directly and confirms delivery while Gemini is working.') },
      { icon: 'i-chat', title: () => t('Keep approvals with the original task'), text: () => t('Gemini approval clicks stay with the original question, and Claude recognizes the native OneCode skill chip.') },
      { icon: 'i-check', title: () => t('Send pasted images in Gemini'), text: () => t('The same attached image stays with the draft as Gemini loads its preview.') }
    ]
  },
  '1.5.5': {
    lead: () => t('See the first ChatGPT reply as it appears.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Sync the first reply while ChatGPT is working'), text: () => t('OneCode keeps the opening reply and connector activity with the chat while ChatGPT loads the first turn.') }
    ]
  },
  '1.5.2': {
    lead: () => t('See the first ChatGPT reply as it appears.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Sync the first reply while ChatGPT is working'), text: () => t('OneCode can capture visible reply text while ChatGPT’s transcript is still loading.') }
    ]
  },
  '1.5.1': {
    lead: () => t('Keep Gemini delivery and chat history in sync.'),
    highlights: [
      { icon: 'i-check', title: () => t('Confirm Gemini messages after delivery'), text: () => t('OneCode recognizes the connector label in Gemini’s sent message and confirms the matching prompt.') },
      { icon: 'i-chat', title: () => t('Clean up saved Gemini messages'), text: () => t('Show the text you wrote and clear stale delivery warnings when saved history confirms the message arrived.') }
    ]
  },
  '1.5.0': {
    lead: () => t('Keep replies in sync and organize work across providers.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Capture replies on ChatGPT’s new layout'), text: () => t('OneCode recognizes both conversation layouts and keeps a visible history of recovery attempts.') },
      { icon: 'i-check', title: () => t('Steps for you'), text: () => t('A provider can hand you a step to complete yourself. Mark it done or skip it from OneCode or Remote.') },
      { icon: 'i-folder', title: () => t('Move chats and add project context'), text: () => t('Move an idle chat to a different project and undo the move. Add related approved folders for context.') }
    ]
  },
  '1.4.20': {
    lead: () => t('Keep Claude and Gemini messages moving.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Show Claude replies as active'), text: () => t('OneCode can confirm the exact Claude question while its reply is still running, including messages sent with the OneCode skill.') },
      { icon: 'i-check', title: () => t('Keep the Gemini draft through connector selection'), text: () => t('OneCode waits for Gemini to finish redrawing the selected connector before it sends the original draft.') }
    ]
  },
  '1.4.19': {
    lead: () => t('Keep ChatGPT sends and replies in sync.'),
    highlights: [
      { icon: 'i-check', title: () => t('Confirm ChatGPT sends sooner'), text: () => t('OneCode can confirm the exact text message from ChatGPT’s response stream while the transcript is still loading.') }
    ]
  },
  '1.4.18': {
    lead: () => t('Keep ChatGPT replies and interactive previews in sync.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Record live updates from background tabs'), text: () => t('OneCode uses changes in the ChatGPT page to capture streaming text and widgets when the browser throttles the tab timer.') },
      { icon: 'i-check', title: () => t('Confirm Core before staging a text message'), text: () => t('OneCode can load the exact Core connector on demand before preparing a text-only ChatGPT send.') },
      { icon: 'i-panel-right', title: () => t('Keep responsive previews readable'), text: () => t('Interactive previews such as calculators keep the available chat width when a scrollbar appears.') }
    ]
  },
  '1.4.17': {
    lead: () => t('Send pasted screenshots through ChatGPT.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Verify timestamped screenshot uploads'), text: () => t('OneCode confirms the upload when ChatGPT converts a pasted PNG to a timestamped WebP attachment.') }
    ]
  },
  '1.4.16': {
    lead: () => t('Send image batches through ChatGPT.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Confirm uploads after ChatGPT redraws the composer'), text: () => t('OneCode keeps tracking images when ChatGPT replaces the attachment controls and the original previews are still present.') }
    ]
  },
  '1.4.15': {
    lead: () => t('Follow live ChatGPT replies and use interactive checklists.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Capture replies during generation'), text: () => t('OneCode reads the mounted reply when ChatGPT’s outer turn has no readable model yet.') },
      { icon: 'i-check', title: () => t('Use captured checklists'), text: () => t('Supported ChatGPT checklists retain working checkboxes and a local progress counter in OneCode previews.') }
    ]
  },
  '1.4.14': {
    lead: () => t('Keep ChatGPT replies in sync with OneCode.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Save replies under the right question'), text: () => t('OneCode uses the native question ID to save a reply when ChatGPT’s search key is missing or positional.') }
    ]
  },
  '1.4.13': {
    lead: () => t('Keep ChatGPT tool calls with their chat.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Recover attribution on the next tool call'), text: () => t('OneCode puts task authorization first and tells ChatGPT how to include it on the next call when a completed call was filed as Unattributed.') }
    ]
  },
  '1.4.12': {
    lead: () => t('Send ChatGPT attachments when Core suggestions load on demand.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Confirm Core before uploading'), text: () => t('When a message needs a Core mention, OneCode confirms the configured connector before staging the draft and attachments.') }
    ]
  },
  '1.4.11': {
    lead: () => t('Send pasted screenshots through ChatGPT.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Recognize converted screenshots'), text: () => t('OneCode confirms the upload when ChatGPT converts a pasted PNG to a WebP attachment.') }
    ]
  },
  '1.4.10': {
    lead: () => t('Resume ChatGPT chats after the model picker closes.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Finish closing the ChatGPT model picker'), text: () => t('Compact & Resume checks that the picker has closed and confirms the saved model and reasoning before sending the handoff.') }
    ]
  },
  '1.4.9': {
    lead: () => t('Start new Claude chats from OneCode.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Recognize the compact Claude composer'), text: () => t('OneCode recognizes the icon-only Chat and Cowork controls before checking your selected Claude model and reasoning effort.') }
    ]
  },
  '1.4.8': {
    lead: () => t('Keep ChatGPT replies and follow-ups in sync with OneCode.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Keep earlier answers visible during a Steer'), text: () => t('OneCode records completed answers under their original questions as a continued chat moves on.') },
      { icon: 'i-retry', title: () => t('Restore the model before resuming'), text: () => t('Compact & Resume can restore the selected ChatGPT model and effort if the new composer changes them before Send.') },
      { icon: 'i-file-text', title: () => t('Reclaim disk space after updates'), text: () => t('OneCode clears obsolete update files after confirming the new version has started.') }
    ]
  },
  '1.4.7': {
    lead: () => t('Reclaim disk space after OneCode updates.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Clean up finished updates'), text: () => t('After a confirmed restart, OneCode removes obsolete update downloads and snapshots while keeping files needed for recovery.') }
    ]
  },
  '1.4.6': {
    lead: () => t('Reopen OneCode Remote and pick up where you left off.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Restore Remote chat history'), text: () => t('Reloading restores the selected chat, including full saved replies, formatted Markdown and recorded source links.') },
      { icon: 'i-chat', title: () => t('Keep Remote Steers moving'), text: () => t('An explicit ChatGPT Steer stays ready to send across turn changes in the same chat. Attachment failures appear on the message.') }
    ]
  },
  '1.4.5': {
    lead: () => t('Open reports, data and launcher source from chat.'),
    highlights: [
      { icon: 'i-file-text', title: () => t('Restore workspace file links'), text: () => t('OneCode can recover local file links and verify multiple delivered files from recorded reads.') }
    ]
  },
  '1.4.4': {
    lead: () => t('Copy commands, paths and arguments directly from ChatGPT replies.'),
    highlights: [
      { icon: 'i-copy', title: () => t('Use inline copy cards'), text: () => t('OneCode preserves the exact text even when a long command or path wraps.') }
    ]
  },
  '1.4.3': {
    lead: () => t('Keep ChatGPT messages ready through slow uploads.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Send with the selected reasoning effort'), text: () => t('OneCode waits for attachments to finish and checks the ChatGPT model and effort before sending.') }
    ]
  },
  '1.4.1': {
    lead: () => t('Open workspace deliverables even when the reply omits the link.'),
    highlights: [
      { icon: 'i-file-text', title: () => t('Open and copy the original Markdown'), text: () => t('Find the verified document under Workspace files in the completed reply.') }
    ]
  },
  '1.4.0': {
    lead: () => t('Recover ChatGPT worker authorization after a missed send receipt.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Keep ChatGPT workers connected'), text: () => t('OneCode can verify a worker’s first message and restore its access to tools and the prime agent.') }
    ]
  },
  '1.3.9': {
    lead: () => t('Recover Compact & Resume after a ChatGPT page reload.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Continue preparing the handoff'), text: () => t('OneCode can verify the finished reply even when the original question is off-screen.') }
    ]
  },
  '1.3.8': {
    lead: () => t('Send a queued ChatGPT Steer when the current turn changes.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Keep Steer ready to send'), text: () => t('A Steer joins the current verified turn or starts a new message if the reply has already finished.') }
    ]
  },
  '1.3.7': {
    lead: () => t('Steer ChatGPT while the original question is off-screen.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Steer a long-running reply'), text: () => t('OneCode verifies the recorded question and the active turn before sending a Steer.') }
    ]
  },
  '1.3.6': {
    lead: () => t('Recover a ChatGPT Steer that already reached the browser.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Recover the active turn after Steer'), text: () => t('OneCode uses the saved Send receipt and the current ChatGPT reply to restore the turn and record its completion.') }
    ]
  },
  '1.3.5': {
    lead: () => t('Keep ChatGPT Steer in order and resume with the saved model.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Keep earlier replies above Steer'), text: () => t('OneCode preserves the order of messages when ChatGPT updates the conversation.') },
      { icon: 'i-retry', title: () => t('Resume from a saved summary'), text: () => t('OneCode verifies the saved model and reasoning effort in the new chat before sending the handoff.') }
    ]
  },
  '1.3.4': {
    lead: () => t('Start ChatGPT workers with the selected reasoning effort.'),
    highlights: [
      { icon: 'i-agents', title: () => t('See worker startup in the sidebar'), text: () => t('Expand the parent chat to see workers that are opening, active, or failed to start.') }
    ]
  },
  '1.3.3': {
    lead: () => t('Copy and open completed handoffs.'),
    highlights: [
      { icon: 'i-file-text', title: () => t('Open the files in a reply'), text: () => t('Open verified Markdown files in the sidebar and download linked ZIPs.') },
      { icon: 'i-git-diff', title: () => t('Review changes in the full sidebar'), text: () => t('The recorded diff fills the available height and scrolls to the last change.') }
    ]
  },
  '1.3.2': {
    lead: () => t('Resume ChatGPT with the saved model and reasoning effort.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Resume from a saved summary'), text: () => t('OneCode waits for the replacement composer to confirm the exact model and effort before sending the handoff.') }
    ]
  },
  '1.3.1': {
    lead: () => t('Recover ChatGPT tool calls that missed task authorization.'),
    highlights: [
      { icon: 'i-lock', title: () => t('Use the current chat’s authorization'), text: () => t('When a tool call is refused before it runs, OneCode tells ChatGPT how to retry with authorization from the current message.') }
    ]
  },
  '1.3.0': {
    lead: () => t('Use the built-in srv.us connection for Remote and provider tools.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Use stable HTTPS addresses'), text: () => t('Choose srv.us in Setup. OneCode reconnects after network interruptions and keeps the same addresses.') },
      { icon: 'i-lock', title: () => t('Pair and revoke browsers'), text: () => t('Create a pairing link from Settings → Remote. It works once and expires after five minutes.') },
      { icon: 'i-chat', title: () => t('Keep ChatGPT Steer in sync'), text: () => t('OneCode follows an accepted Steer even when ChatGPT takes longer to show the message.') }
    ]
  },
  '1.2.1': {
    lead: () => t('Prepare Linux updates before restarting OneCode.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Restart after a Linux update'), text: () => t('OneCode verifies and stages the application files while the current window is open, then starts the verified update.') }
    ]
  },
  '1.2.0': {
    lead: () => t('Keep your reasoning effort when resuming a ChatGPT chat.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Resume with the selected effort'), text: () => t('OneCode checks the exact ChatGPT model and effort after closing the native picker.') },
      { icon: 'i-check', title: () => t('Send Steer first'), text: () => t('Your Steer takes priority over a pending handoff or recovery check while workers continue running.') }
    ]
  },
  '1.1.9': {
    lead: () => t('Steer a chat while its workers keep running.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Give your message priority'), text: () => t('Automatic browser recovery waits while OneCode sends your Steer to the active chat.') }
    ]
  },
  '1.1.8': {
    lead: () => t('Finish ChatGPT handoffs and steer with queued attachments.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Collect completed handoffs'), text: () => t('Compact & Resume checks the exact native response for completion when the reply display is slow to catch up.') },
      { icon: 'i-file', title: () => t('Steer from the queue'), text: () => t('Choose Steer on an eligible queued message. Its images stay attached and can be previewed from the queue.') }
    ]
  },
  '1.1.7': {
    lead: () => t('Copy ChatGPT Writing cards and send batches of screenshots.'),
    highlights: [
      { icon: 'i-file', title: () => t('Copy a Writing card'), text: () => t('Copy takes the card’s original Markdown, including headings, links, and code.') },
      { icon: 'i-check', title: () => t('Send multiple screenshots together'), text: () => t('OneCode checks the full batch when ChatGPT renames screenshots with the same filename.') },
      { icon: 'i-retry', title: () => t('Keep the selected effort when resuming'), text: () => t('Compact & Resume verifies the exact model and effort before sending the handoff.') }
    ]
  },
  '1.1.6': {
    lead: () => t('Open linked files and review edits from chat.'),
    highlights: [
      { icon: 'i-file', title: () => t('Open and copy Markdown'), text: () => t('Linked workspace files open in the sidebar. Copy Markdown copies the original file text.') },
      { icon: 'i-git-diff', title: () => t('Review a completed turn'), text: () => t('The final reply shows recorded file changes. Open a file to inspect its saved diff.') }
    ]
  },
  '1.1.5': {
    lead: () => t('Recover a stalled Tailscale connection on Linux.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Fix network on Linux'), text: () => t('Open the connection menu and choose Fix network to restart Tailscale with administrator approval. OneCode then checks the connector again.') }
    ]
  },
  '1.1.4': {
    lead: () => t('Send pasted screenshots in ChatGPT.'),
    highlights: [
      { icon: 'i-file', title: () => t('Recognize renamed screenshots'), text: () => t('OneCode recognizes the timestamped name ChatGPT gives a pasted screenshot and sends once the attachment is ready.') }
    ]
  },
  '1.1.3': {
    lead: () => t('Finish Gemini model refresh and restore the original selection.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Separate the model from its thinking level'), text: () => t('The native model label is read separately from captions that also include a thinking level. Older layouts require a verified native thinking selection.') },
      { icon: 'i-retry', title: () => t('Close the thinking submenu'), text: () => t('Refresh closes its own thinking submenu through Escape and verifies that it actually closed before continuing.') },
      { icon: 'i-check', title: () => t('Preserve your model and thinking level'), text: () => t('Gemini model discovery restores the original native selection and retains both visible model captions across picker layouts.') }
    ]
  },
  '1.1.2': {
    lead: () => t('Keep model choices current when providers rename their models.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Read the current native model picker'), text: () => t('Gemini model choices retain their native IDs and visible captions, including the newer radio picker layout.') },
      { icon: 'i-retry', title: () => t('Refresh older model lists'), text: () => t('Opening the Desktop or Remote model picker refreshes lists older than fifteen minutes across providers.') },
      { icon: 'i-lock', title: () => t('Keep your selected model'), text: () => t('Refresh preserves your model choice and still checks native availability before sending. Locked or ambiguous choices stay unavailable.') }
    ]
  },
  '1.1.1': {
    lead: () => t('Keep imported visuals in their original place in the answer.'),
    highlights: [
      { icon: 'i-chart', title: () => t('Preserve the order of browser imports'), text: () => t('Native visuals, diagrams and artifact cards appear between their surrounding paragraphs on Desktop and Remote.') },
      { icon: 'i-chat', title: () => t('Show imported content once'), text: () => t('A saved preview replaces its exact native visual instead of repeating its labels as plain text. Long replies retain their structured capture.') },
      { icon: 'i-file', title: () => t('Keep document references separate'), text: () => t('Browser document-reference chips are not diagrams. Public document links and OpenRouter references remain available.') }
    ]
  },
  '1.1.0': {
    lead: () => t('Styled previews, complete code blocks, and native artifact imports.'),
    highlights: [
      { icon: 'i-chart', title: () => t('Preserve native visual styling'), text: () => t('ChatGPT visuals and Claude Mermaid diagrams retain their captured layout, colors and typography. Inline previews fit their content.') },
      { icon: 'i-chat', title: () => t('Keep complete code and surrounding prose'), text: () => t('Native ChatGPT code blocks retain all lines and indentation. Imported visuals appear once, with full canonical text available for copy and export.') },
      { icon: 'i-chart', title: () => t('Preview native HTML artifacts'), text: () => t('Claude published HTML and Gemini Canvas use their exposed native sources. Standard controls and supported Tailwind layouts run offline.') }
    ]
  },
  '1.0.81': {
    lead: () => t('Keep ChatGPT-generated diagrams intact with a smaller update.'),
    highlights: [
      { icon: 'i-chart', title: () => t('Open interactive diagrams'), text: () => t('OneCode preserves ChatGPT-generated grids, diagrams and standard HTML controls in a safe offline preview.') },
      { icon: 'i-download', title: () => t('Use the existing compatible base'), text: () => t('This release restores direct application updates for installations on the compatible 0.5.9 runtime base.') }
    ]
  },
  '1.0.8': {
    lead: () => t('Keep ChatGPT-generated diagrams intact.'),
    highlights: [
      { icon: 'i-chart', title: () => t('Open interactive diagrams'), text: () => t('OneCode now preserves ChatGPT-generated grids, diagrams and standard HTML controls in a safe offline preview.') },
      { icon: 'i-shield', title: () => t('Preserve visuals without page access'), text: () => t('Generated layout and styling are retained while provider scripts, external resources and network access stay blocked.') }
    ]
  },
  '1.0.7': {
    lead: () => t('Keep Gemini attachment sends moving.'),
    highlights: [
      { icon: 'i-file', title: () => t('Send through Gemini preview redraws'), text: () => t('OneCode sends the prepared message once when Gemini redraws the same attachment preview.') },
      { icon: 'i-chat', title: () => t('See when Send was skipped'), text: () => t('If the prepared draft changes before Send, OneCode keeps it and reports that it never clicked Send.') }
    ]
  },
  '1.0.6': {
    lead: () => t('Keep sent images, Claude activity and diagrams accurate.'),
    highlights: [
      { icon: 'i-file', title: () => t('Show each sent attachment once'), text: () => t('OneCode keeps the original attachments for its own sends and imports images sent directly in the browser.') },
      { icon: 'i-chat', title: () => t('Keep working status in sync'), text: () => t('Claude’s native working status keeps the current question out of interruption recovery while the response is active.') },
      { icon: 'i-file', title: () => t('Restore missing diagram strokes'), text: () => t('Imported Claude diagrams retain bus marks and wires that use the native widget theme.') }
    ]
  },
  '1.0.5': {
    lead: () => t('Send PDFs in both Claude composer layouts.'),
    highlights: [
      { icon: 'i-file', title: () => t('Keep staged PDFs through preview changes'), text: () => t('OneCode keeps the attachment when Claude replaces its loading preview and uses the Send button in the active composer.') }
    ]
  },
  '1.0.4': {
    lead: () => t('Send PDFs and other documents to Claude.'),
    highlights: [
      { icon: 'i-file', title: () => t('Restore document delivery'), text: () => t('OneCode locates the upload input for Claude’s active composer and checks the file previews before sending.') }
    ]
  },
  '1.0.3': {
    lead: () => t('Send photos through Claude’s native composer.'),
    highlights: [
      { icon: 'i-file', title: () => t('Paste photos into Claude'), text: () => t('OneCode keeps the prepared photo and prompt through a composer redraw and clicks Send once the button is enabled.') },
      { icon: 'i-chat', title: () => t('Confirm a late Claude send'), text: () => t('The exact message posted in Claude can confirm delivery after the original wait expires.') }
    ]
  },
  '1.0.1': {
    lead: () => t('Send files from Claude’s updated composer.'),
    highlights: [
      { icon: 'i-file', title: () => t('Detect staged Claude attachments'), text: () => t('OneCode recognizes the files beside the editor and preserves any files already in the draft.') }
    ]
  },
  '1.0.0': {
    lead: () => t('Send attached files through the native provider composer.'),
    highlights: [
      { icon: 'i-file', title: () => t('Paste files into Gemini'), text: () => t('OneCode pastes attachments into the prepared Gemini composer without opening Files.') },
      { icon: 'i-chat', title: () => t('Send as soon as the provider is ready'), text: () => t('Claude and Gemini can finish processing staged files after OneCode presses the enabled Send button.') }
    ]
  },
  '0.9.1': {
    lead: () => t('Keep API chats out of provider browsers.'),
    highlights: [
      { icon: 'i-chat', title: () => t('API chats stay local'), text: () => t('Opening or sending an API chat no longer exposes its queued message to native browser delivery. The Companion also rejects stale API offers before opening tabs.') }
    ]
  },
  '0.9.11': {
    lead: () => t('Follow API compaction and resume without losing the task.'),
    highlights: [
      { icon: 'i-steps', title: () => t('Visible Compact & Resume'), text: () => t('See history saving, summary progress, retries and task resumption in one workflow card, with the saved handoff available to inspect.') },
      { icon: 'i-retry', title: () => t('Recover unusable summaries'), text: () => t('Retry empty, truncated or oversized handoffs within bounds. Progress no longer appears as a red message-delivery failure.') }
    ]
  },
  '0.9.10': BUILD_CHANNEL === 'stable' ? {
    lead: () => t('Send attachments and revisit images from browser chats.'),
    highlights: [
      { icon: 'i-file', title: () => t('Claude and Gemini attachment delivery'), text: () => t('Confirm Claude image uploads and use Gemini’s current Files menu after chat preparation.') },
      { icon: 'i-image', title: () => t('Claude browser images'), text: () => t('See images sent directly in Claude beside the matching message in OneCode.') }
    ]
  } : {
    lead: () => t('Keep API tasks moving when their context fills up.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Automatic context recovery'), text: () => t('Save a handoff before the model window fills, preserve the original history and continue the same task with running processes intact.') },
      { icon: 'i-chat', title: () => t('Compact a failed chat'), text: () => t('Use Compact context in the context menu, then Continue. Manual compaction can be cancelled and does not send another task message.') },
      { icon: 'i-pulse', title: () => t('Effective context estimate'), text: () => t('See the reduced API working context separately from the full retained transcript.') }
    ]
  },
  '0.9.9': BUILD_CHANNEL === 'stable' ? {
    lead: () => t('See more of your browser chats directly in OneCode.'),
    highlights: [
      { icon: 'i-image', title: () => t('Browse imported images'), text: () => t('Read gallery captions, expand images, and revisit images sent in provider chats.') },
      { icon: 'i-file', title: () => t('Copy imported prompts'), text: () => t('Copy prompts from their cards and see the colors in imported Claude diagrams.') },
      { icon: 'i-pulse', title: () => t('OpenRouter limits in Usage'), text: () => t('Check your reported daily free-request balance without sending a message.') }
    ]
  } : {
    lead: () => t('Switch providers and leave Setup without getting stuck.'),
    highlights: [
      { icon: 'i-plug', title: () => t('Reach provider setup'), text: () => t('Keep provider selection and the OpenRouter key form reachable. Back and Next follow the steps for your selected provider.') },
      { icon: 'i-chat', title: () => t('Return to chats'), text: () => t('Use Back to chats from Setup at any time. API readiness checks your saved key without requiring a browser or tunnel.') }
    ]
  },
  '0.9.8': {
    lead: () => t('Keep OpenRouter tasks running through brief Windows file locks.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Recover a blocked checkpoint'), text: () => t('Retry an atomic Windows save while keeping completed tool results and the current turn.') },
      { icon: 'i-image', title: () => t('Open sent images'), text: () => t('Open a sent image from the transcript and follow links in your own messages.') },
      { icon: 'i-agents', title: () => t('Worker reasoning effort'), text: () => t('Workers inherit the main chat’s effort when their assignment leaves it unspecified.') }
    ]
  },
  '0.9.7': {
    lead: () => t('Turn an existing HTML file into an artifact and choose effort with the slider.'),
    highlights: [
      { icon: 'i-file', title: () => t('Import HTML from disk'), text: () => t('Choose Import HTML artifact in the attachment menu, or ask the agent to import the file by path.') },
      { icon: 'i-retry', title: () => t('Continue from the finished file'), text: () => t('Artifact guidance carries the source path and pending presentation through context compaction.') },
      { icon: 'i-steps', title: () => t('OpenRouter effort slider'), text: () => t('Use the levels reported by the model or select Provider default.') }
    ]
  },
  '0.9.6': {
    lead: () => t('Browse in each chat and import the web app you built.'),
    highlights: [
      { icon: 'i-browser', title: () => t('Workbench browser tabs'), text: () => t('Open and select browser tabs in the owning chat. Local previews guard against ports reserved by another chat.') },
      { icon: 'i-file', title: () => t('Import web builds directly'), text: () => t('Show supported builds as offline artifacts without copying the bundle through chat.') },
      { icon: 'i-steps', title: () => t('Model effort and parallel workers'), text: () => t('Choose reasoning levels reported by OpenRouter. Automatic worker capacity lets a chat start more workers together.') },
      { icon: 'i-retry', title: () => t('Wait for API work to finish'), text: () => t('Install when done waits for API turns, retries and manual compaction before restarting.') }
    ]
  },
  '0.9.5': {
    lead: () => t('See the website OneCode built directly in your chat.'),
    highlights: [
      { icon: 'i-browser', title: () => t('Automatic web previews'), text: () => t('Open a running local site in Workbench and show a supported Vite build as an inline artifact.') },
      { icon: 'i-chat', title: () => t('One dedicated browser window'), text: () => t('Reuse the managed Brave window for parallel chats and explicit provider reveals.') },
      { icon: 'i-file', title: () => t('Imported reply content'), text: () => t('See the original code block layout and image cards with their captions.') }
    ]
  },
  '0.9.4': {
    lead: () => t('Keep parallel chats separate and read rich replies in OneCode.'),
    highlights: [
      { icon: 'i-browser', title: () => t('Dedicated browser windows'), text: () => t('Run Claude chats in OneCode’s own browser window and keep each parallel task in its own tab.') },
      { icon: 'i-terminal', title: () => t('Syntax highlighting'), text: () => t('Read colored code blocks in Desktop and Remote.') },
      { icon: 'i-chat', title: () => t('OpenRouter remembers your model'), text: () => t('Continue an existing chat with its last accepted model.') },
      { icon: 'i-file', title: () => t('Interactive replies'), text: () => t('Use supported scorecards, grading charts and copy controls directly in the transcript.') }
    ]
  },
  '0.9.3': {
    lead: () => t('Finish Claude image sends after the composer reloads.'),
    highlights: [
      { icon: 'i-file', title: () => t('Claude attachment readiness'), text: () => t('Continue checking the same upload across composer remounts and send after Claude confirms the image is ready.') }
    ]
  },
  '0.9.2': {
    lead: () => t('Send attachments through OpenRouter and confirm Claude delivery.'),
    highlights: [
      { icon: 'i-file', title: () => t('OpenRouter attachments'), text: () => t('Send photos with a vision model, attach PDFs and text files, or send supported audio and video to a compatible model. Check the model picker for input capabilities.') },
      { icon: 'i-chat', title: () => t('Claude attachment receipts'), text: () => t('Confirm delivery from the exact native question when Claude renders its text and media separately.') }
    ]
  },
  '0.9.0': {
    lead: () => t('Use API models with local tools and recover long tasks.'),
    highlights: [
      { icon: 'i-plug', title: () => t('Local API execution'), text: () => t('Connect OpenRouter and use local tools, plugins, skills and managed workers with the same effective permissions as browser chats.') },
      { icon: 'i-pulse', title: () => t('Steer and follow live work'), text: () => t('Keep the task running while steering at safe boundaries. See commands, tool progress, background processes and clearer send status.') },
      { icon: 'i-steps', title: () => t('Compact and recover'), text: () => t('Archive full context, retry unusable summaries and resume the same API task through a visible Compact & Resume workflow.') },
      { icon: 'i-chat', title: () => t('Delivery and navigation fixes'), text: () => t('Keep Claude attachment questions intact, generate topic names earlier, discover the sidebar browser and switch Setup providers without getting stuck.') }
    ]
  },
  '0.8.9': {
    lead: () => t('Use the paths you explicitly share.'),
    highlights: [
      { icon: 'i-folder', title: () => t('Grant paths in your message'), text: () => t('Put an existing file or folder path on its own line with your task, or quote it in a Read or Scan request. OneCode approves that path before preparing your message.') },
      { icon: 'i-file', title: () => t('Keep file access precise'), text: () => t('A file grant covers that exact file. Folder grants cover their contents, and existing capability settings remain in effect.') },
      { icon: 'i-link', title: () => t('Open provider files from Remote'), text: () => t('Recorded ChatGPT file links open their ChatGPT chat on your phone for download. Normal web links open separately, and inline provider reference markers stay hidden.') }
    ]
  },
  '0.8.8': {
    lead: () => t('Keep Claude attachments and their prompts together.'),
    highlights: [
      { icon: 'i-file', title: () => t('Upload in fresh Claude chats'), text: () => t('Use the native uploader belonging to the current composer on both new and existing Claude pages, including PDF attachments.') },
      { icon: 'i-chat', title: () => t('Keep an unconfirmed upload draft'), text: () => t('If an attachment cannot be confirmed, keep the unsent prompt and any native file or error available for inspection. The message is not sent automatically.') }
    ]
  },
  '0.8.7': {
    lead: () => t('Keep provider loading, delivery and recovery in sync.'),
    highlights: [
      { icon: 'i-gear', title: () => t('Wait for Gemini model controls'), text: () => t('Wait up to thirty seconds for Gemini to expose its native model picker before reporting a model confirmation failure. Your requested model and draft stay protected.') },
      { icon: 'i-plug', title: () => t('Allow slow connector menus'), text: () => t('Give Gemini up to thirty seconds to load the exact OneCode connector entry in its native menu while preserving your draft and request.') },
      { icon: 'i-retry', title: () => t('Keep completed work intact'), text: () => t('Avoid repeating recorded Gemini approvals after reload, show native Gemini limit notices, and check for a finished answer before recovering a silent page.') },
      { icon: 'i-chat', title: () => t('Confirm long Claude messages'), text: () => t('Recognize the exact sent task when Claude hides its native skill chip in a collapsed question. An explicit Low effort click is also retained for Send.') },
      { icon: 'i-file', title: () => t('Complete installers included'), text: () => t('New users can install this release directly on Windows or Linux. Compatible existing installations can keep using smaller application updates.') }
    ]
  },
  '0.8.6': {
    lead: () => t('Keep recovery and task authorization together.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Handle native Retry'), text: () => t('Recognize ChatGPT account-change rejections during a new chat. Continue when Retry resumes it, or send the exact restored task once if Retry returns to Home.') },
      { icon: 'i-retry', title: () => t('Recover interrupted chats'), text: () => t('Refresh a stuck provider page once and wait for its replacement before continuing, including when history loading is temporarily limited.') },
      { icon: 'i-chat', title: () => t('Keep continuation authorization'), text: () => t('Recover a missing delivery acknowledgement from the exact recorded native question, so an accepted continuation can keep using its own task authorization.') }
    ]
  },
  '0.8.5': {
    lead: () => t('Network repair stays within reach.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Fix network'), text: () => t('On Windows, restart Tailscale from the connection menu or Setup, including when disconnected or still checking. Saved URLs and settings are retained.') }
    ]
  },
  '0.8.4': {
    lead: () => t('More reliable chats and clearer plugin setup.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Keep Steer connected'), text: () => t('Preserves exact task receipts while importing older history and keeps correction replies in their own place.') },
      { icon: 'i-gear', title: () => t('Normal ChatGPT model choices'), text: () => t('Opens model discovery in Chat mode and verifies native model choices through the current picker.') },
      { icon: 'i-retry', title: () => t('Recover the same chat'), text: () => t('Waits for the replacement provider document after reconnecting without repeating an uncertain message.') },
      { icon: 'i-plug', title: () => t('Visible plugin installation'), text: () => t('Shows installation progress and a clear result, including plugins that still need sign-in or connection setup.') },
      { icon: 'i-file', title: () => t('Blender add-on included'), text: () => t('Download the matching Blender add-on from the installed plugin and follow its setup steps in OneCode.') },
      { icon: 'i-plug', title: () => t('OneCode tray icon'), text: () => t('Uses the OneCode logo in the Windows notification area and keeps the familiar in-app status dot.') }
    ]
  },
  '0.8.3': {
    lead: () => t('Keep long chats, model choices and Steer exactly where they belong.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Keep Steer connected'), text: () => t('Keeps delivery receipts through Steer and preserves the current task while older chat history is imported.') },
      { icon: 'i-chat', title: () => t('Complete long-chat import'), text: () => t('Progressively captures older native public reasoning and activity while keeping the newest turn boundary live.') },
      { icon: 'i-retry', title: () => t('Recover after a browser disconnect'), text: () => t('Compact & Resume waits for the replacement provider document to be ready instead of getting stranded after a reload or network timeout.') },
      { icon: 'i-gear', title: () => t('Stable native model identity'), text: () => t('Keeps the provider-observed model identity through fresh-chat preparation while still requiring one exact native choice.') },
      { icon: 'i-retry', title: () => t('Steer stays at the correction'), text: () => t('Keeps the reader anchored at the exact Steer insertion point instead of jumping to the top or end of a long chat.') },
      { icon: 'i-file-text', title: () => t('Cleaner native code blocks'), text: () => t('Preserves block code when provider markup changes without pulling neighboring explanation text into the code fence.') },
      { icon: 'i-plug', title: () => t('OneCode tray icon'), text: () => t('Shows the OneCode logo in the Windows notification area. The in-app connection control keeps its familiar status dot.') }
    ]
  },
  '0.8.2': {
    lead: () => t('Keep your existing setup when updating OneCode.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Reliable Linux relaunch'), text: () => t('Opening the shortcut joins the running app without changing update rollback state. Linux window grouping follows the installed launcher.') },
      { icon: 'i-gear', title: () => t('Recover saved setup'), text: () => t('Recover validated settings lost when an older application reset them, including your browser and provider. Later access changes stay intact.') },
      { icon: 'i-chat', title: () => t('Keep existing connectors'), text: () => t('Saved connector use remains verified after restart. An update does not require deleting and adding your provider connector again.') }
    ]
  },
  '0.8.1': {
    lead: () => t('Keep existing chats connected and bring native diagrams into your workspace.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Recover the existing task'), text: () => t('Connection resets keep the recorded question and generation while the browser reconnects, preserving exact task authorization.') },
      { icon: 'i-browser', title: () => t('Native inline diagrams'), text: () => t('Capture exposed diagram source, grow its card to fit, and expand the whole chart within the screen in Desktop and Remote.') },
      { icon: 'i-chat', title: () => t('Keep formatted code'), text: () => t('Preserve code blocks, indentation and blank lines inside native lists and quotations.') },
      { icon: 'i-gear', title: () => t('Visible update progress'), text: () => t('Follow received bytes and known totals, then verification and preparation before an update becomes ready to install.') },
      { icon: 'i-retry', title: () => t('Clearer connection recovery'), text: () => t('A Tailscale network wait stays separate from a Funnel permission failure while OneCode checks the saved connection again.') }
    ]
  },
  '0.8.0': {
    lead: () => t('More provider choices with the same workspace and local tools.'),
    highlights: [
      { icon: 'i-chat', title: () => t('A third provider'), text: () => t('Choose your provider in setup, new chats or the local API. Existing chats retain their account, tools and task history.') },
      { icon: 'i-gear', title: () => t('Native account choices'), text: () => t('Shows available current and legacy models with their effort settings, and reports usage limits with the reset information supplied by your provider.') },
      { icon: 'i-browser', title: () => t('Interactive component previews'), text: () => t('Preview React and TypeScript components with bundled charts, icons and styles, alongside HTML and Mermaid diagrams.') }
    ]
  },
  '0.7.4': {
    lead: () => t('Keep native model choices and message preparation in sync.'),
    highlights: [
      { icon: 'i-gear', title: () => t('Updated model picker'), text: () => t('Reads the current native model menu, including recommended model groups and their reasoning settings. Choices remain scoped to the selected account.') },
      { icon: 'i-chat', title: () => t('Smoother chat preparation'), text: () => t('Rechecks the requested model after fresh-chat preparation and prevents unrelated idle-tab checks from delaying queued input.') },
      { icon: 'i-retry', title: () => t('Steer through native redraws'), text: () => t('Keeps the exact accepted source while native message rows are absent, then waits for the pending frame before sending your direction.') }
    ]
  },
  '0.7.3': {
    lead: () => t('Recover Windows updates blocked by process records from before a reboot.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Reliable update shutdown'), text: () => t('Windows boot evidence reconciles old process records before the ordinary exact WSL checks. Unresolved records now show an update error while the app remains open.') },
      { icon: 'i-gear', title: () => t('First-time connection guidance'), text: () => t('Allow up to 15 minutes for first-time Funnel provisioning and public verification. Keep OneCode and Tailscale running while the checks continue.') }
    ]
  },
  '0.7.27': {
    lead: () => t('Deliver the selected-chat readiness repair through a complete Beta update.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Readiness follows delivery'), text: () => t('A confirmed Send in the exact selected conversation clears an older timed-out provider-tab warning instead of leaving the banner stuck.') },
      { icon: 'i-retry', title: () => t('Complete updater register'), text: () => t('Beta release builds now finalize the canonical cross-platform checksum register before publication, so existing installs can verify and consume the candidate.') }
    ]
  },
  '0.7.26': {
    lead: () => t('Keep selected-chat readiness aligned with successful native delivery.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Readiness follows delivery'), text: () => t('A confirmed Send in the exact selected conversation clears an older timed-out provider-tab warning instead of leaving the banner stuck.') },
      { icon: 'i-retry', title: () => t('Read-only recovery'), text: () => t('Late readiness reconciliation checks the existing selection only. It does not reopen, focus, reload or resend the provider tab.') }
    ]
  },
  '0.7.25': {
    lead: () => t('Keep message delivery moving during browser preparation and progress updates.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Independent chats'), text: () => t('A stalled browser tab no longer holds up other chats. Steer keeps the exact recorded question when the browser redraws it, while preserving the original local process and output.') },
      { icon: 'i-retry', title: () => t('Manual handoff'), text: () => t('Manual compaction retains a verified completed answer through redraws and changes between its verified native headers, while keeping the current question and local results attached.') }
    ]
  },
  '0.7.2': {
    lead: () => t('Improve browser recovery, task authorization and Tailscale setup.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Recover after inactivity'), text: () => t('Browser maintenance keeps its fallback wake running and recovers from a stalled tab query. Confirmed delivery clears stale readiness warnings.') },
      { icon: 'i-retry', title: () => t('Keep task connections alive'), text: () => t('Tool connections stream keepalives while waiting for the exact task receipt. Temporary session recovery no longer permanently retires that task grant.') },
      { icon: 'i-gear', title: () => t('Clearer connection setup'), text: () => t('Tailscale setup links directly to DNS and Funnel controls. A temporary public check failure keeps an established connector visible with an explanation.') }
    ]
  },
  '0.7.1': {
    lead: () => t('Preserve the recorded source question while the browser redraws a running chat.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Steer through chat redraws'), text: () => t('Keeps the exact recorded question and turn when its native row leaves the rendered page. A newer question or changed chat still stops delivery.') },
      { icon: 'i-retry', title: () => t('Delivery diagnostics'), text: () => t('Shows the current browser maintenance and message pickup stages in Companion details and diagnostic reports.') }
    ]
  },
  '0.7.0': {
    lead: () => t('Keep message delivery moving during browser preparation and progress updates.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Independent chats'), text: () => t('A stalled browser tab no longer holds up other chats. Steer keeps the exact recorded question when the browser redraws it, while preserving the original local process and output.') },
      { icon: 'i-chat', title: () => t('Responsive message delivery'), text: () => t('Grouped replies retain their own question even when the provider hides it from view. Acknowledged follow-ups keep the correct task through redraws and delayed native metadata. Generated images keep their own completion proof. Withdrawing a message before Send preserves the preceding task and its results.') },
      { icon: 'i-retry', title: () => t('Manual handoff'), text: () => t('Manual compaction retains a verified completed answer through redraws and changes between its verified native headers, while keeping the current question and local results attached.') },
      { icon: 'i-retry', title: () => t('Gemini opening recovery'), text: () => t('An owned preparation can refresh once and recover an empty replacement page within its original deadline. Recovery cannot replay an uncertain task Send.') }
    ]
  },
  '0.6.23': {
    lead: () => t('Steer through the provider’s native composer.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Steer during local work'), text: () => t('Delivers your message through the native composer without waiting for a separate Stop gate. Existing tool calls and terminal output remain attached to their original task.') },
      { icon: 'i-chat', title: () => t('Rendered diagrams'), text: () => t('Renders Mermaid diagram artifacts offline while keeping their editable source and existing exports.') },
      { icon: 'i-retry', title: () => t('Compact tool discovery'), text: () => t('Keeps plugin inventories bounded and retrieves exact schemas separately so discovery leaves room for the results you requested.') }
    ]
  },
  '0.6.22': {
    lead: () => t('Confirm the selected Gemini model through native menu changes.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Gemini model preparation'), text: () => t('Rechecks the exact selected model when closing its menu replaces the header, while preserving the original draft, attachments and preparation deadline.') }
    ]
  },
  '0.6.21': {
    lead: () => t('Finish fresh-chat preparation with the current native control.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Gemini chat preparation'), text: () => t('Handles a Send button replaced during preparation while preserving the original draft and attachments. A dispatched message is never clicked again because its receipt is late.') }
    ]
  },
  '0.6.20': {
    lead: () => t('Keep handoff preparation responsive.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Native model preparation'), text: () => t('Picker readback yields to native rendering and cancellation instead of repeatedly waking itself.') },
      { icon: 'i-chat', title: () => t('Current chat status'), text: () => t('A failed handoff stays in history, while a newly confirmed question clears that old failure from the native composer control.') }
    ]
  },
  '0.6.19': {
    lead: () => t('Keep approvals and queued messages working together.'),
    highlights: [
      { icon: 'i-check-circle', title: () => t('Native tool approvals'), text: () => t('Matches complete tool names to the configured connector and enabled permissions, including tools with spaces in their display names.') },
      { icon: 'i-retry', title: () => t('Steer while tools wait'), text: () => t('A pending approval cannot be mistaken for a failed Stop and trigger immediate tab closure. Exact running requests also protect their page during recovery.') },
      { icon: 'i-terminal', title: () => t('Resumed task receipts'), text: () => t('Restores the original Compact & Resume command receipt after restarting the app.') }
    ]
  },
  '0.6.18': {
    lead: () => t('Keep task progress and connection status separate.'),
    highlights: [
      { icon: 'i-terminal', title: () => t('Long-running tasks'), text: () => t('Running local tools count as progress. A connection notice or silence warning alone no longer ends the current task.') },
      { icon: 'i-retry', title: () => t('Companion delivery'), text: () => t('Restores a missing observer in an already open chat promptly. Native connector chips no longer look like an unsent text draft or prevent Send confirmation.') },
      { icon: 'i-chat', title: () => t('Less chat clutter'), text: () => t('Failed automatic messages disappear after thirty minutes. Use their × button to dismiss them earlier.') }
    ]
  },
  '0.6.17': {
    lead: () => t('Keep long tasks and follow-ups connected.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Reliable Gemini reloads'), text: () => t('Earlier approval replies stay separate from your instructions while chat history loads, so they cannot interrupt a pending Steer or change the current task.') },
      { icon: 'i-terminal', title: () => t('Long tasks and background work'), text: () => t('Includes the resumed-task authorization and background-process fixes from the previous candidates. Steer preserves the original local process and its retained output.') },
      { icon: 'i-retry', title: () => t('Smaller internal updates'), text: () => t('Compatible Windows and Linux installations receive a verified application capsule while keeping their existing profile and saved chats.') }
    ]
  },
  '0.6.16': {
    lead: () => t('Confirm explicit Steer from the native cancellation control.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Native Steer confirmation'), text: () => t('An explicit Steer can confirm the provider has stopped when its exact Stop control changes to the ready voice control. The original local process and poll remain separate.') }
    ]
  },
  '0.6.15': {
    lead: () => t('Confirm Steer when the provider collapses a stopped response.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Steer beside local tools'), text: () => t('Recognizes a newly stopped native response even when its reasoning body has disappeared, while preserving the original local process and poll.') },
      { icon: 'i-chat', title: () => t('Queued follow-ups'), text: () => t('Keeps the current question checks while releasing the same pending message after confirmed native Stop.') }
    ]
  },
  '0.6.14': {
    lead: () => t('Keep ready chats moving while another chat recovers.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Independent chat delivery'), text: () => t('A slow recovery in another chat no longer holds the shared input pickup. The document being repaired keeps its own delivery fence.') },
      { icon: 'i-plug', title: () => t('Plugin discovery'), text: () => t('An unattributed installed-plugin inventory stays recorded without triggering a conversation reload. Scoped work keeps its existing identity checks.') },
      { icon: 'i-terminal', title: () => t('Process cleanup and long tasks'), text: () => t('Includes the shutdown cleanup and resumed-task authorization repairs from the previous Beta candidates.') }
    ]
  },
  '0.6.13': {
    lead: () => t('Confirm completed process cleanup before updating.'),
    highlights: [
      { icon: 'i-terminal', title: () => t('Concurrent process cleanup'), text: () => t('An update can proceed when completion capture has already proved the same WSL process token gone. Unknown scans, retained tokens and unconfirmed Windows exits still block installation.') },
      { icon: 'i-retry', title: () => t('Long resumed tasks'), text: () => t('Includes the task authorization and Steer repairs from the previous Beta candidates.') }
    ]
  },
  '0.6.12': {
    lead: () => t('Keep long tasks authorized after Compact & Resume.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Long resumed tasks'), text: () => t('Completed handoff receipts survive cleanup and restart, so an ongoing resumed task keeps its local tool access. Replaced questions, stopped responses and changed chat attachments still require fresh task authorization.') },
      { icon: 'i-terminal', title: () => t('Messages alongside local work'), text: () => t('Includes the early Steer and retained follow-up fixes while local tasks and polls continue.') }
    ]
  },
  '0.6.11': {
    lead: () => t('Confirm early Steer without waiting for local work.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Early native Stop'), text: () => t('If the provider stops before an assistant section appears, Steer confirms the exact native question and terminal response while keeping local processes alive.') },
      { icon: 'i-terminal', title: () => t('Follow-ups alongside local work'), text: () => t('Includes the Send and After this turn fixes for local polls, with retained queued messages and unchanged task ownership.') }
    ]
  },
  '0.6.10': {
    lead: () => t('Keep room for messages while local tasks run.'),
    highlights: [
      { icon: 'i-terminal', title: () => t('Messages alongside local work'), text: () => t('Send and After this turn use the confirmed native response boundary while local tasks and polls continue. Accepted messages stay queued while OneCode holds browser pickup.') },
      { icon: 'i-retry', title: () => t('Steer delivery'), text: () => t('Steer keeps its exact native Stop, refresh and Send receipts while preserving local processes. The browser and app use the same live input policy.') }
    ]
  },
  '0.6.9': {
    lead: () => t('Keep room for messages while local tasks run.'),
    highlights: [
      { icon: 'i-terminal', title: () => t('Messages alongside local work'), text: () => t('A confirmed native response boundary can admit your next message while a local task or poll continues. Cached activity no longer holds an eligible message in the browser.') },
      { icon: 'i-retry', title: () => t('Steer delivery'), text: () => t('Steer keeps its exact native Stop, refresh and Send receipts while preserving local processes. The browser and app use the same live input policy.') }
    ]
  },
  '0.6.8': {
    lead: () => t('Wait for Gemini to finish preparing a new chat.'),
    highlights: [
      { icon: 'i-retry', title: () => t('New chat preparation'), text: () => t('Gemini can publish its warm-up question before clearing the editor. OneCode waits for that native cleanup before restoring your task, while preserving changed drafts and cancelled preparation.') }
    ]
  },
  '0.6.7': {
    lead: () => t('Keep the browser responsive when Stable and Beta Companions share a profile.'),
    highlights: [
      { icon: 'i-browser', title: () => t('Companion controls coexist'), text: () => t('Stable and Beta keep their own composer controls and progress panels, preventing repeated removal and reinsertion from freezing a provider page.') },
      { icon: 'i-retry', title: () => t('Recovery and startup improvements'), text: () => t('Includes the earlier Stop/restart, bounded startup and keyring waits, correct Windows/Linux connection routing, recorded file links and centered previews.') }
    ]
  },
  '0.6.6': {
    lead: () => t('Keep Windows and Linux browser connections on the correct host.'),
    highlights: [
      { icon: 'i-browser', title: () => t('Windows and WSL connections stay separate'), text: () => t('The Companion checks the browser and app operating systems before connecting, so a forwarded WSL port cannot silently attach a Windows browser to Linux.') },
      { icon: 'i-retry', title: () => t('Stop and restart the chat'), text: () => t('After the provider confirms Stop, a new message no longer waits on the old activity timer. Recovery checks current work and browser startup has a bounded wait.') },
      { icon: 'i-lock', title: () => t('Open the app when the keyring is waiting'), text: () => t('An unanswered operating-system credential prompt no longer holds startup indefinitely. Saved keys stay intact, and protected operations can retry after the keyring responds.') },
      { icon: 'i-file-text', title: () => t('File links and centered previews'), text: () => t('Recorded file links can use their native download control without enabling model screen or control permissions. Image preview dialogs open centered.') }
    ]
  },
  '0.6.5': {
    lead: () => t('Recovery improvements and a bounded wait for secure credential storage.'),
    highlights: [
      { icon: 'i-lock', title: () => t('Open the app when the keyring is waiting'), text: () => t('An unanswered operating-system credential prompt no longer holds startup indefinitely. Saved keys stay intact, and protected operations can retry after the keyring responds.') },
      { icon: 'i-retry', title: () => t('Stop and restart the chat'), text: () => t('After the provider confirms Stop, a new message no longer waits on the old activity timer. Recovery checks current work and browser startup has a bounded wait.') },
      { icon: 'i-file-text', title: () => t('File links and centered previews'), text: () => t('Recorded file links can use their native download control without enabling model screen or control permissions. Image preview dialogs open centered.') }
    ]
  },
  '0.6.4': {
    lead: () => t('More reliable recovery, Stop and browser startup.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Recovery checks current work'), text: () => t('Page recovery asks for the current tool state instead of waiting on an old busy snapshot after a connection failure.') },
      { icon: 'i-chat', title: () => t('Stop during initial thinking'), text: () => t('An exact native question receipt lets Stop reach a response before its first assistant section appears.') },
      { icon: 'i-browser', title: () => t('Browser startup recovers after idle time'), text: () => t('A completed browser launch cannot suppress later explicit messages forever, and connector startup has a bounded wait.') },
      { icon: 'i-file-text', title: () => t('File links and centered previews'), text: () => t('Recorded file links can use their native download control without enabling model screen or control permissions. Image preview dialogs open centered.') }
    ]
  },
  '0.6.3': {
    lead: () => t('Use OneCode reliably from IDE chat clients such as CLion.'),
    highlights: [
      { icon: 'i-plug', title: () => t('IDE new chats map to new OneCode chats'), text: () => t('A fresh OpenAI-compatible client thread can start the provider selected by its OneCode model instead of inheriting a stale provider-bound API chat.') },
      { icon: 'i-chat', title: () => t('Slash controls work inside IDE chat'), text: () => t('/new and /provider can be sent as ordinary OpenAI chat messages when the client cannot call OneCode-specific HTTP control routes directly.') },
      { icon: 'i-file-text', title: () => t('IDE context without chat bloat'), text: () => t('Current project/file context is preserved while JetBrains helper calls stay local and old assistant/tool transcript is not duplicated into every durable OneCode turn.') },
      { icon: 'i-terminal', title: () => t('Approved IDE projects edit directly'), text: () => t('When the IDE project is already approved in OneCode, its API chat binds to that workspace so OneCode can read, patch and run project files directly instead of driving the editor by mouse.') },
      { icon: 'i-retry', title: () => t('API waits for the recorded final correctly'), text: () => t('Gemini completion waits resolve through OneCode’s response-turn chronology instead of waiting forever after the exact final has already been recorded.') }
    ]
  },
  '0.6.2': {
    lead: () => t('Use the OneCode agent from IDEs and local OpenAI-compatible clients.'),
    highlights: [
      { icon: 'i-plug', title: () => t('OneCode API (Beta)'), text: () => t('Turn on a local OpenAI-compatible endpoint in Settings, then copy its loopback URL and encrypted per-device key into an IDE or other client.') },
      { icon: 'i-chat', title: () => t('API calls control real OneCode chats'), text: () => t('/new opens a durable OneCode chat, /provider chooses ChatGPT or Gemini for new chats, and completions use the same provider and durable Send path as the desktop.') },
      { icon: 'i-skill', title: () => t('Skills and plugins stay live'), text: () => t('Capability discovery reads the current Core tools, permissions, skills and installed plugins so newly enabled abilities appear without restarting the API.') },
      { icon: 'i-lock', title: () => t('Local, persistent and opt-in'), text: () => t('The listener is off by default and loopback-only. Its bearer key stays in encrypted OS storage, survives compatible updates and can be rotated from the trusted desktop.') }
    ]
  },
  '0.6.0': {
    lead: () => t('Recoverable history access, installation-local Windows data, and faster Remote and Linux updates.'),
    highlights: [
      { icon: 'i-file-text', title: () => t('History and task access recover together'), text: () => t('A temporarily inaccessible journal retains its history and task grant. Windows copies and verifies default profile data beside the installation on a normal launch, preserving the original backup.') },
      { icon: 'i-bolt', title: () => t('Readiness follows the live browser'), text: () => t('Setup distinguishes saved sign-in from a live connection, remembers each provider separately, and opens the selected provider to reconnect. Busy connections no longer delay every desktop state update.') },
      { icon: 'i-bolt', title: () => t('Remote opens without repeated route checks'), text: () => t('Remote reuses a recent verified private route and its first bootstrap instead of blocking each read on repeated Tailscale CLI checks. Background route verification still suspends access if custody changes.') },
      { icon: 'i-terminal', title: () => t('Linux downloads show progress'), text: () => t('AppImage downloads report transport progress while SHA-256 remains the authority for accepting the completed update. Hotfix and combined update progress continue to use their published sizes.') },
      { icon: 'i-file-text', title: () => t('Natural Linux text spacing'), text: () => t('Linux prefers the system UI font before CJK fallbacks so Latin punctuation and apostrophes keep normal spacing without rewriting message text.') }
    ]
  },
  '0.5.10': {
    lead: () => t('More reliable long chats, visible background work, and verified updates on Windows and Linux.'),
    highlights: [
      { icon: 'i-terminal', title: () => t('Recover completed terminal results'), text: () => t('Completed output releases its live slot, remains recoverable after restart, and no longer blocks new work after delivery.') },
      { icon: 'i-retry', title: () => t('Recovery keeps the original task'), text: () => t('Opening a chat loads its exact browser tab. Continue and Compact & Resume retain their original intent while the page becomes ready, without resending an uncertain message.') }
    ]
  },
  '0.5.9': {
    lead: () => t('Terminal recovery, reliable Stop, and folder access in existing chats.'),
    highlights: [
      { icon: 'i-terminal', title: () => t('Recover completed terminal results'), text: () => t('Completed output releases its live slot, remains recoverable after restart, and no longer blocks new work after delivery.') },
      { icon: 'i-retry', title: () => t('Stop and reuse workers'), text: () => t('Stop waits for the provider’s confirmed boundary. Sleeping workers remain reusable after a chat handoff, and pending terminal launches are cancelled during shutdown.') },
      { icon: 'i-folder', title: () => t('Folder access without a new chat'), text: () => t('Shared folders apply to existing chats immediately. A standalone written folder approval in the app uses the same folder-grant owner.') },
      { icon: 'i-image', title: () => t('Easier Remote conversations'), text: () => t('Scroll upward to load earlier history, preview image attachments, and find workers beneath their parent chat.') }
    ]
  },
  '0.5.5': {
    lead: () => t('More reliable long chats, visible background work, and verified updates on Windows and Linux.'),
    highlights: [
      { icon: 'i-terminal', title: () => t('Find and stop background work'), text: () => t('Inspect commands from every chat and stop an individual process. Explicit chat Stop also cancels that chat’s owned commands while preserving their output.') },
      { icon: 'i-retry', title: () => t('Recovery keeps the original task'), text: () => t('Opening a chat loads its exact browser tab. Continue and Compact & Resume retain their original intent while the page becomes ready, without resending an uncertain message.') },
      { icon: 'i-lock', title: () => t('Task access survives a restart'), text: () => t('Valid task and device authorization stays tied to its original owner across restarts. Completed output is retained independently of live terminal capacity.') },
      { icon: 'i-bolt', title: () => t('One update, one restart'), text: () => t('Windows and Linux AppImage updates can stage a required complete base and its application hotfix together. Update now stops owned work before restarting.') },
      { icon: 'i-browser', title: () => t('A separate Beta installation'), text: () => t('Beta has its own installation, profile and update channel so release and hotfix acceptance can run alongside your normal workspace.') }
    ]
  },
  '0.5.1': {
    lead: () => t('More reliable long chats, visible background work, and verified updates on Windows and Linux.'),
    highlights: [
      { icon: 'i-terminal', title: () => t('Find and stop background work'), text: () => t('Inspect commands from every chat and stop an individual process. Explicit chat Stop also cancels that chat’s owned commands while preserving their output.') },
      { icon: 'i-retry', title: () => t('Recovery keeps the original task'), text: () => t('Opening a chat loads its exact browser tab. Continue and Compact & Resume retain their original intent while the page becomes ready, without resending an uncertain message.') },
      { icon: 'i-lock', title: () => t('Task access survives a restart'), text: () => t('Valid task and device authorization stays tied to its original owner across restarts. Completed output is retained independently of live terminal capacity.') },
      { icon: 'i-bolt', title: () => t('One update, one restart'), text: () => t('Windows and Linux AppImage updates can stage a required complete base and its application hotfix together. Update now stops owned work before restarting.') },
      { icon: 'i-browser', title: () => t('A separate Beta installation'), text: () => t('Beta has its own installation, profile and update channel so release and hotfix acceptance can run alongside your normal workspace.') }
    ]
  },
  '0.5.0': {
    lead: () => t('OneCode now ships as a full Windows and Linux release, with verified hotfix foundations on both platforms.'),
    highlights: [
      { icon: 'i-sparkle', title: () => t('Linux joins the release'), text: () => t('Linux x64 ships as AppImage and DEB with the same chats, Core connector, Companion and local-tool workflow. AppImage installs can take future verified application hotfixes without replacing the native runtime.') },
      { icon: 'i-lock', title: () => t('Authorization stays with the exact task'), text: () => t('Fresh OneCode task authorization keeps plans, plugins and sub-agents inside the authenticated Core execution path instead of dropping them into Unattributed activity.') },
      { icon: 'i-image', title: () => t('Preview an image before sending'), text: () => t('Click an attached image in the composer to inspect the staged photo at useful resolution before you send it.') },
      { icon: 'i-browser', title: () => t('Steadier Linux browser and connection behavior'), text: () => t('The embedded browser follows Linux zoom and dock motion, selected web links use your configured browser, and established connectors stay published through transient public-health misses.') }
    ]
  },
  '0.4.8': {
    lead: () => t('Continue stops the unfinished response, and long tool calls keep their connection active.'),
    highlights: [
      { icon: 'i-check-circle', title: () => t('Continue stops the exact unfinished turn'), text: () => t('An immediate follow-up retains its Stop target after the activity display expires. It waits for the provider to confirm the end before sending your message.') },
      { icon: 'i-retry', title: () => t('Keep long tool responses connected'), text: () => t('Long tool calls stream keepalive comments through the connector, including modern clients, while waiting for the result.') },
      { icon: 'i-lock', title: () => t('Interrupted calls are never replayed'), text: () => t('An interrupted proxy stream closes as a failure. OneCode records premature response closure for diagnosis and does not automatically repeat the operation.') }
    ]
  },
  '0.4.7': {
    lead: () => t('Steering keeps the replacement turn working and recovery watching.'),
    highlights: [
      { icon: 'i-check-circle', title: () => t('Steer without losing the working turn'), text: () => t('A correction sent after Stop keeps its exact acknowledgement even when the previous message is temporarily unreadable. The new turn regains working state and tool access.') },
      { icon: 'i-retry', title: () => t('Recovery after 90 seconds without progress'), text: () => t('Normal recovery watches the current turn for 90 seconds. A confirmed ChatGPT message can receive one guarded refresh before its first tool call, too.') },
      { icon: 'i-lock', title: () => t('Progress and your controls take priority'), text: () => t('New progress, another question, Stop, approvals and running tools prevent an obsolete refresh. Recovery does not resend your steering message.') }
    ]
  },
  '0.4.6': {
    lead: () => t('Keep tool access when a handoff message is still rendering.'),
    highlights: [
      { icon: 'i-check-circle', title: () => t('Handoff authorization recovery'), text: () => t('An acknowledged message starts its turn even when its browser bubble is temporarily unreadable, so local tools can use its fresh authorization.') },
      { icon: 'i-lock', title: () => t('Existing authorization checks stay in place'), text: () => t('Recovery keeps the exact chat and accepted message. It does not resend your task or reuse an older authorization.') },
      { icon: 'i-sparkle', title: () => t('Small application hotfix'), text: () => t('Install through Settings → General → Check for updates, then Install when done. Your chats and settings stay in place.') }
    ]
  },
  '0.4.5': {
    lead: () => t('Clear download progress and complete updates in one restart.'),
    highlights: [
      { icon: 'i-check-circle', title: () => t('Hotfix download progress'), text: () => t('The download percentage follows the bytes received and reaches 100% only after verification and staging.') },
      { icon: 'i-steps', title: () => t('One update, one restart'), text: () => t('If a hotfix needs a newer full release, OneCode downloads both, installs the base first and applies the hotfix before reopening.') },
      { icon: 'i-lock', title: () => t('The exact release you selected'), text: () => t('Installer downloads stay on their selected release even when a newer hotfix is published during the download.') },
      { icon: 'i-sparkle', title: () => t('Earlier fixes stay included'), text: () => t('Full releases include earlier hotfixes, including connection repairs and the What’s new pane. Your chats and settings are preserved.') }
    ]
  },
  '0.4.4': {
    lead: () => t('See what changed after an update, including small hotfixes.'),
    highlights: [
      { icon: 'i-sparkle', title: () => t('Update highlights are back'), text: () => t('This summary opens once after updating. If another dialog is open, it waits until you close it.') },
      { icon: 'i-gear', title: () => t('Review changes anytime'), text: () => t('Open Settings → General → What’s new to see the changes in your installed version again.') },
      { icon: 'i-check-circle', title: () => t('Smaller hotfix updates'), text: () => t('Compatible hotfixes download a smaller application bundle and activate through Install when done. Your chats and settings stay in place.') },
      { icon: 'i-globe', title: () => t('Connection fixes included'), text: () => t('Public checks allow slow valid replies. A timeout is reported separately from a TLS failure.') }
    ]
  },
  '0.4.3': {
    lead: () => t('More patient connection checks and smaller future updates.'),
    highlights: [
      { icon: 'i-globe', title: () => t('Time for a valid reply'), text: () => t('Public checks allow slow valid replies. A timeout is reported separately from a TLS failure.') },
      { icon: 'i-check-circle', title: () => t('Smaller hotfix updates'), text: () => t('Compatible hotfixes download a smaller application bundle and activate through Install when done. Your chats and settings stay in place.') }
    ]
  },
  '0.3.0': {
    lead: () => t('Provider setup, parallel chats and clearer controls.'),
    highlights: [
      { icon: 'i-check-circle', title: () => t('Account sign-in'), text: () => t('The companion recognizes the selected provider’s existing browser account.') },
      { icon: 'i-bolt', title: () => t('Independent chats'), text: () => t('Each chat keeps its provider and model list while other providers work in parallel.') },
      { icon: 'i-check-circle', title: () => t('Feedback questions'), text: () => t('Recognized response-comparison questions are dismissed through their own footer. Thinking controls stay untouched.') },
      { icon: 'i-terminal', title: () => t('Device connector names'), text: () => t('Configured names are published exactly, with unique native presentation matching.') }
    ]
  },
  '2.1.37': {
    lead: () => t('Find in chat, slash commands, and messages that go where you want.'),
    highlights: [
      { icon: 'i-search', title: () => t('Find in chat'), text: () => t('{0} searches the whole chat, older messages included.', [primaryShortcut('F')]) },
      { icon: 'i-terminal', title: () => t('Slash commands'), text: () => t('Type / in the message box to pick a model, rename or pin the chat, see its status and more.') },
      { icon: 'i-bolt', title: () => t('Send now'), text: () => t('A queued message can join the running answer right away, and you choose what Enter does.') },
      { icon: 'i-check-circle', title: () => t('Told when a chat finishes'), text: () => t('A notification when a chat is done while the app is in the background, and the computer stays awake while it works.') },
      { icon: 'i-agents', title: () => t('Worker chats out of the way'), text: () => providerText('Turn it on, and worker chats are archived in Gemini once the app is done with them.') }
    ]
  },
  '2.1.36': {
    lead: () => providerText('Steadier long runs, a tunnel that works behind a proxy, and Gemini\'s own words.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Steadier long runs'), text: () => t('Chats recover more reliably, also after your computer sleeps, and the timeline keeps a long turn in order.') },
      { icon: 'i-globe', title: () => t('Works behind a proxy'), text: () => providerText('The tunnel to Gemini uses your system\'s proxy by itself.') },
      { icon: 'i-chat', title: () => t('Better dictation on Windows'), text: () => t('Dictation uses Windows\' own speech recognition, with punctuation and much better accuracy.') },
      { icon: 'i-plug', title: () => providerText('Plugins, as Gemini calls them'), text: () => providerText('The app now says plugin, like Gemini, and plugins with many tools can be installed.') },
      { icon: 'i-terminal', title: () => t('Start chats from your own tools'), text: () => t('The Local control API can start a new chat and send its events as they happen.') }
    ]
  },
  '2.1.35': {
    lead: () => providerText('Gemini Projects for your projects, workers in their own Git copy, and steadier long runs.'),
    highlights: [
      { icon: 'i-folder', title: () => providerText('Projects in Gemini'), text: () => providerText('New projects get their own Gemini Project, and their new chats open inside it.') },
      { icon: 'i-browser', title: () => t('Background chats in a tab group'), text: () => t('Background chats can stay in one collapsed tab group in your browser window instead of their own window.') },
      { icon: 'i-git-diff', title: () => t('Workers in their own Git copy'), text: () => t('When you turn it on, each new worker gets its own Git worktree and branch, away from your checkout.') },
      { icon: 'i-chat', title: () => t('Dictation on Windows'), text: () => t('The microphone button turns your speech into text in the message box, and you send it when you\'re ready.') },
      { icon: 'i-plug', title: () => t('Rename your plugins'), text: () => providerText('OneCode apps you rename in Gemini keep working.') }
    ]
  },
  '2.1.34': {
    lead: () => t('Goal on every plan, Compact & Resume in Projects, and a background window that stays.'),
    highlights: [
      { icon: 'i-target', title: () => t('Goal on every plan'), text: () => t('On plans without a model picker, such as Free, Goal and Loop follow-ups use the chat\'s current model instead of failing.') },
      { icon: 'i-steps', title: () => t('Compact & Resume in Projects'), text: () => providerText('Moving a chat inside a Gemini Project to a new chat now completes, and the new chat stays in that Project.') },
      { icon: 'i-browser', title: () => t('A background window that stays'), text: () => t('Background chats keep using the same window after the extension updates or reloads.') },
      { icon: 'i-plug', title: () => t('Clearer plugin hints'), text: () => providerText('When Gemini calls a tool its plugin doesn\'t have, the result names the plugin that has it.') },
      { icon: 'i-terminal', title: () => t('Fewer repeated commands'), text: () => providerText('When Gemini starts a command that is still running in that chat, the result points it to the running one.') }
    ]
  },
  '2.1.33': {
    lead: () => t('Reuse a saved summary, see why a message waits, and a background window that follows you.'),
    highlights: [
      { icon: 'i-steps', title: () => t('Reuse a saved summary'), text: () => providerText('If Compact & Resume stops after Gemini wrote its summary, open the new chat with that summary instead of starting over.') },
      { icon: 'i-clock', title: () => t('See why a message waits'), text: () => t('A queued message says when it is waiting for the browser extension or for a running tool call.') },
      { icon: 'i-browser', title: () => t('The background window follows you'), text: () => t('With Background chats on, the chat you select in the app is the one its background window shows.') },
      { icon: 'i-retry', title: () => providerText('Calmer when Gemini is busy'), text: () => providerText('When Gemini limits how fast history loads, recovery waits as long as Gemini asks instead of reloading again.') },
      { icon: 'i-bolt', title: () => t('Lighter on your computer'), text: () => providerText('Open Gemini chats use much less CPU while they wait.') }
    ]
  },
  '2.1.32': {
    lead: () => providerText('Messages that reach the running answer, the choices Gemini asks you about, and a Stop that sticks.'),
    highlights: [
      { icon: 'i-bolt', title: () => t('Messages reach the running answer'), text: () => providerText('Send directly puts your message into the running answer as a real Gemini message, even while a command runs, and the command keeps its result.') },
      { icon: 'i-check-circle', title: () => providerText("Gemini's choices in the timeline"), text: () => providerText('When Gemini asks you to pick an option, the timeline shows the question and its choices.') },
      { icon: 'i-ban', title: () => t('A Stop that sticks'), text: () => t('Stop ends the turn even when a late tool result reopens it, and the timeline says when it stopped.') },
      { icon: 'i-chart', title: () => t('A clearer Usage page'), text: () => t('Whole token counts, a lower bound for costs without a price, and the newest weeks of activity first.') },
      { icon: 'i-skill', title: () => t('Skills in your language'), text: () => t('The recommended skills describe themselves in the language of the app.') }
    ]
  },
  '2.1.31': {
    lead: () => providerText('GPT-6 support, a timeline that reads like Gemini, and a clearer view of your sub-agents.'),
    highlights: [
      { icon: 'i-sparkle', title: () => t('Ready for GPT-6'), text: () => t('Pick GPT-6, GPT-5.6 or GPT-5.5 with Instant, Medium or High. Goal, Loop and Compact & Resume work on GPT-6.') },
      { icon: 'i-steps', title: () => t('A timeline in rounds'), text: () => providerText("Each turn reads in rounds like Gemini's own, with the model's notes between steps, a live status line and formulas.") },
      { icon: 'i-agents', title: () => t('A clearer sub-agent list'), text: () => t('Each worker is named for its job and shows its task, its state and its model.') },
      { icon: 'i-lock', title: () => providerText('Setup asks what Gemini may do'), text: () => t('The same permission switches as in Workspace, and Setup tells you when access is limited.') },
      { icon: 'i-panel-right', title: () => t('Panels in the title bar'), text: () => t('The panel buttons moved to the title bar, and the right panel now runs the full height of the window.') }
    ]
  },
  '2.1.30': {
    lead: () => t('See what changed after each update, and long runs that stop and recover more calmly.'),
    highlights: [
      { icon: 'i-sparkle', title: () => t("What's new, after every update"), text: () => t('A short summary like this one shows once after each update, with a link to the full notes.') },
      { icon: 'i-retry', title: () => t('Clear stops for stuck messages'), text: () => providerText('If Gemini never picks up a queued message, the app tries three times, then tells you and keeps it queued.') },
      { icon: 'i-agents', title: () => t('Steadier sub-agents'), text: () => t('New worker tabs get more time on slow connections, and a worker no longer gets stuck behind its own unsent message.') },
      { icon: 'i-gear', title: () => t('Your settings stay put'), text: () => t("A settings file the app can't read no longer resets everything: the app reads it anyway or keeps a copy.") },
      { icon: 'i-loop', title: () => t('Recovery stays on'), text: () => t("When the app reuses a quiet chat's tab for a new chat, that chat keeps its automatic recovery.") }
    ]
  },
  '2.1.29': {
    lead: () => providerText('Pin your chats, search from anywhere, and know when Gemini is waiting for you.'),
    highlights: [
      { icon: 'i-pin', title: () => t('Pin chats'), text: () => t('Keep the chats you use most at the top of the sidebar.') },
      { icon: 'i-more', title: () => t('One menu for every chat'), text: () => t("Pin, rename, open or copy a chat's link from its ⋯ menu.") },
      { icon: 'i-search', title: () => t('Search from anywhere'), text: () => t('{0} finds any chat and opens it at the message that matched.', [primaryShortcut('K')]) },
      { icon: 'i-gear', title: () => t('Search your settings'), text: () => t('Type in Settings to find any setting on any page.') },
      { icon: 'i-lock', title: () => providerText('Know when Gemini is waiting'), text: () => providerText('When Gemini asks you to allow a tool, the chat tells you instead of standing still.') },
      { icon: 'i-plug', title: () => t('One connection control'), text: () => t('A small capsule in the sidebar shows the connection and tells you if it drops.') }
    ]
  }
};

export function hasHighlights(version: string): boolean {
  return Object.hasOwn(RELEASES, version);
}

/** Paints the dialog for one version; separate from showing it so a check can paint any entry. */
export function paintWhatsNew(version: string): boolean {
  const release = RELEASES[version];
  if (!release) return false;
  ui($('whatsNewVersion'), 'textContent', () => t('Version {0}', [channelVersion(version)]));
  ui($('whatsNewLead'), 'textContent', release.lead);
  $('whatsNewList').replaceChildren(...release.highlights.map((item, index) => {
    const row = el('li', 'whats-new-item');
    // The rows arrive one after another, after the card and its tile.
    row.style.setProperty('--i', String(index));
    const badge = el('span', 'whats-new-icon');
    badge.append(icon(item.icon));
    const words = el('div', 'whats-new-words');
    words.append(el('b', '', item.title), el('span', '', item.text));
    row.append(badge, words);
    return row;
  }));
  $<HTMLButtonElement>('whatsNewNotes').dataset.version = version;
  return true;
}

/**
 * Centred in a window of odd width or height, the dialog starts half a pixel off the pixel grid
 * and every icon in it blurs and drifts by that half pixel. Its own size is whole pixels, so
 * whole-pixel margins keep it centred within half a pixel and crisp. Margins, not a transform:
 * a fractional transform rasterises the glyphs off the grid all the same.
 */
function snapToPixels(dialog: HTMLDialogElement): void {
  if (!dialog.open) return;
  const x = (window.innerWidth - dialog.offsetWidth) / 2;
  const y = (window.innerHeight - dialog.offsetHeight) / 2;
  dialog.style.margin = x < 0 || y < 0 ? '' : `${Math.floor(y)}px ${Math.ceil(x)}px ${Math.ceil(y)}px ${Math.floor(x)}px`;
}

let wired = false;
let cancelPending: (() => void) | undefined;
function wire(dialog: HTMLDialogElement): void {
  if (wired) return;
  wired = true;
  window.addEventListener('resize', () => snapToPixels(dialog));
  const close = (): void => {
    if (!dialog.open || dialog.classList.contains('is-closing')) return;
    dialog.classList.add('is-closing');
    const done = (): void => { dialog.classList.remove('is-closing'); if (dialog.open) dialog.close(); };
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) done();
    else { dialog.addEventListener('animationend', done, { once: true }); window.setTimeout(done, 280); }
  };
  $('whatsNewDone').addEventListener('click', close);
  $('whatsNewNotes').addEventListener('click', () => {
    const version = $<HTMLButtonElement>('whatsNewNotes').dataset.version;
    if (version) void run(window.api.openLink(releaseNotesUrl(version), { external: true }));
  });
  // Escape and a click on the backdrop dismiss it like the button does, with the same motion.
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  dialog.addEventListener('click', event => { if (event.target === dialog) close(); });
}

/** The same installed-version summary is available from Settings after dismissal. */
export function showWhatsNew(version: string): boolean {
  const dialog = $<HTMLDialogElement>('whatsNewDialog');
  if (document.querySelector('dialog[open]') || !paintWhatsNew(version)) return false;
  cancelPending?.();
  wire(dialog);
  dialog.showModal();
  snapToPixels(dialog);
  $('whatsNewDone').focus({ focusVisible: false } as FocusOptions);
  void run(window.api.markWhatsNewSeen());
  return true;
}

/**
 * Decides once per start: shows the dialog after a real update to a version with highlights and
 * records the version once it has been shown, so it never shows twice; any other version change is
 * recorded at once. A fresh install has already recorded
 * its version in the main process, before anything here runs.
 */
export function initWhatsNew(current: string | null, lastSeen: string | undefined): void {
  cancelPending?.();
  if (!current) return;
  const action = whatsNewAction(current, lastSeen, hasHighlights);
  if (action === 'none') return;
  if (action !== 'show' || !paintWhatsNew(current)) { void run(window.api.markWhatsNewSeen()); return; }
  // After the window has painted its first state, so the dialog opens over a settled app. Another
  // open dialog wins; its close event resumes this pending summary without another restart.
  let settled = false;
  const attempt = (): void => { if (settled) showWhatsNew(current); };
  const timer = window.setTimeout(() => { settled = true; attempt(); }, 600);
  const cancel = (): void => {
    window.clearTimeout(timer);
    document.removeEventListener('close', attempt, true);
    window.removeEventListener('pagehide', cancel);
    if (cancelPending === cancel) cancelPending = undefined;
  };
  cancelPending = cancel;
  document.addEventListener('close', attempt, true);
  window.addEventListener('pagehide', cancel, { once: true });
}
