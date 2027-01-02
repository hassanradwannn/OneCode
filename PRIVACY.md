# OneCode Privacy Policy

Effective January 1, 2027. This policy covers the OneCode desktop app, its browser Companion, and OneCode Remote. The OneCode project limits its use of app and Companion data to operating, maintaining, and securing the features described here.

## What OneCode keeps on your device

- Your OneCode profile stores settings, approved folders and permissions, plugin configuration, and browser pairing. OneCode can also retain its copy of chats, attachments and generated files, tool inputs and results, and diagnostics in that local profile.
- OneCode protects saved API keys, connector credentials, and other stored secrets with the operating system’s credential protection. Chat recordings, downloaded files, and activity logs are separate. Access to your OS account or its backups may expose those files.
- The optional local usage view reads reports from installed Codex and Claude Code to show token counts and limits. Activity logs and charts are local. Usage can be sent to an AI provider when you ask for it in a chat.

## What can leave your device

- **AI providers.** Your chosen chat service receives the prompts, attachments, tool results, and other context required to run your chat. This can include excerpts from approved files, command output, or screenshots from an enabled tool. Browser chats use your existing provider account. API chats send requests to the endpoint you configure. For an OpenAI-compatible connection, OneCode requests the endpoint’s model list and available model metadata. Saved keys are scoped to the configured API base URL. The service’s own policy and your account settings govern its copies. [OpenAI](https://openai.com/policies/privacy-policy/) · [Gemini](https://support.google.com/gemini/answer/13594961) · [Anthropic](https://www.anthropic.com/legal/privacy) · [OpenRouter](https://openrouter.ai/privacy)
- **Browsing and search.** Sites you open receive normal browser requests. Your search service receives your query. Where available, the Exa integration sends search queries and requested page URLs to Exa. You can connect within its keyless limits or enter your own API key. [Google](https://policies.google.com/privacy) · [Exa](https://exa.ai/privacy-policy)
- **Tools and plugins.** Enabled integrations receive the arguments supplied to their tools, which may contain text, URLs, files, or other data. A local plugin runs with your OS account’s privileges and can make its own network requests. Review its publisher and permissions before enabling it.
- **Connectors and Remote.** If you connect a cloud provider or enable Remote, the selected tunnel or relay carries the traffic. With Remote enabled, paired browsers can receive the chat and files you open there and retain pairing information. Keep connector and Remote links private. The relay operator’s policy governs traffic and connection metadata it handles. [srv.us](https://docs.srv.us/) · [Tailscale](https://tailscale.com/privacy-policy) · [Cloudflare](https://www.cloudflare.com/privacypolicy/)
- **Updates and downloads.** OneCode contacts GitHub to check for releases and download updates. Plugin installation can contact the plugin publisher, package registry, or runtime distributor. Those services can receive ordinary request information such as your IP address. [GitHub](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement)

## Browser Companion permissions

The Companion uses browser storage for preferences and pairing, and communicates with the OneCode desktop app over loopback. Its tab and scripting permissions support submitting chats, capturing chat history and attachments, and managing tabs on supported provider sites. Its debugger permission supports background rendering on OneCode-managed tabs. Optional site permissions support browser tools on sites you authorize. Your browser can remove the Companion or revoke its optional site access.

## Your controls and data removal

- Review file, command, and desktop permissions in Setup. You can remove folder access, disable tools and plugins, disconnect providers, and turn off automatic connection. Use **Settings → Remote** to turn off Remote or revoke pairing.
- Use **Recording storage** to clear the recordings it manages. Uninstalling OneCode can leave its data folder on your device. To erase the whole local profile, quit OneCode and remove its data folder. Check backups and files saved outside the profile separately.
- Remove provider-side chats, uploaded files, connected apps, or credentials through the provider’s account settings. Other services have their own privacy policies and retention controls.

## Questions and changes

The policy’s effective date will change when it is updated. For general privacy questions, open a GitHub issue with the OneCode maintainer. Leave private chats, screenshots, logs, and credentials out of public issues. Use private vulnerability reporting if you discover an unintended disclosure or another security issue. [Open an issue](https://github.com/hassanradwannn/OneCode/issues) · [Report privately](https://github.com/hassanradwannn/OneCode/security)
