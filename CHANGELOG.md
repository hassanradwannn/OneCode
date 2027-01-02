# OneCode changelog

## [2.0.7] — 2027-01-02

Fix Steer during long API turns and group Desktop model thinking into one collapsible block per turn. Tool calls, edits, and replies keep their own rows. See [2.0.7 notes](docs/release-notes/v2.0.7.md).

## [2.0.5] — 2027-01-02

Restore Remote chat lists for installations with API chats and put context settings with their providers. See [2.0.5 notes](docs/release-notes/v2.0.5.md).

## [2.0.4] — 2027-01-02

Configure context and automatic compaction per provider, resume API tasks after compaction, and check tokens and compact from Remote. Connect OpenAI-compatible chat endpoints with model discovery. See [2.0.4 notes](docs/release-notes/v2.0.4.md).

## [2.0.3] — 2027-01-01

Recognize more of Gemini’s per-turn tool limit reports and queue one continuation from the last recorded tool results. See [2.0.3 notes](docs/release-notes/v2.0.3.md).

## [2.0.2] — 2027-01-01

Continue automatically when Gemini reports a per-turn tool cutoff in a progress summary. Workbench follows the agent’s cursor, keeps previews responsive during page loads, and offers Retry when a page fails. Remote groups streamed model thinking into one collapsible block per turn. See [2.0.2 notes](docs/release-notes/v2.0.2.md).

## [2.0.0] — 2027-01-01

Search Google in Workbench and find and read sources through the optional keyless Exa connection. The macOS package includes a private Node.js and npm runtime, and fresh profiles use srv.us for Core. See [2.0.0 notes](docs/release-notes/v2.0.0.md).

## [1.8.12] — 2027-01-01

Use one strip of named browser tabs and one navigation toolbar in Workbench. Open workspace document links inside Remote’s redesigned mobile file viewer. See [1.8.12 notes](docs/release-notes/v1.8.12.md).

## [1.8.11] — 2027-01-01

Resize the Workbench browser with a dedicated divider. Auto viewport mode switches to mobile emulation at 9:16 or narrower. Users and agents can choose Mobile or Desktop for a tab. See [1.8.11 notes](docs/release-notes/v1.8.11.md).

## [1.8.10] — 2026-12-31

Restore the OneCode Core provider handshake by registering Workbench browser tools once. The Tailscale connector probe and tool discovery can complete with Workbench enabled. See [1.8.10 notes](docs/release-notes/v1.8.10.md).

## [1.8.9] — 2026-12-31

Add an agent-controlled Workbench browser with web search, local HTML and PDF viewing, and page feedback. Keep supported file links inside Remote and restore older chats in message order. Continue verified provider tool cutoffs in the same session, retain Gemini approval handling, and add native Windows administrator approval requests. OneCode reuses an installed CUA Driver and includes a bundled fallback. See [1.8.9 notes](docs/release-notes/v1.8.9.md).

## [1.8.8] — 2026-12-31

Add Gemini Neon approval card support with automatic **Always allow** clicking and clickable **Allow once / Always allow / Deny** buttons in both OneCode Desktop and OneCode Remote; remove local API tool-call and iteration hard caps, raise Core `exec` to 256 calls, and auto-continue browser turns cut off by provider per-turn tool-call caps; fix Gemini Quill `@` connector filtering, delayed Ubuntu Angular Thinking-level discovery/selection, and Neon/Quill Steer settle + silence-tracking handoffs. See [1.8.8 notes](docs/release-notes/v1.8.8.md).

## [1.8.7] — 2026-12-31

Fix `Maximum call stack size exceeded` on multi-megabyte Remote photo/file uploads by replacing V8 stack-overflowing grouped base64 regexes with `O(1)`-stack validation, raise Remote per-file upload limits to 50 MB with a 120 s server request timeout, and reduce mobile Safari base64 string overhead. See [1.8.7 notes](docs/release-notes/v1.8.7.md).

## [1.8.6] — 2026-12-31

Fix Gemini Neon attachment staging (`[data-test-id="attachment-tile"]` and native multi-file `<input type="file" multiple>` upload), support all file types with expanded MIME detection, lift OneCode’s 20-file attachment cap (up to 500 files / 2 GB per message), and automatically split Gemini messages with more than 10 attachments into sequential 10-file batches. See [1.8.6 notes](docs/release-notes/v1.8.6.md).

## [1.8.5] — 2026-12-31

Add a dedicated local Strata provider (tools, vision, thinking levels, single-slot FIFO lease, 8K–1M context slider) and optimize OneCode’s local API harness with lean prompts, compacted tool schemas, head+tail tool budgeting, stale-tool micro-compaction, and resilient overnight compaction. See [1.8.5 notes](docs/release-notes/v1.8.5.md).

## [1.8.4] — 2026-12-31

Restore Thinking level (`Low`, `Medium`, `High`) discovery and selection for Gemini’s Base-UI header model picker across both wide portalled submenus and narrow in-place drilldown menus. See [1.8.4 notes](docs/release-notes/v1.8.4.md).

## [1.8.3] — 2026-12-31

Fix Gemini Neon Lexical editor multi-line drafting, clearing, truncated `@` connector menu filtering, comma-described skill matching, and Lexical mention chip recognition while keeping legacy Quill support intact. See [1.8.3 notes](docs/release-notes/v1.8.3.md).

## [1.8.2] — 2026-12-23

Render ChatGPT bullet lists inline instead of promoting single-column list labels to Interactive content cards, and speed up new ChatGPT chats by reusing warm tabs via the updated New chat button and fast-offering newly registered tabs. See [1.8.2 notes](docs/release-notes/v1.8.2.md).

## [1.8.1] — 2026-12-23

Fix Free ChatGPT Think and No Think selection on cold Home page opens so it waits for the native Think toggle to hydrate instead of timing out on an unproven menu button, and fix the 1.8.0 What’s New dismiss icon. See [1.8.1 notes](docs/release-notes/v1.8.1.md).

## [1.8.0] — 2026-12-23

Add Free ChatGPT Think and No Think model picker support while preserving paid account pickers, and fix stale unverified WSL background process rows in the composer dock. See [1.8.0 notes](docs/release-notes/v1.8.0.md).

## [1.7.36] — 2026-12-20

