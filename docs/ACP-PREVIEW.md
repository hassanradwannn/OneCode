# OneCode ACP developer preview

OneCode Desktop supports ACP v1 and the ACP v2 preview over stdio. It is not a general-purpose CLI or an independent agent runtime. The adapter uses newline-delimited JSON-RPC over standard input/output, while Desktop owns durable input delivery, provider conversations, tool execution, permissions and recording.

## Coding-agent development milestone

- ACP initialization, connection-local session creation, text prompts, session updates and cancellation.
- Existing provider routes: ChatGPT, Gemini, Claude, OpenRouter and Ollama. The exported provider is the default for new sessions. Use the Provider selector or `/provider` before the first prompt. Each Desktop conversation retains its provider.
- A new ACP session reserves its UUID before its first input; a durable ACP registry binds that UUID to the exact Desktop chat and latest admitted input. List, resume, and replay settled ACP-owned sessions. Use `session/load` in v1 or `session/resume` with the `start` replay cursor in v2. Close releases the connection-local handle, not the Desktop history.
- OneCode uses the accessible working directory sent by your IDE. Local file tools use that workspace for the IDE-owned turn. The folder stays outside the global approved-folders list, and tool permissions still follow OneCode settings.
- The Desktop outbox remains the only prompt delivery owner. An uncertain HTTP mutation is reconciled by the original input UUID, not resent.
- Send text, embedded text resources, approved local file references, or up to four PNG, JPEG, WebP or GIF images within the 320,000-character combined base64 limit. File references must resolve inside the session's workspace. Separate IDE projects can be on different drives.
- The model picker and `/model` use the selected provider’s observed models. The adapter validates the model and reasoning choice again at send time.
- Exact live tool identities, recorded completion, bounded results, approved locations and retained edit-review diffs are projected into ACP tool cards. Successful recorded plan updates become ACP plan updates.
- API-provider output streams at completed-line boundaries. ACP v2 can also update previously displayed browser text when the provider revises a snapshot. ACP v1 and OpenIDEA 0.1.x browser replies use the settled transcript. OpenIDEA 0.1.x appends replacements and could otherwise duplicate revised text.
- Cancellation uses the existing cancel-input and exact-turn Stop paths. A Stop can cancel an unaccepted API request owned by the IDE. ChatGPT and other browser providers need an exact native receipt before OneCode can stop the submitted turn. OpenIDEA Send Now uses Stop followed by the queued correction. A request is not considered cancelled without a recorded cancelled/not-sent input or a stopped turn.

## Installed preview setup

Open Settings → Agent. Turn on Local control API and Allow actions, ensure session recording is enabled, then enable ACP. Name and pair each IDE to make its configuration independently revocable, or use the shared local client for existing ACP sessions. Select a provider and use **Copy acp.json**, **Open acp.json**, or **Open file location**. The shared configuration lives at `acp-preview/acp.json` in the active profile. Each pairing has its own configuration file in the same folder. Import this file into the IDE, or enter its command, args and environment fields in the IDE's custom agent dialog. Keep OneCode running and open your project in the IDE. The installed app materializes its adapter with the bundled Node runtime; reopen or copy the configuration after updates to use the latest adapter. No key is present in the exported JSON. Turning ACP off disables the ACP-specific credential and routes, not the separately enabled general control API.

## Developer setup

1. Build the ACP feature branch of OneCode using the normal application build process. A stock v1.7.2 installation does not have the preview endpoints.
2. Start a development instance with an isolated profile. Do not alter the production profile or run two instances against the same profile.
3. In that instance enable **Local control API**, **Allow actions**, and **Enable ACP** in Settings → Agent. Enable session recording. Open the project directory in the IDE. The ACP session picks up that directory automatically.
4. Find the development instance's actual user-data directory. The existing Control API writes its private discovery files to the `control-api` subdirectory. Do not copy its token into an IDE configuration or a repository.
5. Configure a trusted local ACP client to launch Node with the absolute path to `scripts/onecode-acp.mjs`.

Example values for an OpenIDEA-style custom-agent dialog:

