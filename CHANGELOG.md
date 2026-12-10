# Changelog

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