Confirm Claude effort from the composer, load CUA Driver for Ollama follow-ups, and pace short text entry in Windows Notepad. See [1.7.36 notes](docs/release-notes/v1.7.36.md).

## [1.7.35] — 2026-12-19

Fix ChatGPT model refresh, Gemini chat delivery and recording, and Claude effort selection for their updated browser layouts. See [1.7.35 notes](docs/release-notes/v1.7.35.md).

## [1.7.34] — 2026-12-18

Restore clickable links in saved ChatGPT replies for reports and other generated files that use ChatGPT’s newer output paths. See [1.7.34 notes](docs/release-notes/v1.7.34.md).

## [1.7.33] — 2026-12-17

Fix intermittent ChatGPT Compact & Resume failures when an outdated picker value overrides the reasoning setting in the replacement chat. See [1.7.33 notes](docs/release-notes/v1.7.33.md).

## [1.7.32] — 2026-12-15

Confirm ChatGPT Steers before showing them as sent, clear older turns after a verified newer reply finishes, and reopen the Windows Tailscale tray app during network repair. See [1.7.32 notes](docs/release-notes/v1.7.32.md).

## [1.7.31] — 2026-12-15

Update now restarts after bounded cleanup even when background work cannot stop. Installation preparation errors leave verified downloads ready to retry. See [1.7.31 notes](docs/release-notes/v1.7.31.md).

## [1.7.29] — 2026-12-15

Keep chat updates flowing when an interactive artifact needs to retry, improve the ChatGPT Stop-to-Send handoff, and dismiss failed messages in Remote. See [1.7.29 notes](docs/release-notes/v1.7.29.md).

## [1.7.28] — 2026-12-15

Retry a ChatGPT Steer once when its preparation was rejected and the message never left the browser. See [1.7.28 notes](docs/release-notes/v1.7.28.md).

## [1.7.27] — 2026-12-15

Recognize the current ChatGPT Stop control during a Steer and release an unchanged app-owned draft after a pre-send failure. See [1.7.27 notes](docs/release-notes/v1.7.27.md).

## [1.7.26] — 2026-12-15

Keep rapid ChatGPT Steers queued across the gap between responses, and recover a missed receipt when ChatGPT's reply identifies the exact question. See [1.7.26 notes](docs/release-notes/v1.7.26.md).

## [1.7.25] — 2026-12-15

Require ChatGPT to accept image content for known photos while supporting uploads whose image type is recognized during conversion. See [1.7.25 notes](docs/release-notes/v1.7.25.md).

## [1.7.24] — 2026-12-15

Confirm ChatGPT Steers with the provider before reporting delivery or sending the next queued direction. See [1.7.24 notes](docs/release-notes/v1.7.24.md).

## [1.7.23] — 2026-12-15

Keep ChatGPT uploads through provider format conversions, including HEIC files reported as generic attachments by the operating system. See [1.7.23 notes](docs/release-notes/v1.7.23.md).

## [1.7.22] — 2026-12-15

Accept successive ChatGPT Steers while an earlier direction is still queued, then deliver them in order through each confirmed successor. See [1.7.22 notes](docs/release-notes/v1.7.22.md).

## [1.7.21] — 2026-12-15

Deliver consecutive ChatGPT Steers in order as soon as the next response can accept them, preserve worker assignments, and keep the browser's stopped and finished states in sync. See [1.7.21 notes](docs/release-notes/v1.7.21.md).

## [1.7.20] — 2026-12-15

Fix ChatGPT Stop and Send during Steer, keep worker assignments attached to their primes, and retire stale Thinking when the browser confirms a newer reply. See [1.7.20 notes](docs/release-notes/v1.7.20.md).

## [1.7.19] — 2026-12-15

Keep ChatGPT uploads through filename changes, require native attachment confirmation, and stop rejected Core calls from triggering browser reloads. See [1.7.19 notes](docs/release-notes/v1.7.19.md).

## [1.7.18] — 2026-12-14

Send ChatGPT attachments without a per-message Core lookup and keep the authorized draft through a Send control redraw. See [1.7.18 notes](docs/release-notes/v1.7.18.md).

## [1.7.17] — 2026-12-14

Keep ChatGPT uploads moving through editor focus, caret navigation and attachment redraws. Show image dimensions in the desktop composer. See [1.7.17 notes](docs/release-notes/v1.7.17.md).

## [1.7.16] — 2026-12-14

Keep ChatGPT attachment verification tied to the staged draft and the original upload across repeated composer redraws. See [1.7.16 notes](docs/release-notes/v1.7.16.md).

## [1.7.15] — 2026-12-14

Keep ChatGPT browser pickup moving when a Companion connection goes stale or another tab is slow. See [1.7.15 notes](docs/release-notes/v1.7.15.md).

## [1.7.14] — 2026-12-14

Verify ChatGPT attachments when the composer redraws during an upload. See [1.7.14 notes](docs/release-notes/v1.7.14.md).

## [1.7.13] — 2026-12-13

Keep OpenIDEA's model picker usable after a provider switch by advertising provider-qualified model choices in its discovery catalog. Includes the ChatGPT Steer fix. See [1.7.13 notes](docs/release-notes/v1.7.13.md).

## [1.7.12] — 2026-12-13

Keep ChatGPT Steer authorized when the Companion adds its connector token through the native editor, including when the editor redraws before Send. Includes the ACP picker correction from the v1.7.11 candidate. See [1.7.12 notes](docs/release-notes/v1.7.12.md).

## [1.7.11] — 2026-12-13

Keep the ACP model picker in sync when switching providers in OpenIDEA. Delayed selections for an old picker can no longer reverse a provider or model change. See [1.7.11 notes](docs/release-notes/v1.7.11.md).

## [1.7.10] — 2026-12-13

ACP uses the folder open in the IDE without a separate OneCode Workspace approval. File tools use that directory for the IDE task. See [1.7.10 notes](docs/release-notes/v1.7.10.md).

## [1.7.9] — 2026-12-13

Restore the Windows and Linux Stable capsule minimum base to 1.3.0 and validate the base before building. Preserve ChatGPT Steer authorization across an exact composer redraw. Extend ACP with provider and model selection, history replay, richer prompts, native Gemini approval, managed HTTP plugins and revocable IDE pairings. Keep the original ACP prompt active until its in-flight delivery resolves. Refresh the IDE model picker when its provider changes and report invalid slash commands as input errors. Stop the exact ACP provider request before or after receipt and let held prompts start after the stopped turn has settled. See [1.7.9 notes](docs/release-notes/v1.7.9.md).

