# Security

OneCode can connect your chosen AI provider to tools running under your OS account. Fresh profiles enable the Read capability, start with no approved folders, and leave workers and unattributed calls off. Fresh profiles select srv.us and can connect automatically. Review the connection and permissions in Setup. [Privacy Policy](PRIVACY.md)

File tools check approved folders. Shell commands run with your normal OS privileges and can access files outside those folders. Optional desktop tools can observe or control your desktop. Enable these capabilities only when you intend to use them.

Linux packages rely on unprivileged user namespaces for Chromium sandboxing. The AppImage's conditional `--no-sandbox` fallback reduces process isolation on hosts that prohibit those namespaces; it does not provide an equivalent sandbox. Prefer a host configuration that supports Chromium's sandbox.

MCP services bind to loopback. The selected tunnel can make them reachable through HTTPS. OneCode protects local tool dispatch with secret connector paths and revocable per-conversation capabilities. Remote uses separate pairing and revocation controls. Keep connector and Remote links private.

The browser companion is paired separately. Its required debugger permission supports scoped background rendering of its owned Gemini tabs. Automatic tool approvals apply only to enabled tools on the exact OneCode connector involved. The companion does not grant extra local permissions or bypass provider usage limits.

Credentials use Electron's secure storage, backed by DPAPI on Windows, Keychain on macOS, and a supported desktop keyring on Linux. Local chat history and tool recordings are separate files outside that credential store. Anyone with access to your OS account may be able to read them. Removing the application can leave its local data folder in place.

Verify downloads against the checksums listed with each GitHub release. Follow your provider's account restrictions and terms. OneCode cannot change quota or account entitlements.

macOS verifies the publisher signature and file inventory of each application update before loading it. This update retains the installed app bundle. Releases that change native components use a full DMG.

For a vulnerability, choose **Report a vulnerability** on the repository’s Security tab. Include the app version, affected platform, and a short description with synthetic data. Keep live credentials and private details out of public issues. Rotate any exposed credentials. [Report privately](https://github.com/hassanradwannn/OneCode/security)
