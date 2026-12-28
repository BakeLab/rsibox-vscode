# Changelog

## 0.3.0

- Require VS Code 1.92+ to match the bundled SDK's Node.js 20 runtime requirement (including Web Crypto and `AbortSignal.any`).
- Add strict ESLint and ShellCheck CI; fix stale sessions, Jupyter connection invalidation, CSP-blocked styles, state filtering, TTL refresh, and partial download writes.
- Migrated control-plane operations from shelling out to the CLI to the official `@rsibox/sdk` TypeScript SDK (`BakeLab/rsibox_sdk`), bundled into the extension with zero runtime npm dependencies.
- Added secure in-editor API key sign-in/sign-out backed by VS Code `SecretStorage` (with automatic verification via `GET /v1/me`) while preserving compatibility with `RSIBOX_API_KEY`, `RSIBOX_PROJECT`, and `~/.config/rsibox/session-*.json` browser sessions.
- Added in-extension project switching persisted in VS Code state and replaced `rsibox.cliPath` with `rsibox.apiUrl`.
- Upgraded remote Jupyter kernel access to authenticated, end-to-end encrypted local port forwarding with automatic port exposure on new Jupyter sandboxes, and bundled the native `rsibox 1.7.0` connection helper into all five platform `.vsix` packages (`linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64`) so no separate CLI installation is required.
- Switched file uploads and downloads to direct transfers with SHA-256 verification, atomic local writes, and cancellation support.

## 0.2.0

- Added native local `.ipynb` GPU Jupyter kernel integration via Microsoft's official `ms-toolsai.jupyter` `JupyterServerProvider` (`createJupyterServerCollection`) API (`RSIBox GPU Sandboxes`), consuming `rsibox jupyter [BOX_ID] --json --no-browser`.
- Added in-picker **Create New RSIBox GPU Sandbox for Jupyter...** command via `collection.commandProvider` so users can provision and attach a new GPU sandbox without leaving their notebook.
- Added in-memory connection caching with automatic invalidation on box stop, refresh, project switch, or sign-out.
- Added `RSIBox: Attach Jupyter Kernel` (`rsibox.connectJupyter`) command, Control Center `Jupyter` action button, and graceful degradation / one-click install prompt when `ms-toolsai.jupyter` is not installed.
- Added optional `region` (`[region]` badges) and `tunnels` (`Jupyter :8888` highlighting) parsing and display for multi-region and unified virtual domain readiness, remaining backwards-compatible with older control planes.

## 0.1.0

- Initial release of the RSIBox VS Code extension.
- Activity Bar Control Center webview with project switcher, dynamic GPU offers, collapsible Create Box panel, live TTL countdowns, and one-click Desktop VS Code / Web (`vscode.dev`) Remote Tunnel connections.
- GitHub device-login prompt interception with one-click copy & open.
- Native QuickPick actions for `box exec`, `box package-set` (`accelerator` / `docker`), `box upload`, `box download`, lifecycle events, JSON inspection, and `box stop`.
- Live status bar indicator with expiration warnings.
- Zero runtime npm dependencies; thin GUI wrapper over the `rsibox` CLI.