## [1.7.5] — 2026-12-12

Generate a persistent ACP configuration with copy, open and reveal actions. Extend the opt-in ACP preview with scoped authentication, saved-session resume, model controls, approved file references, richer tool events, diffs and conservative API-provider streaming. See [1.7.5 notes](docs/release-notes/v1.7.5.md).

## [1.7.4] — 2026-12-12

Clear OneCode-owned drafts after a confirmed pre-click Steer failure, capture streaming ChatGPT follow-up text, and fit the complete Resume message within the browser limit. Saved chat links can open the recorded revision of a Markdown artifact. See [1.7.4 notes](docs/release-notes/v1.7.4.md).

## [1.7.2] — 2026-12-12

Keep ChatGPT attachments and Steer drafts through composer redraws, report a confirmed pre-click refusal promptly, and preserve task authorization through interim replies. See [1.7.2 notes](docs/release-notes/v1.7.2.md).

## [1.7.1] — 2026-12-12

Recover Compact & Resume from the exact completed browser reply and make manual API compaction cancellable. Verify native connector identity against the configured connector surface. See [1.7.1 notes](docs/release-notes/v1.7.1.md).

## [1.7.0] — 2026-12-12

Deliver Steer promptly to its existing browser document and report command and tool recovery outcomes more reliably. See [1.7.0 notes](docs/release-notes/v1.7.0.md).

## [1.4.1] — 2026-11-23

Recover clickable links to verified workspace deliverables when a completed reply leaves out the file path. See [1.4.1 notes](docs/release-notes/v1.4.1.md).

## [1.4.0] — 2026-11-23

Restore ChatGPT worker authorization when OneCode records the worker’s first message but misses the send receipt. See [1.4.0 notes](docs/release-notes/v1.4.0.md).

## [1.3.9] — 2026-11-23

Recover a prepared ChatGPT handoff after a page reload and reapply the saved reasoning effort once if the new composer changes it when the model picker closes. See [1.3.9 notes](docs/release-notes/v1.3.9.md).

## [1.3.8] — 2026-11-23

Keep an explicit ChatGPT Steer ready to send when the turn changes. Join the verified current turn or send as a new message if ChatGPT has finished. See [1.3.8 notes](docs/release-notes/v1.3.8.md).

## [1.3.7] — 2026-11-22

Deliver explicit ChatGPT Steer when the original question is off-screen and the recorded active turn still matches. See [1.3.7 notes](docs/release-notes/v1.3.7.md).

## [1.3.6] — 2026-11-22

Recover an acknowledged ChatGPT Steer when the browser never recorded its successor turn, so its exact task grant and final reply can be reconciled. See [1.3.6 notes](docs/release-notes/v1.3.6.md).

## [1.3.5] — 2026-11-22

Keep previously visible ChatGPT commentary above a delivered Steer when the provider later attaches it to the new turn. Recognize the saved ChatGPT family and reasoning effort over Compact & Resume and saved-summary retry. See [1.3.5 notes](docs/release-notes/v1.3.5.md).

## [1.3.4] — 2026-11-22

Keep ChatGPT worker startup in the native default model group for reasoning-only requests and wait for the current composer to become writable. Show pending and failed launches beneath their parent chat. See [1.3.4 notes](docs/release-notes/v1.3.4.md).

## [1.3.3]

Restore copyable ChatGPT Writing cards from saved Markdown, link verified documents and ZIPs named in the final reply, open the completed handoff in the sidebar, and give Turn changes a full-height diff. See [1.3.3 notes](docs/release-notes/v1.3.3.md).

## [1.3.2] — 2026-11-22

Let ChatGPT’s composer settle after the model picker closes, then verify the requested model and reasoning effort before either Compact & Resume or a saved-summary retry sends the handoff. See [1.3.2 notes](docs/release-notes/v1.3.2.md).

## [1.3.1] — 2026-11-21

Help ChatGPT retry tool calls that omitted the current task’s authorization. The refusal confirms that no tool ran and explains how to use the authorization from the same message. See [1.3.1 notes](docs/release-notes/v1.3.1.md).

## [1.3.0]

Bundle srv.us for public HTTPS connections, with automatic reconnect, one-time Remote browser pairing, and optional Tailscale or self-hosted Relay. Repair ChatGPT Steer authorization and turn synchronization when its native message bubble mounts late. See [1.3.0 notes](docs/release-notes/v1.3.0.md).

## [1.2.1] — 2026-11-21

Prepare compatible Linux updates before shutdown and preserve the previous application layer if relaunch cannot be armed. See [1.2.1 notes](docs/release-notes/v1.2.1.md).

## [1.2.0] — 2026-11-20

Keep the selected ChatGPT effort through Compact & Resume and give Steer priority over unsent handoffs. See [1.2.0 notes](docs/release-notes/v1.2.0.md).

## [1.1.9] — 2026-11-20

Give explicit Steer priority over pending browser recovery while workers continue running. See [1.1.9 notes](docs/release-notes/v1.1.9.md).

## [1.1.8] — 2026-11-20

Collect ChatGPT handoffs when the native reply’s completion flag lags, keep healthy handoff streams running, and steer with attachments from the Desktop queue. See [1.1.8 notes](docs/release-notes/v1.1.8.md).

## [1.1.7] — 2026-11-20

Copy the Markdown from ChatGPT Writing cards, send batches of renamed screenshots, and verify the exact model and effort during Compact & Resume. See [1.1.7 notes](docs/release-notes/v1.1.7.md).

## [1.1.6] — 2026-11-19

Open linked workspace files in the sidebar, copy the original Markdown, and review recorded edits from completed replies. See [1.1.6 notes](docs/release-notes/v1.1.6.md).

## [1.1.5] — 2026-11-19

Add **Fix network** on Linux for stalled Tailscale connections. See [1.1.5 notes](docs/release-notes/v1.1.5.md).

## [1.1.4] — 2026-11-19

Fix ChatGPT sends that stall when a pasted PNG appears under a timestamped filename. See [1.1.4 notes](docs/release-notes/v1.1.4.md).

