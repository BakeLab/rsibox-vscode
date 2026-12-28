# RSIBox for Visual Studio Code

Official VS Code extension for managing [RSIBox](https://rsibox.ai) cloud CPU and GPU sandboxes, running local `.ipynb` notebooks on remote GPU kernels, and opening sandboxes in Desktop VS Code or `vscode.dev` via Remote Tunnels.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/overview-dark.png">
  <img src="docs/screenshots/overview-light.png" alt="RSIBox Control Center beside a sample notebook" width="1440">
</picture>

*UI preview with sample data. Control Center with GPU, region, and lifetime indicators. The surrounding editor and notebook output are illustrative.*

## Features

- **Flexible Authentication**:
  - Sign in directly inside VS Code with an **RSIBox API key** stored securely in VS Code `SecretStorage` (`RSIBox: Sign In`).
  - Automatically detects `RSIBOX_API_KEY`, `RSIBOX_PROJECT`, `RSIBOX_API_URL`, and existing browser sessions created by `rsibox login`.
- **Local `.ipynb` GPU Kernels (`RSIBox GPU Sandboxes`)**: Integrates with Microsoft's `ms-toolsai.jupyter` extension so your running RSIBox GPU sandboxes appear directly inside VS Code's **Select Kernel** picker:
  - **No public endpoints or GitHub OAuth required**: connects with authenticated, end-to-end encrypted sessions that work with both `gateway` and `none` sandbox networking.
  - **Preserves active sessions**: reattaches cleanly across reconnects without clearing running kernels or GPU memory.
  - **Create new GPU sandboxes from the Kernel Picker**: choose **Create New RSIBox GPU Sandbox for Jupyter...** directly inside any `.ipynb` notebook to launch and attach a fresh GPU sandbox without leaving your editor.
  - **Multi-Region Visibility**: displays `[region]` and GPU badges across the Control Center, QuickPick, and Kernel Picker.
- **Activity Bar Control Center**: View all active and past Boxes (with GPU and `[region]` badges), switch projects, and monitor live 1-second TTL countdowns with expiration warnings.
- **Dynamic Box Creation**: Collapsible Create Box panel populated from live project offers (CPU-only and offered GPU models/counts, resource presets, lifetimes, and network mode).
- **One-Click Desktop VS Code, Jupyter & Web Connections**:
  - **Jupyter**: connects to the sandbox's notebook kernel and opens the native `.ipynb` Notebook Kernel Picker (or guides one-click install of `ms-toolsai.jupyter`).
  - **Desktop VS Code / Web**: opens your sandbox workspace in Desktop VS Code or `vscode.dev` through Remote Tunnels, with one-click device-login prompts when authorization is needed.
- **Box Operations (`···`)**:
  - Attach Jupyter Kernel
  - Run Shell Commands with live streaming output
  - Install Package Sets (`gpu` / `docker`) with live streaming output
  - File Upload & Download with end-to-end SHA-256 verification
  - View Lifecycle Events
  - Inspect Raw API JSON
  - Stop Box with confirmation
- **Live Status Bar**: Shows active Box count and soonest-expiring countdown in the bottom status bar, turning warning/error color when < 15m / < 5m remain.

## Prerequisites

**VS Code 1.92 or newer** is required.

1. **Authenticate with RSIBox** using any of:
   - Click **Sign in with API Key** in the RSIBox sidebar (or run `RSIBox: Sign In` from the Command Palette) — stored securely in VS Code `SecretStorage`.
   - Set `RSIBOX_API_KEY` in your environment.
   - Use an existing `rsibox login` browser session.
2. **Recommended for `.ipynb` notebooks**: install Microsoft's [Jupyter](https://marketplace.visualstudio.com/items?itemName=ms-toolsai.jupyter) (`ms-toolsai.jupyter`) extension. RSIBox activates cleanly without it if you only need Box management or Remote Tunnels, and offers a one-click install if you invoke **Attach Jupyter Kernel**.
3. **Optional for Desktop VS Code Remote Tunnels**: install Microsoft's [Remote - Tunnels](https://marketplace.visualstudio.com/items?itemName=ms-vscode.remote-server) extension (one-click install offered if missing).

## Using Local `.ipynb` Notebooks with RSIBox GPUs

1. Open any local `.ipynb` file in VS Code.
2. Click **Select Kernel** → **RSIBox GPU Sandboxes**.
3. Pick a running sandbox (boxes with GPU accelerators appear first, annotated with `[region]` and GPU model) — or pick **Create New RSIBox GPU Sandbox for Jupyter...** to launch a new one on demand.
4. Run cells locally in VS Code while executing on your remote RSIBox GPU over an authenticated, end-to-end encrypted connection.

## Configuration

| Setting | Default | Description |
| --- | --- | --- |
| `rsibox.apiUrl` | `""` | Optional RSIBox API origin override (defaults to `RSIBOX_API_URL` or `https://rsibox.ai`). |
| `rsibox.refreshIntervalSeconds` | `15` | Auto-refresh interval in seconds while the RSIBox sidebar is visible. |
| `rsibox.defaultWorkspacePath` | `"/root/workspace"` | Default remote folder opened inside Desktop VS Code / VS Code Web, used as the default upload directory, and used as the Jupyter server workspace. |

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
- `RSIBox: Show Output`

## Local Development

Requires Node.js 20+ and Go 1.26+ (to build the bundled native connection helper from `third_party/rsibox_sdk`).

```bash
git clone --recurse-submodules https://github.com/BakeLab/rsibox-vscode.git
cd rsibox-vscode
npm install
npm run compile
npm test
npm run package
# Or package for a specific VS Code target platform:
npm run package:target -- darwin-arm64
code --install-extension rsibox-vscode-*.vsix
```
