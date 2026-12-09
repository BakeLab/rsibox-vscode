# RSIBox for Visual Studio Code

A lightweight, zero-runtime-dependency VS Code extension for managing [RSIBox](https://rsibox.ai) cloud CPU & GPU sandboxes and connecting directly in Desktop VS Code or `vscode.dev` via Remote Tunnels.

This extension is a thin GUI wrapper over the official `rsibox` CLI (`pip install rsibox`).

## Features

- **Activity Bar Control Center**: View all active and past Boxes, switch projects, and monitor live 1-second TTL countdowns with expiration warnings.
- **Dynamic Box Creation**: Collapsible Create Box panel populated directly from `rsibox project offers --json` (CPU-only + offered GPU models/counts, quick resource presets, lifetime pills, and network mode).
- **One-Click Desktop VS Code & Web Connections**: Runs `rsibox code <id> --no-browser --accept-server-license-terms`, intercepts GitHub device-login prompts with a one-click **Copy Code & Open GitHub** notification, and opens `vscode-remote://tunnel+<name>/root/workspace` in a new Desktop VS Code window (or `vscode.dev` in your browser).
- **Box Operations (`···`)**:
  - Run Shell Commands (`rsibox box exec`) with live streaming output
  - Install Package Sets (`accelerator` / `docker`) with live streaming output
  - Upload & Download Files (`rsibox box upload` / `rsibox box download`)
  - View Lifecycle Events (`rsibox box events --json`)
  - Inspect Raw JSON (`rsibox box get`)
  - Stop Box with confirmation (`rsibox box stop`)
- **Live Status Bar**: Shows active Box count and soonest-expiring countdown in the bottom status bar, turning warning/error color when < 15m / < 5m remain.

## Prerequisites

1. Install the `rsibox` CLI:
   ```bash
   pip install rsibox
   ```
2. Sign in via `rsibox login` (or click **Sign in with rsibox login** inside the RSIBox sidebar, or set `RSIBOX_API_KEY`).
3. For **Desktop VS Code** connections, install Microsoft's [Remote - Tunnels](https://marketplace.visualstudio.com/items?itemName=ms-vscode.remote-server) extension (the extension will offer a one-click install if it's missing).

## Configuration

| Setting | Default | Description |
| --- | --- | --- |
| `rsibox.cliPath` | `"rsibox"` | Path to the `rsibox` binary (automatically falls back to `rsi` if `rsibox` is not on `PATH`). |
| `rsibox.refreshIntervalSeconds` | `15` | Auto-refresh interval in seconds while the RSIBox sidebar is visible. |
| `rsibox.defaultWorkspacePath` | `"/root/workspace"` | Default remote folder opened inside Desktop VS Code when connecting to a Box. |

## Command Palette Commands

- `RSIBox: Refresh Boxes`
- `RSIBox: Sign In` / `RSIBox: Sign Out`
- `RSIBox: Switch Project`
- `RSIBox: New Box`
- `RSIBox: Open Box in Desktop VS Code`
- `RSIBox: Open Box in VS Code Web`
- `RSIBox: Stop Box`
- `RSIBox: Install Package Set`
- `RSIBox: Upload File to Box` / `RSIBox: Download File from Box`
- `RSIBox: Show CLI Output`

## Local Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run package
code --install-extension rsibox-vscode-0.1.0.vsix
```