## [1.1.3] — 2026-11-13

Fix Gemini model discovery getting stuck in the Thinking level submenu or refusing to restore the original selection. Read the primary native model label separately from combined model/effort captions, verify older captions against observed thinking selections, and confirm submenu closure. See [1.1.3 notes](docs/release-notes/v1.1.3.md).

## [1.1.2] — 2026-11-13

Read Gemini's native radio model rows, opaque mode IDs and purpose/model captions without a model-name allowlist. Recheck stale model catalogs when the Desktop or Remote picker opens across providers, while preserving selected model intent and native availability checks. See [1.1.2 notes](docs/release-notes/v1.1.2.md).

## [1.1.1] — 2026-11-12

Place browser-imported visuals at their exact native reply positions, avoid duplicate plaintext in long replies, and exclude document-reference icons from visual capture. Preserve public document links, OpenRouter behavior and interactive Remote state across history refreshes. See [1.1.1 notes](docs/release-notes/v1.1.1.md).

## [1.1.0] — 2026-11-11

Preserve native visual styling, complete code, formulas and browser artifacts, with centered previews and revision-aware Claude imports. See [1.1.0 notes](docs/release-notes/v1.1.0.md).

## [1.0.81] — 2026-11-11

Ship the ChatGPT-generated diagram support as a direct application update for Windows installations using the compatible 0.5.9 complete base and Linux installations using the compatible 1.0.7 base. See [1.0.81 notes](docs/release-notes/v1.0.81.md).

## [1.0.8] — 2026-11-11

Preserve ChatGPT-generated grids, diagrams and standard HTML controls as safe offline previews instead of flattening their visual layout into transcript text. See [1.0.8 notes](docs/release-notes/v1.0.8.md).

## [1.0.7] — 2026-11-10

Keep Gemini attachment sends moving through preview redraws and report a stopped send while preserving the draft. See [1.0.7 notes](docs/release-notes/v1.0.7.md).

## [1.0.6] — 2026-11-10

Keep OneCode-sent attachments from appearing twice, use Claude’s native working status for the current question, and restore missing strokes in Claude diagrams. See [1.0.6 notes](docs/release-notes/v1.0.6.md).

## [1.0.5] — 2026-11-10

Support both Claude Send button layouts and keep the staged document when Claude replaces its loading preview. See [1.0.5 notes](docs/release-notes/v1.0.5.md).

## [1.0.4] — 2026-11-10

Restore PDF and document delivery in Claude’s nested composer layout. OneCode finds the active composer’s upload input and transfers the files directly. See [1.0.4 notes](docs/release-notes/v1.0.4.md).

## [1.0.3] — 2026-11-10

Paste photos into Claude’s composer, recognize Claude’s timestamp-prefixed filenames, and reconcile late native delivery receipts. See [1.0.3 notes](docs/release-notes/v1.0.3.md).

## [1.0.1] — 2026-11-09

Recognize Claude’s current attachment strip so a staged file can reach native Send and an existing attachment stays with its original draft. See [1.0.1 notes](docs/release-notes/v1.0.1.md).

## [1.0.0] — 2026-11-09

Paste attachments directly into Gemini and use native Send as soon as the staged draft is ready in Gemini and Claude. See [1.0.0 notes](docs/release-notes/v1.0.0.md).

## [0.9.10] — 2026-11-09

Fix attachment delivery in Claude and Gemini and restore previews for images sent directly in Claude. See [0.9.10 notes](docs/release-notes/v0.9.10.md).

## [0.9.9] — 2026-11-09

Restore browser-sent images, copyable prompts, image gallery captions and Claude diagram colors. Show the OpenRouter daily free-request count in Usage when available. See [0.9.9 notes](docs/release-notes/v0.9.9.md).

## [0.9.8] — 2026-11-09

Keep active API turns running through brief Windows checkpoint locks, bound OpenRouter’s wait for response headers, and improve authored links, image previews and copied prompts. See [0.9.8 notes](docs/release-notes/v0.9.8.md).

## [0.9.7] — 2026-11-09

Import an existing standalone HTML file directly, clarify artifact handoffs after context compaction, and restore the per-model OpenRouter effort slider. See [Stable notes](docs/release-notes/v0.9.7.md).

## [0.9.6] — 2026-11-09

Isolate Workbench browsers by chat, import standalone web builds directly, load per-model OpenRouter reasoning levels, allow larger concurrent worker batches in automatic mode, and wait for active API work before installing. See [Stable notes](docs/release-notes/v0.9.6.md).

## [0.9.5] — 2026-11-08

Present supported OpenRouter web builds as inline artifacts and open live Vite sites in their chat’s Workbench. Reuse the dedicated Brave window and restore imported image cards and code blocks. See [Stable notes](docs/release-notes/v0.9.5.md).

## [0.9.4] — 2026-11-08

Isolate managed browser windows, preserve parallel Claude chats and skip silent recovery while ChatGPT is still streaming. Restore portable scorecards and grading charts, highlight code in Desktop and Remote, and retain each OpenRouter chat’s accepted model. Restrict packaged build output to app directories. See [Stable notes](docs/release-notes/v0.9.4.md).

## [0.9.3] — 2026-11-07

Continue Claude upload observation through bounded composer remounts and recover completed images when composer-wide readiness fields are absent. Preserve native skill identity when an existing question hydrates. Report upload failure stages and refresh the recorder and native reader in open tabs. See [Stable notes](docs/release-notes/v0.9.3.md).

## [0.9.2] — 2026-11-07

Expose OpenRouter model input capabilities and send supported photo, PDF, text, audio and video attachments. Validate capabilities before dispatch and separate media transport bytes from text context estimates. Keep raw media out of compaction summary requests. Recover exact Claude attachment questions from split media/text layouts and commit their native receipt independently of transcript flushing. Remove stale Beta wording from API delivery errors. See [Stable notes](docs/release-notes/v0.9.2.md).

## [0.9.1] — 2026-11-06

Keep API outbox rows out of native browser publication, claims and opening-lease projections. Recheck the resolved target transport, and reject non-browser/unknown providers or API conversation IDs in Companion delivery before querying or opening tabs. Preserve normal browser-provider delivery and local API execution. See [Stable notes](docs/release-notes/v0.9.1.md).