| Field | Value |
| --- | --- |
| Name | OneCode ACP Preview |
| ID | onecode |
| Command | Absolute path to `node.exe` (Windows) or `node` (Linux) |
| Arguments | Absolute path to `scripts/onecode-acp.mjs` (quote paths with spaces) |
| Environment | `ONECODE_CONTROL_DIR` = absolute path to the development profile's `control-api` directory; `ONECODE_ACP_PROVIDER` = e.g. `ollama` or `chatgpt` |

Equivalent example ACP configuration for clients supporting the JetBrains-style format (replace placeholders with local absolute paths; never commit private profile paths):

```json
{
  "agent_servers": {
    "OneCode": {
      "command": "C:/path/to/node.exe",
      "args": ["C:/path/to/OneCode/scripts/onecode-acp.mjs"],
      "env": {
        "ONECODE_CONTROL_DIR": "C:/path/to/development-profile/control-api",
        "ONECODE_ACP_PROVIDER": "ollama"
      }
    }
  }
}
```

The executable checks the loopback endpoint, protocol, process identity, actions switch and required route discovery before accepting ACP traffic. Standard output contains only JSON-RPC; startup diagnostics go to standard error. The source launcher requires a compatible Node runtime on the machine; the installed Agent settings page instead exports an adapter using OneCode's bundled runtime.

## Source ownership

| Source | Responsibility |
| --- | --- |
| `src/acp/agent.mjs` | ACP lifecycle, configuration, references, incremental output, tool projection and cancellation |
| `src/acp/runtime.mjs` | Authenticated loopback client, no mutation retries |
| `src/acp/stdio.mjs` | Bounded newline-delimited JSON-RPC |
| `scripts/onecode-acp.mjs` | Source launcher |
| `src/main/acp-control.ts` | Approved project/context lookup, catalog, saved sessions and exact input-to-turn projection |
| `src/main/acp-sessions.ts` | Durable ACP session/input ownership registry |
| `src/main/control-api.ts` | Existing authenticated loopback listener and separate ACP-only bearer |
| `src/main/control-actions.ts` | Scoped ACP admission through the existing durable send/cancel/stop owner |
| `src/shared/control-api.ts` | Advertised preview routes |

## Security and compatibility boundaries

Shared and paired ACP credentials are limited to ACP routes. Pairing a client assigns it a distinct credential and limits it to its own ACP sessions. Revoke the selected pairing from Settings → Agent. The scope relies on a trusted local OS account and its private OneCode profile.

Gemini approval cards can appear as ACP permission requests tied to the current recorded turn. OneCode applies the selected answer once to that exact native card. Other provider or application permission surfaces remain in OneCode. ACP supports HTTP MCP declarations for matching enabled, connected plugins already configured in OneCode. Authentication and tool dispatch stay with OneCode Plugins. The adapter refuses IDE-supplied headers and executables.

Unsettled, pruned, or externally advanced sessions can be unavailable for resume. The IDE receives the retained redacted messages and tool results. Provider-owned image output, IDE filesystem and terminal delegation, and audio are outside the current preview.

If a transport failure, ambiguous ownership, abnormal end, truncation, or timeout occurs after admission, the preview fails closed. Inspect the original task in Desktop; do not automatically send it again. Disconnecting the IDE does not imply cancellation of a dispatched provider task.

## Validation

Run from the feature worktree:

```powershell
node --test test/acp-preview.test.mjs
npx --no-install vitest run test/acp-control-preview.test.ts
npm run typecheck
npm run build
```

The local test suite is intentionally kept outside public Git according to the existing project policy. Mock-based protocol tests include a real Node subprocess and authenticated mock HTTP service. They do not substitute for an isolated real Desktop integration or OpenIDEA/provider acceptance test.

Protocol references:

- https://agentclientprotocol.com/protocol/v1/initialization
- https://agentclientprotocol.com/protocol/v1/session-setup
- https://agentclientprotocol.com/protocol/v1/prompt-turn
- https://agentclientprotocol.com/protocol/v1/transports
