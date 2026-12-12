# OneCode ACP developer preview

This is an ACP v1 adapter for the running OneCode Desktop application. It is not a general-purpose CLI or an independent agent runtime. The adapter uses newline-delimited JSON-RPC over standard input/output, while Desktop owns durable input delivery, provider conversations, tool execution, permissions and recording.

## Coding-agent development milestone

- ACP initialization, connection-local session creation, text prompts, session updates and cancellation.
- Existing provider routes: ChatGPT, Gemini, Claude, OpenRouter and Ollama. The selected provider is fixed for the connection and each Desktop conversation retains its provider. Live provider acceptance has not yet been performed.
- A new ACP session reserves its UUID before its first input; a durable ACP registry binds that UUID to the exact Desktop chat and latest admitted input. Session listing and resume are supported for settled ACP-owned sessions. Close releases the connection-local handle, not the Desktop history.
- IDE working directories must match an existing OneCode project and an approved, accessible folder. Neither ACP nor IDE-supplied metadata grants a root, adds a project, installs plugins or runs commands.
- The Desktop outbox remains the only prompt delivery owner. An uncertain HTTP mutation is reconciled by the original input UUID, not resent.
- Text and approved local file references are supported. Additional directories must already belong to the approved project context.
- Observed provider model and reasoning options are exposed through ACP configuration options and validated again at send time.
- Exact live tool identities, recorded completion, bounded results, approved locations and retained edit-review diffs are projected into ACP tool cards. Successful recorded plan updates become ACP plan updates.
- API-runner output supports conservative incremental text at safe completed-line boundaries. Browser-provider snapshots remain buffered until exact turn completion because ACP text chunks are append-only and native observations can revise text. This is not universal token streaming.
- Cancellation uses the existing cancel-input and exact-turn Stop paths. Opening input cancellation can be refused by the existing owner. A request is not considered cancelled without a recorded cancelled/not-sent input or a stopped turn.

## Installed preview setup

Open Settings → Agent. Turn on Local control API and Allow actions, ensure session recording is enabled, then enable ACP. Select a provider and use **Copy acp.json**, **Open acp.json**, or **Open file location**. The generated file lives at `acp-preview/acp.json` under the effective OneCode profile and is refreshed when the provider changes while ACP is enabled or when any export button is used. Import this file into the IDE, or enter its command, args and environment fields in the IDE's custom agent dialog. Keep OneCode running and approve the IDE's exact project directory in OneCode Workspace. The installed app materializes its adapter with the bundled Node runtime; reopen or copy the configuration after updates to use the latest adapter. No key is present in the exported JSON. Turning ACP off disables the ACP-specific credential and routes, not the separately enabled general control API.

## Developer setup

1. Build the ACP feature branch of OneCode using the normal application build process. A stock v1.7.2 installation does not have the preview endpoints.
2. Start a development instance with an isolated profile. Do not alter the production profile or run two instances against the same profile.
3. In that instance enable **Local control API**, **Allow actions**, and **Enable ACP** in Settings → Agent. Enable session recording. Add the exact IDE project directory as a OneCode project and approve its folder through the normal permissions UI.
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

This opt-in preview uses a separate random ACP bearer, stored in the private control discovery directory and rotated on listener restart. It cannot authorize general control routes. ACP-owned inputs and sessions are checked against the durable registry. This remains a trusted same-user local IDE integration, not OS sandboxing or individually revocable IDE pairing. A process with access to the whole profile could independently read other credentials. Old adapters using the general bearer should be replaced by copying the new configuration.

Resume is not full history replay via `session/load`: the client must retain its transcript. Unsettled, pruned, superseded or externally advanced sessions fail closed. IDE-supplied MCP servers are refused; OpenIDEA honors the explicit stdio-disabled compatibility flag, but this is not complete ACP v1 MCP support. Embedded resources, images, audio, IDE-native permission dialogs and file/terminal delegation are not implemented. Existing OneCode permissions remain authoritative. No ACP service is opened when the existing Control API is disabled.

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