## [0.9.0] — 2026-11-06

Promote the complete Beta 0.9.0–0.9.11 repair series to Stable: opt-in OpenRouter sessions and model discovery; provider-generic local tools, code mode, plugins, skills and workers; live effective/written permissions and exact task credentials; boundary steering and inference-only recovery; visible commands/background work; terminal publication acknowledgment; model-aware output and request budgets; earlier topic names; Claude attachment/draft/transcript handling; discoverable sidebar browsing; Setup navigation; and archived API context compaction with validation recovery and the normal Desktop Compact & Resume card. Preserve Stable/Beta profile and updater isolation. See [Stable notes](docs/release-notes/v0.9.0.md).

## [0.9.11 Beta] — 2026-11-05

Present API context compaction through the existing Compact & Resume card, with durable archive, summary, retry, save and actual request-accepted resume stages. Separate pre-Send recovery information from delivery errors. Retry invalid summary output up to three attempts per part, progressively requesting shorter handoffs and expanding truncated/empty output budgets within the model ceiling. Keep typed failure reasons and content-free diagnostics, exact archives, cached valid parts and existing task/process ownership. See [Beta notes](docs/release-notes/beta-v0.9.11.md).

## [0.9.10 Beta] — 2026-11-05

Add local checkpointed API context compaction at model/tool boundaries, bounded hierarchical handoff summaries and recovery of typed upstream context rejections. Verify and retain the original source archive before atomically replacing working context. Preserve the first/latest user messages, complete recent tool exchanges, unacknowledged output pages and existing turn/process/worker ownership. Support manual Compact context for idle/failed chats and queued compaction for live tasks; honour the automatic-compaction toggle. Show compaction progress and the effective saved-context estimate. Disable OpenRouter's middle-out truncation so the local receipt owner knows which tool results were actually delivered. See [Beta notes](docs/release-notes/beta-v0.9.10.md).

## [0.9.9 Beta] — 2026-11-05

Keep Setup's provider picker and API-key form reachable for OpenRouter. Exclude hidden transport steps from active-step and completion calculation, show the API Next action and use saved secure-key readiness independently of browser/tunnel state. Provider switches stay on their setup page; Back from Folder reaches the provider form. Add a visible Back to chats exit. See [Beta notes](docs/release-notes/beta-v0.9.9.md).

## [0.9.8 Beta] — 2026-11-05

Read a native Claude question's sole exact plain text item alongside media without importing media payloads. Suppress lossy app-frame readback until exact source or structured-chip proof is available, and recover historical chip presentation without creating Send authority. Preserve an upload's exact draft across one editor remount, accept positively settled tiles and re-read delayed upload observations without uploading again. Request API titles at the first validated response, reject directory-style metadata and upgrade older folder names once while preserving manual names. Make the Workbench browser discoverable before a manual tab exists and reveal an authorized new tab only in its selected chat. See [Beta notes](docs/release-notes/beta-v0.9.8.md).

## [0.9.7 Beta] — 2026-11-05

Raise the local API JSON transport limit from 2 to 16 MiB and the durable thread allowance from 6 to 32 MiB, independently of model context limits. Preserve existing chat history, tool outcomes and ownership. Share validated model definitions between the UI and runtime using the existing catalog owner, with expiry, explicit refresh, credential invalidation and independent cancellation. Show pending preparation/provider-wait stages and record safe per-phase timing/byte metadata without fabricating delivery receipts. See [Beta notes](docs/release-notes/beta-v0.9.7.md).

## [0.9.6 Beta] — 2026-11-05

Use model/context-aware API response budgets and automatically continue length-truncated responses without executing incomplete tool proposals. Repair API terminal result publication and acknowledgement, carry normal terminal renderings without the former 12K-character clip, and re-offer unacknowledged restored prefixes. Preserve session/incarnation ownership and incomplete/failed delivery. Detect unchanged exec-refusal loops across model decisions and guide owned hung-process interruption without launching another command. See [Beta notes](docs/release-notes/beta-v0.9.6.md).

## [0.9.5 Beta] — 2026-11-05

Keep API tasks alive through steering and recover transient inference failures from saved tool results. Respect provider retry delays, show reconnecting/recovered status and safe HTTP/transport failure explanations, and retain running processes. Apply direction changes at model/tool boundaries without aborting inference or dispatched tools; explicitly skip proposals not yet executed. Extend long-task bounds beyond the earlier twenty-step cap. Stable remains an unfrozen draft pending user acceptance. See [Beta notes](docs/release-notes/beta-v0.9.5.md).

## [0.9.4 Beta] — 2026-11-05

Make API Steer interrupt the exact current generation instead of silently queuing. Preserve in-flight tool receipts and background-process custody. Publish separate public progress segments around tools, trailing streaming updates and exact live command activity. Use API runtime activity in Desktop/Remote projections and keep API chats out of browser readiness/recovery. Generate short topic titles with a bounded tool-free request; protect manual names and do not retry uncertain metadata requests. Include exact schema feedback after rejected arguments and stronger workspace/artifact guidance. Stable preparation remains an unfrozen draft pending user acceptance. See [Beta notes](docs/release-notes/beta-v0.9.4.md).

## [0.9.3 Beta] — 2026-11-05

Add a shared local API harness and adapter interface. OpenRouter can spawn, report and reuse broker-owned workers, compose Core tools, call installed plugins and import/read managed skills without a browser. Recheck live grants and Read-only; retain exact turn identity through nested calls and cancellation. Restore API model IDs and never repeat uncertain API requests after restart. Direct written capability grants update the existing settings owner. Recheck transient task attachments at handler admission and recognize an exact credential after leading whitespace. Stable remains 0.8.9; real-provider and installed acceptance remain pending. See [Beta notes](docs/release-notes/beta-v0.9.3.md).

## [0.9.2 Beta] — 2026-11-05

Separate OpenRouter API readiness from browser-extension warnings without disconnecting existing browser-provider sessions. Attach OneCode API tool events to their exact turns, report the selected model route, use model-catalog context estimates instead of a global reference, and stop labeling unavailable API automatic compaction as active. Raise the previously restrictive completion budget for capable models and distinguish API truncation from browser errors. Improve first-turn tool-availability instructions across providers and briefly recheck a temporarily ambiguous task attachment after refresh, preserving strict credentials and revocations. Full signed-in native acceptance remains pending. See [Beta notes](docs/release-notes/beta-v0.9.2.md).

