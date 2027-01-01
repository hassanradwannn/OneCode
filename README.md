# OneCode

OneCode connects AI providers to local files, commands, MCP plugins, skills and parallel agents. Your chosen provider runs the model while OneCode manages tool execution, permissions and chat history.

## Install and set up

**Latest Stable [OneCode 1.8.12](https://github.com/hassanradwannn/OneCode/releases/tag/v1.8.12)** · [Release notes](docs/release-notes/v1.8.12.md) · [SHA-256 checksums](https://github.com/hassanradwannn/OneCode/releases/download/v1.8.12/SHA256SUMS.txt)

- **Windows x64** [Installer](https://github.com/hassanradwannn/OneCode/releases/download/v1.8.12/OneCode-Setup-x64.exe)
- **Linux x64** [AppImage](https://github.com/hassanradwannn/OneCode/releases/download/v1.8.12/OneCode-Linux-x64.AppImage) · [DEB](https://github.com/hassanradwannn/OneCode/releases/download/v1.8.12/OneCode-Linux-x64.deb)

1. Install OneCode and open **Settings → Setup**.
2. For browser chats, select **ChatGPT**, **Gemini**, or **Claude** and pick the browser where you use that account. Follow Setup to load the bundled **OneCode Companion** in Chrome, Edge, or Brave. For an API or local model, use **Settings → Models & providers**.
3. For browser chats, select **Connect** in Setup. Fresh installs use **srv.us**. You can choose another transport in Advanced settings. When the connection checks pass, copy the **OneCode Core** URL shown in Setup and use it to add and enable the connector in your browser chat account.
4. Approve a working folder, choose the capabilities you need, and start the chat in OneCode.

If you use several computers, give each one a distinct name in Setup and use its own connector URL. Keep connector and Remote links private. [Windows setup](docs/WINDOWS-SETUP.md#install-and-connect) · [Linux setup](linux/README.md) · [Firefox availability](docs/WINDOWS-SETUP.md#firefox) · [Privacy Policy](PRIVACY.md) · [Security](SECURITY.md)

## Remote access

On the host computer, open **Settings → Remote**, turn on Remote mode, and copy the link. Keep OneCode running on the host. When using the Tailscale option, connect the visiting device to your tailnet. Turning off Remote revokes browser access.

## Update OneCode

Open **Settings → General → Check for updates → Install when done**. Compatible Windows, Linux AppImage, and DEB installs can apply a verified application update. Full DEB upgrades use the package manager. If your installed version cannot update, use the current installer above. [Release history](https://github.com/hassanradwannn/OneCode/releases) · [Changelog](CHANGELOG.md)

## Tools and guides

- **Plugins and computer use.** Discover and enable integrations, including CUA Driver, under **Plugins**. [Plugin guide](docs/plugins.md)
- **Native skills.** Setup can export optional skills for ChatGPT, Gemini, or Claude. The Core connector supplies tools independently of those skills. [Skills and providers](docs/MULTI-PROVIDER-COMPATIBILITY.md)
- **Local API.** Connect a trusted client to the experimental OneCode API. [API guide](docs/ONECODE-API.md)
- **Long tasks.** Use **Compact & Resume** to carry a saved handoff into a new chat. Schedule recurring local checks under **Settings → Agents & automation → Scheduled checks**. [Session behavior](docs/PROVIDER-SESSIONS.md) · [Architecture](docs/ARCHITECTURE.md)

## Build from source

```sh
npm ci
npm run verify
```

Use `npm run dev` to start development. Use `npm run dist:x64` for a Windows x64 package or `npm run dist:linux:x64` for Linux x64. OneCode ships under the [MIT license](LICENSE), with third-party notices and attribution to the [upstream project](https://github.com/totec448-spec/chat-on-steroids).
