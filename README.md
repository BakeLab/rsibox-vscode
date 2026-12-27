# RSIBox for Visual Studio Code

A lightweight, zero-runtime-dependency VS Code extension for managing [RSIBox](https://rsibox.ai) cloud CPU & GPU sandboxes, attaching local `.ipynb` notebooks directly to remote GPU Jupyter kernels, and connecting in Desktop VS Code or `vscode.dev` via Remote Tunnels.

Powered directly by the official `@rsibox/sdk` TypeScript SDK — **no separate CLI installation required**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/overview-dark.png">
  <img src="docs/screenshots/overview-light.png" alt="RSIBox Control Center beside a sample notebook" width="1440">
</picture>

*UI preview with sample data. Control Center with GPU, region, Jupyter ingress and lifetime indicators. The surrounding editor and notebook output are illustrative.*

## Features

- **Direct Official `@rsibox/sdk` Integration (Zero CLI Required)**: Talks directly to the RSIBox HTTPS API using the official TypeScript SDK bundled directly into the extension with zero runtime dependencies.
- **Flexible Authentication**:
  - Sign in directly inside VS Code with an **RSIBox API key** stored securely in VS Code `SecretStorage` (`RSIBox: Sign In`).
  - Automatically detects `RSIBOX_API_KEY`, `RSIBOX_PROJECT`, `RSIBOX_API_URL`, and existing browser sessions created by `rsibox login` (`~/.config/rsibox/session-*.json`).
- **Seamless Local `.ipynb` GPU Kernels (`RSIBox GPU Sandboxes`)**: Soft-integrates with Microsoft's official `ms-toolsai.jupyter` `JupyterServerProvider` API (`createJupyterServerCollection`) so your running RSIBox GPU sandboxes appear natively inside VS Code's **Select Kernel** picker:
  - **Zero web redirect & zero GitHub OAuth / Remote Tunnels required**: bootstraps a headless `jupyter-server` secured by a 256-bit random token and forwards it locally over an authenticated, certificate-pinned `@rsibox/sdk` private port connection (no public ingress needed; works with both `gateway` and `none` networking).
  - **Idempotent reuse & caching**: reattaches to an existing running `jupyter-server` without disturbing active kernels or GPU memory, and caches resolved connections in memory (automatically invalidated on box stop, project switch, sign-out, or refresh).
  - **Create new GPU sandboxes from the Kernel Picker**: choose **Create New RSIBox GPU Sandbox for Jupyter...** directly inside any `.ipynb` notebook to provision and attach a fresh GPU sandbox without leaving your editor.
  - **Active Jupyter & Multi-Region Visibility**: highlights running boxes that already expose port `8888` and displays `[region]` badges across the Control Center, QuickPick, and Kernel Picker.
- **Activity Bar Control Center**: View all active and past Boxes (with GPU, `[region]`, and `Jupyter :8888` badges), switch projects, and monitor live 1-second TTL countdowns with expiration warnings.
- **Dynamic Box Creation**: Collapsible Create Box panel populated directly from the RSIBox Project Offers API (CPU-only + offered GPU models/counts, quick resource presets, lifetime pills, and network mode).
- **One-Click Desktop VS Code, Jupyter & Web Connections**:
  - **Jupyter**: starts or attaches to the sandbox's headless `jupyter-server` and opens the native `.ipynb` Notebook Kernel Picker (or guides one-click install of `ms-toolsai.jupyter`).
  - **Desktop VS Code / Web**: bootstraps VS Code Remote Tunnels inside the Box over the SDK exec API, intercepts GitHub device-login prompts with a one-click **Copy Code & Open GitHub** notification, and opens `vscode-remote://tunnel+<name>/root/workspace` (or `vscode.dev`).
- **Box Operations (`···`)**:
  - Attach Jupyter Kernel
  - Run Shell Commands with live streaming output
  - Install Package Sets (`accelerator` / `docker`) with live streaming output
  - Direct-First File Upload & Download with end-to-end SHA-256 verification and atomic writes
  - View Lifecycle Events
  - Inspect Raw API JSON
  - Stop Box with confirmation
- **Live Status Bar**: Shows active Box count and soonest-expiring countdown in the bottom status bar, turning warning/error color when < 15m / < 5m remain.

## Prerequisites

**VS Code 1.92 or newer** is required. Its extension host includes Node.js 20, as required by the bundled RSIBox SDK. No separate Node.js installation is needed.

1. **Authenticate with RSIBox** using any of:
   - Click **Sign in with API Key** in the RSIBox sidebar (or run `RSIBox: Sign In` from the Command Palette) — stored securely in VS Code `SecretStorage`.
   - Set `RSIBOX_API_KEY` in your environment.
   - Use an existing `rsibox login` browser session in `~/.config/rsibox`.
2. **Recommended for `.ipynb` notebooks**: install Microsoft's [Jupyter](https://marketplace.visualstudio.com/items?itemName=ms-toolsai.jupyter) (`ms-toolsai.jupyter`) extension. This is an optional soft integration — RSIBox activates cleanly without it if you only need Box management or Remote Tunnels, and offers a one-click install if you invoke **Attach Jupyter Kernel**.
3. **Optional for Desktop VS Code Remote Tunnels**: install Microsoft's [Remote - Tunnels](https://marketplace.visualstudio.com/items?itemName=ms-vscode.remote-server) extension (one-click install offered if missing).

## Using Local `.ipynb` Notebooks with RSIBox GPUs

1. Open any local `.ipynb` file in VS Code.
2. Click **Select Kernel** → **RSIBox GPU Sandboxes**.
3. Pick a running sandbox (boxes with active `Jupyter :8888` ingress and GPU accelerators appear first, annotated with `[region]` and GPU model) — or pick **Create New RSIBox GPU Sandbox for Jupyter...** to launch a new one on demand.
4. Run cells locally in VS Code while executing on your remote RSIBox GPU over the sandbox's unified virtual ingress domain.

## Configuration

| Setting | Default | Description |
| --- | --- | --- |
| `rsibox.apiUrl` | `""` | Optional RSIBox API origin override (defaults to `RSIBOX_API_URL` or `https://rsibox.ai`). |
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
- `RSIBox: Show Output`

## Local Development

```bash
git clone --recurse-submodules https://github.com/BakeLab/rsibox-vscode.git
cd rsibox-vscode
npm install
npm run compile
npm test
npm run package
code --install-extension rsibox-vscode-0.2.0.vsix
```