## [0.9.1 Beta] — 2026-11-04

Correct OpenRouter Setup to prompt directly for an API key instead of browser/extension installation. Save and remove keys through protected credential storage, invalidate model discovery after key changes, and offer the openrouter/free routing model when no exact model is selected. Preserve OpenRouter reasoning metadata in subsequent API messages without displaying it as an answer; retain OneCode local tool/session permissions. The free route uses an explicitly estimated local context budget because its upstream model varies. This remains an experimental Beta with live-provider acceptance pending. See [Beta notes](docs/release-notes/beta-v0.9.1.md).

## [0.9.0 Beta] — 2026-11-04

Experimental OpenRouter API provider with OneCode-owned sessions, model discovery, local tool calls, and bounded request handling. Repair late native acknowledgment during automatic ChatGPT turn rotation without relaxing task capabilities; preserve distinct prior/new credentials across live and restarted sessions. This is a Beta prerelease for Windows and Linux testing, not a Stable release. OpenRouter automatic context compaction and signed-in native acceptance remain pending. See [Beta notes](docs/release-notes/beta-v0.9.0.md).

## [0.8.9] — 2026-11-03

Approve existing native paths explicitly supplied in trusted Desktop/Remote user messages through the existing root owner. Preserve exact-file scope, folder contents, canonical path validation, existing aliases, revocation and capability settings. Remote resolves recorded ChatGPT sandbox links to their native chat on the phone, handles blocked popups visibly and hides inline provider reference markers. Full Windows/Linux packages and compatible capsules ship together. See [notes](docs/release-notes/v0.8.9.md) and [acceptance](docs/release-acceptance/v0.8.9.md).

## [0.8.8] — 2026-11-02

Use the unique native uploader owned by Claude's current form/dock on fresh and existing pages. Retain the prompt when attachment confirmation fails instead of clearing it while leaving the file/error behind. Preserve exact upload-state proof and one-shot dispatch; no uncertain task is resent. Companion protocol 22 is unchanged and recorder 127 refreshes the adapter/content pair. Full Windows/Linux packages and compatible capsules ship together. See [notes](docs/release-notes/v0.8.8.md) and [acceptance](docs/release-acceptance/v0.8.8.md).

## [0.8.7] — 2026-11-02

Wait up to thirty seconds for Gemini's initial model picker and exact native connector entry to load, retaining draft, route, cancellation, native model selection and connector token checks. Publish complete Windows/Linux installations and compatible cumulative capsules from the same frozen source. Companion protocol 22 is unchanged; recorder 126 replaces the loaded adapter/recorder pair. See [release notes](docs/release-notes/v0.8.7.md) and [acceptance](docs/release-acceptance/v0.8.7.md).

Retain completed Gemini approval receipts across refresh to veto another click, reject approval-only final footers, and project the native composer usage-limit strip. Recognize an exact Claude selected-skill task when its visible chip collapses, recheck a native final before silence navigation, and distinguish unchanged effort from an explicit Low endpoint choice.

## [0.8.6] — 2026-11-01

Recover exact accepted continuation receipts after a lost browser acknowledgement, retain one-shot page recovery through replacement readiness, and handle ChatGPT's native account-change Retry during an owned fresh opening. See [release notes](docs/release-notes/v0.8.6.md) and [acceptance](docs/release-acceptance/v0.8.6.md).

## [0.8.5] — 2026-10-31

Keep the trusted Windows Tailscale repair available across connection states while preserving saved routes and settings. See [release notes](docs/release-notes/v0.8.5.md) and [acceptance](docs/release-acceptance/v0.8.5.md).

## [0.8.4] — 2026-10-30

Carry the 0.8.3 reliability repairs into a new acceptance candidate. Activate the current ChatGPT picker through its native click, default empty discovery helpers to Chat mode, avoid unnecessary picker mutations for an exact account-available selection, and keep response identifiers reused across Steers from moving commentary above its correction. Restore the in-app connection dot and identify OneCode in the Windows tray. Show plugin installation progress, explicit completion/error state and visible setup instructions; export Blender MCP's verified matching bundled add-on through a Save dialog. Companion protocol 22 and recorder 119. See [release notes](docs/release-notes/v0.8.4.md) and [acceptance](docs/release-acceptance/v0.8.4.md).

## [0.8.3] — 2026-10-30

Restore progressive long-chat import and remove the premature 400 KiB native-observation cutoff, preserve Steer receipts until delivery ACK, keep late historical questions from replacing current task identity, recover Compact & Resume only after a replacement provider document is actually ready, keep fresh-chat model verification stable across provider ID churn without weakening native proof, keep Steer anchored at its insertion point, repair provider code-block capture, brand the sidebar connection state as OneCode, and carry the verified Linux dock-identity follow-up. Companion protocol 22 and recorder 118 force older loaded browser code to reload the new contracts. See [release notes](docs/release-notes/v0.8.3.md) and [verification scope](docs/release-acceptance/v0.8.3.md).

## [0.8.2] — 2026-10-30

Repair Linux duplicate-launch rollback before it can fall back to an older application and reset setup. Preserve desktop launcher identity, recover validated settings from proven downgrade resets, and recognize saved exact-route connector evidence after restart. Linux needs one complete package to replace its immutable bootstrap; Windows retains its compatible capsule path. See [release notes](docs/release-notes/v0.8.2.md) and [verification scope](docs/release-acceptance/v0.8.2.md).

## [0.8.1] — 2026-10-30

Retain existing task identity through native refresh and reconnect, and reject historical completed footers as proof that a newer Gemini or Claude task ended. Capture exposed native inline diagrams, fit expanded charts within the screen, and preserve code blocks inside native lists and quotations. Show update bytes and verification/preparation phases, and distinguish Tailscale network waits from failed Funnel permission checks. Both platform builds retain compatible 0.5.9 bases. See [release notes](docs/release-notes/v0.8.1.md) and [verification scope](docs/release-acceptance/v0.8.1.md), including pending native acceptance.

## [0.8.0] — 2026-10-29

