# OneCode

OneCode connects AI providers to local files, commands, MCP plugins, skills and parallel agents. Your chosen provider runs the model while OneCode manages tool execution, permissions and chat history.

## Install and set up

**Latest Stable [OneCode 2.0.8](https://github.com/hassanradwannn/OneCode/releases/tag/v2.0.8)** · [Release notes](docs/release-notes/v2.0.8.md) · [SHA-256 checksums](https://github.com/hassanradwannn/OneCode/releases/download/v2.0.8/SHA256SUMS.txt)

- **Windows x64** [Installer](https://github.com/hassanradwannn/OneCode/releases/download/v2.0.8/OneCode-Setup-x64.exe)
- **macOS 13.5 or later** [Apple Silicon DMG](https://github.com/hassanradwannn/OneCode/releases/download/v2.0.8/OneCode-macOS-arm64.dmg) · [Intel DMG](https://github.com/hassanradwannn/OneCode/releases/download/v2.0.8/OneCode-macOS-x64.dmg)
- **Linux x64** [AppImage](https://github.com/hassanradwannn/OneCode/releases/download/v2.0.8/OneCode-Linux-x64.AppImage) · [DEB](https://github.com/hassanradwannn/OneCode/releases/download/v2.0.8/OneCode-Linux-x64.deb)

Already using OneCode? Open **Settings → General → Check for updates**.

1. Install OneCode and open **Settings → Setup**. On a Mac, open the matching DMG and copy OneCode into Applications first. The Mac package uses an ad-hoc signature.
2. For browser chats, select **ChatGPT**, **Gemini**, or **Claude** and pick the browser where you use that account. Follow Setup to load the bundled **OneCode Companion** in Chrome, Edge, or Brave. For an API or local model, use **Settings → Models & providers**. In **OpenAI-compatible API**, enter the endpoint’s API base URL and its key if required, then select a detected model.
3. For browser chats, select **Connect** in Setup. Fresh installs use **srv.us**. You can choose another transport in Advanced settings. When the connection checks pass, copy the **OneCode Core** URL shown in Setup and use it to add and enable the connector in your browser chat account.
4. Approve a working folder, choose the capabilities you need, and start the chat in OneCode.

If you use several computers, give each one a distinct name in Setup and use its own connector URL. Keep connector and Remote links private. [Windows setup](docs/WINDOWS-SETUP.md#install-and-connect) · [Linux setup](linux/README.md) · [Firefox availability](docs/WINDOWS-SETUP.md#firefox) · [Privacy Policy](PRIVACY.md) · [Security](SECURITY.md)

## Remote access

On the host computer, open **Settings → Remote**, turn on Remote mode, and copy the link. Keep OneCode running on the host. When using the Tailscale option, connect the visiting device to your tailnet. Turning off Remote revokes browser access.

## Update OneCode

Open **Settings → General → Check for updates → Install when done**. Windows, macOS, Linux AppImage, and DEB can apply compatible application updates. macOS offers a new DMG for changes to its native runtime. Full DEB upgrades use the package manager. [Release history](https://github.com/hassanradwannn/OneCode/releases) · [Changelog](CHANGELOG.md)

## Tools and guides

- **Plugins and computer use.** Discover and enable integrations, including CUA Driver, under **Plugins**. [Plugin guide](docs/plugins.md)
- **Web search.** Workbench uses Google for searches. Connect **Exa Web Search** from Plugins to search and read pages without an API key. You can add a key in the plugin settings.
- **Native skills.** Setup can export optional skills for ChatGPT, Gemini, or Claude. The Core connector supplies tools independently of those skills. [Skills and providers](docs/MULTI-PROVIDER-COMPATIBILITY.md)
- **Local API.** Connect a trusted client to the experimental OneCode API. [API guide](docs/ONECODE-API.md)
- **Long tasks.** Use **Compact & Resume** to carry a saved handoff into a new chat. Schedule recurring local checks under **Settings → Agents & automation → Scheduled checks**. [Session behavior](docs/PROVIDER-SESSIONS.md) · [Architecture](docs/ARCHITECTURE.md)

## Build from source

```sh
npm ci
npm run verify
```

Use `npm run dev` to start development. Package on the target OS with `npm run dist:x64` for Windows x64, `npm run dist:mac:arm64` or `npm run dist:mac:x64` for macOS, or `npm run dist:linux:x64` for Linux x64. OneCode ships under the [MIT license](LICENSE), with third-party notices and attribution to the [upstream project](https://github.com/totec448-spec/chat-on-steroids).
