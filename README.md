# RSIBox for Visual Studio Code

A lightweight, zero-runtime-dependency VS Code extension for managing [RSIBox](https://rsibox.ai) cloud CPU & GPU sandboxes, attaching local `.ipynb` notebooks directly to remote GPU Jupyter kernels, and connecting in Desktop VS Code or `vscode.dev` via Remote Tunnels.

This extension is a thin GUI wrapper over the official `rsibox` CLI (`pip install rsibox`).

## Features

- **Seamless Local `.ipynb` GPU Kernels (`RSIBox GPU Sandboxes`)**: Soft-integrates with Microsoft's official `ms-toolsai.jupyter` `JupyterServerProvider` API (`createJupyterServerCollection`) so your running RSIBox GPU sandboxes appear natively inside VS Code's **Select Kernel** picker:
  - **Zero web redirect & zero GitHub OAuth / Remote Tunnels required**: connects directly to your sandbox's headless `jupyter-server` over its unified HTTPS ingress domain (`https://<tunnel_host>`) using token authentication (`rsibox jupyter [BOX_ID] --json --no-browser`).
  - **Idempotent reuse & caching**: reattaches to an existing running `jupyter-server` and caches resolved connections in memory (automatically invalidated on box stop or refresh).
  - **Create new GPU sandboxes from the Kernel Picker**: choose **Create New RSIBox GPU Sandbox for Jupyter...** directly inside any `.ipynb` notebook to provision and attach a fresh GPU sandbox without leaving your editor.
  - **Active Jupyter & Multi-Region Visibility**: highlights running boxes that already expose port `8888` and displays `[region]` badges across the Control Center, QuickPick, and Kernel Picker (gracefully omitted on older control planes).
- **Activity Bar Control Center**: View all active and past Boxes (with GPU, `[region]`, and `Jupyter :8888` badges), switch projects, and monitor live 1-second TTL countdowns with expiration warnings.
- **Dynamic Box Creation**: Collapsible Create Box panel populated directly from `rsibox project offers --json` (CPU-only + offered GPU models/counts, quick resource presets, lifetime pills, and network mode).
- **One-Click Desktop VS Code, Jupyter & Web Connections**:
  - **Jupyter**: pre-warms `rsibox jupyter <id> --json --no-browser` and opens the native `.ipynb` Notebook Kernel Picker (or guides one-click install of `ms-toolsai.jupyter`).
  - **Desktop VS Code / Web**: runs `rsibox code <id> --no-browser --accept-server-license-terms`, intercepts GitHub device-login prompts with a one-click **Copy Code & Open GitHub** notification, and opens `vscode-remote://tunnel+<name>/root/workspace` (or `vscode.dev`).
- **Box Operations (`···`)**:
  - Attach Jupyter Kernel (`rsibox jupyter`)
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
3. **Recommended for `.ipynb` notebooks**: install Microsoft's [Jupyter](https://marketplace.visualstudio.com/items?itemName=ms-toolsai.jupyter) (`ms-toolsai.jupyter`) extension. This is an optional soft integration — RSIBox activates cleanly without it if you only need Box management or `rsibox code`, and offers a one-click install if you invoke **Attach Jupyter Kernel**.
4. **Optional for Desktop VS Code Remote Tunnels**: install Microsoft's [Remote - Tunnels](https://marketplace.visualstudio.com/items?itemName=ms-vscode.remote-server) extension (one-click install offered if missing).

## Using Local `.ipynb` Notebooks with RSIBox GPUs

1. Open any local `.ipynb` file in VS Code.
2. Click **Select Kernel** → **RSIBox GPU Sandboxes**.
3. Pick a running sandbox (boxes with active `Jupyter :8888` ingress and GPU accelerators appear first, annotated with `[region]` and GPU model) — or pick **Create New RSIBox GPU Sandbox for Jupyter...** to launch a new one on demand.
4. Run cells locally in VS Code while executing on your remote RSIBox GPU over the sandbox's unified virtual ingress domain.

## Configuration

| Setting | Default | Description |
| --- | --- | --- |
| `rsibox.cliPath` | `"rsibox"` | Path to the `rsibox` binary (automatically falls back to `rsi` if `rsibox` is not on `PATH`). |
| `rsibox.refreshIntervalSeconds` | `15` | Auto-refresh interval in seconds while the RSIBox sidebar is visible. |
| `rsibox.defaultWorkspacePath` | `"/root/workspace"` | Default remote folder opened inside Desktop VS Code and used as the Jupyter server workspace. |

## Command Palette Commands

- `RSIBox: Attach Jupyter Kernel`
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
npm run compile
npm test
npm run package
code --install-extension rsibox-vscode-0.2.0.vsix
```