Add a third provider to new chats, Setup, Remote and the local API while preserving existing chat and worker identity. Discover account-available current/legacy models and effort metadata, guide custom MCP and optional native skill installation, and show observed account-limit resets without task replay. Extend exact local capability authorization and retained state to the added adapter. Render React/TSX components with bundled Tailwind, Lucide and Recharts inside the existing network-closed preview. See [release notes](docs/release-notes/v0.8.0.md) and [verification scope](docs/release-acceptance/v0.8.0.md).

## [0.7.4] — 2026-10-29

Support both native ChatGPT picker layouts, default new chats to Chat while retaining explicit Work choices, add Gemini Thinking levels and recheck its exact model after warm-up. Reduce avoidable preparation delays and repair a pending-frame Steer race. See [release notes](docs/release-notes/v0.7.4.md) and [verification](docs/release-acceptance/v0.7.4.md).

## [0.7.3] — 2026-10-28

Repair retained WSL custody cleanup and validate update preparation before shutdown, preventing a Windows update from exiting without reaching its install/relaunch handoff. See [release notes](docs/release-notes/v0.7.3.md) and [verification](docs/release-acceptance/v0.7.3.md).

## [0.7.2] — 2026-10-28

Improve guided public-connection setup, idle browser delivery, exact task authorization and steering state while preserving uncertain-send guards. See [release notes](docs/release-notes/v0.7.2.md) and [verification](docs/release-acceptance/v0.7.2.md).

## [0.6.17] — 2026-10-26

Keep proved Gemini approval replies attached to their original task while partial chat history loads, and wait for approval receipts before confirming refresh readiness. Includes the Steer/local-poll and queued-follow-up repairs, durable authorization for long Compact & Resume tasks, independent chat pickup, native host pairing, Companion coexistence and updater cleanup fixes. Complete Windows/Linux downloads and compatible application capsules are built from one frozen source; Stable capsules retain the verified 0.5.9 minimum complete base. Automatic approval changes remain deferred. See [0.6.17 release notes](docs/release-notes/v0.6.17.md) and [acceptance](docs/release-acceptance/v0.6.17.md).

## [0.6.6 Beta candidate] — 2026-10-25

Keep Companion discovery and pairing on the browser's native OS when WSL forwards another installation's loopback listener. Refuse foreign-OS authenticated actions before processing observations or changing credentials. Preserve pairing through a transient native-platform lookup failure. Includes the 0.6.4 and 0.6.5 recovery, Stop/restart, startup, downloads and preview fixes. Native acceptance and stable promotion remain pending. See [0.6.6 candidate notes](docs/release-notes/v0.6.6.md).

## [0.6.5 Beta candidate] — 2026-10-25

Let a fresh explicit message restart the chat after confirmed native Stop without waiting for the old activity timer; earlier queued work and automation remain held. Bound asynchronous OS credential-storage calls so an unanswered keyring prompt cannot prevent the first window or hold state reads indefinitely. Preserve ciphertext and installation identity, discard late results, and avoid stacking native calls behind the same prompt. Includes the 0.6.4 recovery, Stop, browser-startup, file-link and preview fixes. Native acceptance and stable promotion remain pending. See [0.6.5 candidate notes](docs/release-notes/v0.6.5.md).

## [0.6.4 Beta candidate] — 2026-10-25

Recheck running tools when authorizing page recovery, bound connector startup including its initial lifecycle wait, let later explicit sends recover an unanswered browser startup, allow exact-question Stop before an assistant section mounts, separate desktop file-link clicks from model browser-control permissions, and center image-preview dialogs. Native acceptance and stable promotion remain gated on the Beta candidate. See [0.6.4 candidate notes](docs/release-notes/v0.6.4.md).

## [0.6.3] — 2026-10-24

Ship the experimental local OneCode API in the stable application channel after native IDE acceptance. IDE chats are isolated per project/thread, JetBrains retrieval/title helper calls are handled locally, prior client transcript is no longer replayed into durable OneCode history, approved IDE projects bind to OneCode's normal direct filesystem workspace, slash controls work through ordinary chat-completion clients, and Gemini completion waits resolve against the canonical response-turn identity. The release now carries complete Windows/Linux install artifacts for new users alongside smaller runtime-compatible capsules for existing installations. See [0.6.3 release notes](docs/release-notes/v0.6.3.md).

## [0.6.2 Beta] — 2026-10-24

Add an opt-in local OpenAI-compatible OneCode API for IDEs and other same-computer clients. `/new`, `/provider` and `/session` control real durable OneCode chats; chat-completion/Responses requests enter the ordinary desktop input owner so provider turns retain Core tools, permissions, skills, plugins and workers. Add live capability discovery, OS-encrypted persistent per-device authentication, explicit key rotation and a loopback-only disabled-by-default listener. Beta 0.6.2 now carries complete Windows/Linux install artifacts for new users alongside smaller capsules bound to the complete 0.5.7 Beta base; immutable-runtime or channel mismatch still fails closed. See [0.6.2 Beta release notes](docs/release-notes/v0.6.2.md) and [OneCode API](docs/ONECODE-API.md).

## [0.6.1] — 2026-10-24

Make terminal-storage refusals actionable without exposing host paths or retained terminal data. OneCode now preserves the fail-closed boundary while reporting a bounded sanitized storage cause such as access denied, storage full, busy/locked, read-only, I/O error, or an already-safe terminal custody validation failure. The application hotfix retains the verified 0.5.9 complete-base minimum on Windows and Linux. See [0.6.1 release notes](docs/release-notes/v0.6.1.md).

## [0.6.0] — 2026-10-24

Preserve journal failures as recoverable storage errors instead of revoked task authority, verify and migrate default Windows data beside the installation, resume interrupted artifact downloads, reduce Remote startup latency while retaining route custody checks, and improve Linux fonts and download progress. Add a verified GitHub stable-capsule lane against the compatible existing base. See [0.6.0 release notes](docs/release-notes/v0.6.0.md).

## [0.5.9] — 2026-10-24

Repair terminal result delivery and legacy spool recovery, worker reuse across chat handoffs, durable Stop handling, immediate folder grants, journal access failure preservation and Remote history/attachments. The Beta validation release exercised native Windows and Linux internal updates. See [0.5.9 release notes](docs/release-notes/v0.5.9.md).

## [0.5.0] — 2026-10-23

Ship the first full Windows x64 + Linux x64 release, including AppImage/DEB packaging and a verified AppImage application-hotfix foundation. Repair Linux embedded-browser bounds, preserve fresh authenticated Core routing for plans/plugins/sub-agents, add pre-Send image preview, bundle the supported Linux dictation runtime, and carry forward the accepted Tailscale, connector-identity, transcript and long-response reliability repairs. See [0.5.0 release notes](docs/release-notes/v0.5.0.md).

## [0.4.8] — 2026-10-22

Retain the exact unresolved turn for Continue/steering, keep long tool responses alive through the connector, and fail interrupted proxy streams without replaying uncertain work. See [0.4.8 notes](docs/release-notes/v0.4.8.md).

## [0.4.7] — 2026-10-22

Align the previous native-message identity used during steering and receipt tracking, retain the replacement working turn, restore normal 90-second silence recovery, and extend exact authored-input refresh to ChatGPT before first tool use. Preserve one-shot refresh, current-source checks and no Send replay. See [0.4.7 notes](docs/release-notes/v0.4.7.md).

## [0.4.6] — 2026-10-22

Register the exact acknowledged message's turn while its mounted browser bubble is temporarily unreadable, preventing local authorization from waiting for a missing turn. Preserve accepted-Send custody, cancellation and exactly-once registration without resending the task or extending credentials. Upgrade the paired Companion recorder and include the fix in What's new. See [0.4.6 release notes](docs/release-notes/v0.4.6.md).

## [0.4.5] — 2026-10-22

Report hotfix byte progress, pin full-installer downloads to the selected tag, and stage a verified required full release plus its hotfix for one shutdown and final relaunch. Add publisher-verified base metadata and fail closed before installation on mismatched inputs. Ship a complete cumulative installer containing the 0.4.4 What's new pane and earlier connection fixes. See [0.4.5 release notes](docs/release-notes/v0.4.5.md).

## [0.4.4] — 2026-10-22

Restore current release highlights in the existing What's new pane after an update, defer the summary while another dialog is open, and add Settings → General → What's new → View changes for reopening it. Ship the first application hotfix release for compatible 0.4.3 installations without uploading another full installer. Earlier connection recovery and timeout fixes are included. See [0.4.4 release notes](docs/release-notes/v0.4.4.md).

## [0.4.3] — 2026-10-22

Allow slow valid public HTTPS/MCP checks to complete and distinguish timeouts from TLS failures. Enable verified Windows application hotfix bundles through the existing internal updater, with native runtime compatibility checks, coordinated restart and rollback copies. Existing installations receive this enabling release through the normal full installer. See [0.4.3 release notes](docs/release-notes/v0.4.3.md).

## [0.4.2] — 2026-10-21

Add Windows recovery for a Tailscale public TLS failure while the local connector remains healthy. Settings offers Repair public connection, rechecks the owned route, requests Windows consent to restart Tailscale, and verifies public access again. Failed public checks no longer remain labelled Connected. Saved connector URLs, account state, routes and chats are preserved. See [0.4.2 release notes](docs/release-notes/v0.4.2.md).

## [0.4.1] — 2026-10-21

Repair Cloudflare DNS negotiation so either supported DNS resolver can independently verify the public connector when the other resolver is unreachable. This fixes connections stuck at Connecting on affected hotspots for both ChatGPT and Gemini. Saved URLs, Remote routes, permissions and chats are preserved. See [0.4.1 release notes](docs/release-notes/v0.4.1.md).

## [0.4.0] — 2026-10-21

Consolidate permitted local tools, plugins and managed skills under OneCode Core. Add durable interval checks for ChatGPT and Gemini, preserve Remote project composer and delivery ownership, repair native steering and restored browser openings, and automate supported Windows Tailscale setup. Correct image-card recovery and Gemini image export, add inline local photos and playable MP4/WebM videos on desktop and Remote, and recover from transient Tailscale startup/network failures without replaying route changes or messages. See [0.4.0 release notes](docs/release-notes/v0.4.0.md).

## [0.3.6] — 2026-10-19

Unify Gemini and ChatGPT handoff capture around completed Markdown replies without a save-tool approval. Preserve the original task across native manual approval replies, include published tool titles in connector-scoped auto-approval, and repair the fresh Gemini editor remount before warm-up. Add optional native ChatGPT skill export and shorter authorized prompts, preserve late progress placement, and forward native screenshots as images without base64 text overflow. See [0.3.6 release notes](docs/release-notes/v0.3.6.md).

## [0.3.5] — 2026-10-18

Repair desktop compaction and successor authorization on both providers, repeated attachment confirmation, first-message tool access and completed chats remaining Thinking or Active. Reduce Tailscale startup waits and finish provider-neutral status/test-fixture cleanup. Windows x64 internal updates use compatibility version 0.3.500. See [0.3.5 release notes](docs/release-notes/v0.3.5.md) and [installed acceptance](docs/release-acceptance/v0.3.5.md).

## [0.3.4.5] — 2026-10-18

Repair handoff pickup, native provider checkpoints, successor placement, steering and approval-policy isolation. Expose read-only local session history and identify context counts as OneCode estimates. See [0.3.4.5 release notes](docs/release-notes/v0.3.4.5.md).

## [0.3.4] — 2026-10-18

Add the Computer use plugin with official CUA Driver discovery/download and shared-daemon support. Recognize native worker stops and use provider-neutral shared notices.

## [0.3.3] — 2026-10-17

Repair Gemini worker recovery and model selection, account-specific native model discovery, task delivery receipts, connector discovery and Windows update/relaunch. See [0.3.3 release notes](docs/release-notes/v0.3.3.md).

## [0.3.2] — unpublished candidate

Repairs in validation: exact provider-scoped worker attribution, completion through code mode, live tool schemas and discovery, parallel delivery, provider-neutral status, and Windows update/relaunch. See [0.3.2 release notes](docs/release-notes/v0.3.2.md). Publication remains gated on final installed acceptance.

## 0.3.0 — 2026-10-17

See [0.3.0 release notes](docs/release-notes/v0.3.0.md) for provider setup, connector naming, companion and updater fixes, validation and remaining limits.

Earlier changes are recorded in the [GitHub releases](https://github.com/hassanradwannn/OneCode/releases).
