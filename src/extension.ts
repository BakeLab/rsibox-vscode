import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  RsiboxControlCenterProvider,
  type ControlCenterState,
  type WebviewToExtensionMessage,
} from './controlCenterView';
import { JUPYTER_EXTENSION_ID, RsiboxJupyterServerProvider } from './jupyterServerProvider';
import {
  accountLabelFromMe,
  buildRemoteTunnelUriString,
  formatAccelerator,
  formatDurationMs,
  isActiveBoxState,
  isBoxCodeCompatible,
  type CreateBoxInput,
  type DeviceAuthPrompt,
  type PackageSetName,
  type RsiboxBox,
} from './parsers';
import { RsiboxClientError, RsiboxSdkClient } from './sdkClient';
import { RsiboxStatusBar } from './statusBar';

const SECRET_API_KEY = 'rsibox.apiKey';
const STATE_ACTIVE_PROJECT = 'rsibox.activeProject';
const RSIBOX_PORTAL_URL = 'https://rsibox.ai';

type MoreAction = 'jupyter' | 'exec' | 'pkg' | 'upload' | 'download' | 'events' | 'json' | 'copy' | 'stop';

const REMOTE_TUNNELS_EXTENSION_IDS = [
  'ms-vscode.remote-server',
  'ms-vscode-remote.remote-tunnels',
];

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('RSIBox');
  const log = (line: string) => output.appendLine(line);

  const getConfig = () => vscode.workspace.getConfiguration('rsibox');
  const client = new RsiboxSdkClient({
    getApiUrl: () => getConfig().get<string>('apiUrl', ''),
    getApiKey: async () => context.secrets.get(SECRET_API_KEY),
    getProject: () => context.globalState.get<string>(STATE_ACTIVE_PROJECT),
    setProject: async (slug) => {
      await context.globalState.update(STATE_ACTIVE_PROJECT, slug);
    },
    log,
  });

  const statusBar = new RsiboxStatusBar();
  const jupyterProvider = new RsiboxJupyterServerProvider({
    client,
    vscode,
    log,
    getOffers: () => state.offers,
    getDefaultWorkspace: () => getConfig().get<string>('defaultWorkspacePath', '/root/workspace'),
    onBoxesChanged: () => void refreshAll({ silent: true }),
  });

  let state: ControlCenterState = {
    status: 'loading',
    currentProject: context.globalState.get<string>(STATE_ACTIVE_PROJECT) ?? '',
    projects: [],
    offers: null,
    boxes: [],
    refreshing: false,
    creating: false,
    createProgress: '',
    connectingBoxId: null,
    lastUpdatedMs: null,
  };

  let pollTimer: NodeJS.Timeout | undefined;
  // Bumped whenever credentials, API origin, or project change. A refresh that started
  // under an older generation must not publish its (stale) results.
  let sessionGeneration = 0;
  let refreshInFlight: { generation: number; promise: Promise<void> } | null = null;

  const updateState = (patch: Partial<ControlCenterState>) => {
    state = { ...state, ...patch };
    provider.setState(state);
    statusBar.update({
      authenticated: state.status === 'ready',
      project: state.currentProject,
      boxes: state.boxes,
    });
  };

  const stopPolling = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  };

  const startPollingIfNeeded = () => {
    stopPolling();
    if (!provider.isVisible || state.status !== 'ready') {
      return;
    }
    const intervalSec = Math.max(
      5,
      Math.min(300, getConfig().get<number>('refreshIntervalSeconds', 15)),
    );
    pollTimer = setInterval(() => {
      if (provider.isVisible && state.status === 'ready' && !state.refreshing) {
        void refreshAll({ silent: true });
      }
    }, intervalSec * 1000);
  };

  const refreshAll = (options?: { silent?: boolean }): Promise<void> => {
    if (refreshInFlight) {
      if (refreshInFlight.generation === sessionGeneration) {
        return refreshInFlight.promise;
      }
      // The in-flight refresh was started with stale credentials/project; its results
      // will be discarded, so queue a fresh refresh behind it instead of joining it.
      return refreshInFlight.promise.then(() => refreshAll(options));
    }
    const generation = sessionGeneration;
    const isStale = () => generation !== sessionGeneration;
    const run = async () => {
      if (state.status !== 'ready') {
        client.resetClient();
      }
      updateState({ refreshing: true, ...(options?.silent ? {} : { errorMessage: undefined }) });
      try {
        const [projects, boxes] = await Promise.all([
          client.listProjects(),
          client.listBoxes(),
        ]);
        if (isStale()) {
          updateState({ refreshing: false });
          return;
        }
        let currentProject =
          context.globalState.get<string>(STATE_ACTIVE_PROJECT) ?? state.currentProject;
        if (currentProject && projects.length > 0 && !projects.some((p) => p.slug === currentProject)) {
          currentProject = '';
          await context.globalState.update(STATE_ACTIVE_PROJECT, undefined);
          client.resetClient();
        }
        if (!currentProject) {
          currentProject = (projects.find((p) => p.slug === 'default') ?? projects[0])?.slug ?? '';
        }

        let offers = state.offers;
        try {
          offers = await client.getProjectOffers(currentProject || undefined);
          if (offers.project) {
            currentProject = offers.project;
          }
        } catch (offersErr) {
          log(
            `[warn] could not fetch project offers: ${offersErr instanceof Error ? offersErr.message : String(offersErr)}`,
          );
        }

        let accountLabel = state.accountLabel;
        if (!accountLabel || !options?.silent) {
          try {
            const me = await client.getMe();
            accountLabel = accountLabelFromMe(me);
          } catch {
            // Non-fatal; keep existing label if /v1/me is temporarily unavailable
          }
        }

        if (isStale()) {
          updateState({ refreshing: false });
          return;
        }
        updateState({
          status: 'ready',
          errorMessage: undefined,
          accountLabel,
          projects,
          currentProject,
          offers,
          boxes,
          refreshing: false,
          lastUpdatedMs: Date.now(),
        });
        if (options?.silent) {
          jupyterProvider.notifyServersChanged();
        } else {
          jupyterProvider.invalidateAll();
        }
        startPollingIfNeeded();
      } catch (err) {
        if (isStale()) {
          // Failure of a request made with superseded credentials/project; the queued
          // refresh for the current session will report its own outcome.
          updateState({ refreshing: false });
          return;
        }
        if (err instanceof RsiboxClientError) {
          if (err.kind === 'NOT_AUTHENTICATED') {
            stopPolling();
            updateState({
              status: 'not_authenticated',
              errorMessage: err.message,
              accountLabel: undefined,
              boxes: [],
              projects: [],
              offers: null,
              refreshing: false,
            });
            return;
          }
          log(`[error] ${err.message}`);
          updateState({
            status: 'error',
            errorMessage: err.message,
            refreshing: false,
          });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        log(`[error] ${message}`);
        updateState({
          status: 'error',
          errorMessage: message,
          refreshing: false,
        });
      }
    };

    const promise = run().finally(() => {
      if (refreshInFlight?.promise === promise) {
        refreshInFlight = null;
      }
    });
    refreshInFlight = { generation, promise };
    return promise;
  };

  /**
   * Drops everything tied to the current credentials/API origin/project: the cached SDK
   * client, cached Jupyter connections (which embed server tokens), the account label,
   * and — via the generation bump — the results of any refresh still in flight.
   */
  const invalidateSession = (clear?: Partial<ControlCenterState>) => {
    sessionGeneration += 1;
    client.resetClient();
    jupyterProvider.invalidateAll();
    updateState({ status: 'loading', accountLabel: undefined, projects: [], boxes: [], offers: null, ...clear });
  };

  const pickBox = async (prompt: string, onlyActive = false): Promise<RsiboxBox | undefined> => {
    if (state.status !== 'ready') {
      await refreshAll();
    }
    const candidates = onlyActive
      ? state.boxes.filter((b) => isActiveBoxState(b.state))
      : state.boxes;

    if (candidates.length === 0) {
      void vscode.window.showInformationMessage(
        onlyActive ? 'No active RSIBox sandboxes found.' : 'No RSIBox sandboxes found.',
      );
      return undefined;
    }

    const picked = await vscode.window.showQuickPick(
      candidates.map((box) => {
        const gpu = formatAccelerator(box.accelerator);
        const region = box.region ? `[${box.region}]` : null;
        return {
          label: box.name || box.id.slice(0, 12),
          description: [box.state, region, gpu].filter(Boolean).join(' · '),
          detail: box.id,
          box,
        };
      }),
      { placeHolder: prompt },
    );
    return picked?.box;
  };

  const resolveBoxById = async (
    boxId?: string,
    prompt = 'Select a Box',
    onlyActive = false,
  ): Promise<RsiboxBox | undefined> => {
    if (boxId) {
      const found = state.boxes.find((b) => b.id === boxId);
      if (found) {
        return found;
      }
    }
    return pickBox(prompt, onlyActive);
  };

  const handleLogin = async (): Promise<void> => {
    const rawKey = await vscode.window.showInputBox({
      title: 'Sign in to RSIBox',
      prompt: 'Enter your RSIBox API key (stored securely in VS Code SecretStorage).',
      placeHolder: 'rsibox_...',
      password: true,
      ignoreFocusOut: true,
      validateInput: (val) => (val.trim() ? null : 'API key is required'),
    });
    if (!rawKey) {
      return;
    }
    const apiKey = rawKey.trim();
    try {
      const me = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Verifying RSIBox API key…',
        },
        () => client.verifyApiKey(apiKey),
      );
      await context.secrets.store(SECRET_API_KEY, apiKey);
      invalidateSession();
      await refreshAll();
      const who = accountLabelFromMe(me) ?? 'RSIBox';
      void vscode.window.showInformationMessage(`Signed in to RSIBox as ${who}.`);
    } catch (err) {
      const choice = await vscode.window.showErrorMessage(
        `RSIBox sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
        'Try Again',
      );
      if (choice === 'Try Again') {
        void handleLogin();
      }
    }
  };

  const handleLogout = async (): Promise<void> => {
    const confirm = await vscode.window.showWarningMessage(
      'Sign out of RSIBox? This clears your saved API key and project selection in VS Code.',
      { modal: true },
      'Sign Out',
    );
    if (confirm !== 'Sign Out') {
      return;
    }
    const hadStoredKey = Boolean(await context.secrets.get(SECRET_API_KEY));
    await context.secrets.delete(SECRET_API_KEY);
    await context.globalState.update(STATE_ACTIVE_PROJECT, undefined);
    // Clear the previous account's boxes immediately so nothing can act on them while
    // the post-sign-out refresh is running.
    invalidateSession({ status: 'loading', currentProject: '', projects: [], boxes: [], offers: null });
    await refreshAll();

    const latestStatus: ControlCenterState['status'] = state.status;
    if (latestStatus === 'ready') {
      if (process.env.RSIBOX_API_KEY) {
        void vscode.window.showInformationMessage(
          'Cleared saved VS Code API key. RSIBOX_API_KEY is still set in your environment.',
        );
      } else {
        void vscode.window.showInformationMessage(
          hadStoredKey
            ? 'Cleared saved VS Code API key. A saved CLI session (~/.config/rsibox) is still active.'
            : 'Using a saved CLI session (~/.config/rsibox). Run "rsibox logout" in a terminal to revoke it.',
        );
      }
    } else {
      void vscode.window.showInformationMessage('Signed out of RSIBox.');
    }
  };

  const handleSwitchProject = async (): Promise<void> => {
    if (state.status !== 'ready') {
      await refreshAll();
    }
    const latestStatus: ControlCenterState['status'] = state.status;
    if (latestStatus !== 'ready') {
      return;
    }
    if (state.projects.length === 0) {
      void vscode.window.showInformationMessage('No projects available for this account.');
      return;
    }
    const picked = await vscode.window.showQuickPick(
      state.projects.map((p) => ({
        label: p.slug === state.currentProject ? `$(check) ${p.slug}` : p.slug,
        description: p.name !== p.slug ? p.name : undefined,
        slug: p.slug,
      })),
      { placeHolder: 'Select active RSIBox project' },
    );
    if (!picked || picked.slug === state.currentProject) {
      return;
    }
    try {
      await client.useProject(picked.slug);
      // Boxes/offers belong to the previous project; drop them until the refresh lands.
      invalidateSession({ status: 'loading', currentProject: picked.slug, boxes: [], offers: null });
      await refreshAll();
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Failed to switch project: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const handleCreateBox = async (input: CreateBoxInput): Promise<void> => {
    if (state.creating) {
      return;
    }
    updateState({ creating: true, createProgress: 'Submitting create request…' });
    provider.closeCreatePanel();
    const ac = new AbortController();

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Creating RSIBox${input.name ? ` "${input.name}"` : ''}`,
          cancellable: true,
        },
        async (progress, token) => {
          token.onCancellationRequested(() => ac.abort());
          await client.createBox(
            input,
            (line) => {
              progress.report({ message: line });
              updateState({ createProgress: line });
            },
            ac.signal,
          );
        },
      );
      void vscode.window.showInformationMessage('RSIBox created and ready.');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!ac.signal.aborted) {
        const act = await vscode.window.showErrorMessage(
          `Create Box failed: ${message}`,
          'View Output',
        );
        if (act === 'View Output') {
          output.show(true);
        }
      }
    } finally {
      updateState({ creating: false, createProgress: '' });
      await refreshAll();
    }
  };

  const notifyDeviceAuth = (prompt: DeviceAuthPrompt): void => {
    void vscode.window
      .showInformationMessage(
        `GitHub authorization required for VS Code tunnel. Code: ${prompt.userCode}`,
        'Copy Code & Open GitHub',
        'Copy Code',
      )
      .then(async (choice) => {
        if (choice === 'Copy Code & Open GitHub') {
          await vscode.env.clipboard.writeText(prompt.userCode);
          await vscode.env.openExternal(vscode.Uri.parse(prompt.verificationUri));
        } else if (choice === 'Copy Code') {
          await vscode.env.clipboard.writeText(prompt.userCode);
        }
      });
  };

  const connectBox = async (boxId: string | undefined, mode: 'desktop' | 'web'): Promise<void> => {
    const box = await resolveBoxById(
      boxId,
      mode === 'desktop'
        ? 'Select a Box to open in Desktop VS Code'
        : 'Select a Box to open in VS Code Web',
      true,
    );
    if (!box) {
      return;
    }
    const compat = isBoxCodeCompatible(box);
    if (!compat.ok) {
      void vscode.window.showWarningMessage(
        compat.reason ?? 'This Box cannot be opened with VS Code.',
      );
      return;
    }

    const ac = new AbortController();
    updateState({ connectingBoxId: box.id });
    const displayName = box.name || box.id.slice(0, 12);

    try {
      const link = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Connecting to ${displayName}…`,
          cancellable: true,
        },
        async (progress, token) => {
          token.onCancellationRequested(() => ac.abort());
          return client.openCodeTunnel(box.id, {
            signal: ac.signal,
            onLine: (line) => progress.report({ message: line }),
            onDeviceAuth: notifyDeviceAuth,
          });
        },
      );

      if (mode === 'web') {
        await vscode.env.openExternal(vscode.Uri.parse(link.url));
        return;
      }

      const hasRemoteTunnels = REMOTE_TUNNELS_EXTENSION_IDS.some(
        (extId) => vscode.extensions.getExtension(extId) !== undefined,
      );

      if (!hasRemoteTunnels) {
        const choice = await vscode.window.showWarningMessage(
          `Tunnel "${link.tunnelName}" is ready, but the Remote - Tunnels extension is not installed.`,
          'Install Remote - Tunnels',
          'Open in Web (vscode.dev)',
          'Copy URL',
        );
        if (choice === 'Install Remote - Tunnels') {
          await vscode.commands.executeCommand(
            'workbench.extensions.installExtension',
            'ms-vscode.remote-server',
          );
          void vscode.window.showInformationMessage(
            'Remote - Tunnels installed. Click "Desktop VS Code" again to connect.',
          );
        } else if (choice === 'Open in Web (vscode.dev)') {
          await vscode.env.openExternal(vscode.Uri.parse(link.url));
        } else if (choice === 'Copy URL') {
          await vscode.env.clipboard.writeText(link.url);
        }
        return;
      }

      const workspacePath =
        getConfig().get<string>('defaultWorkspacePath', '/root/workspace').trim() ||
        '/root/workspace';
      const remoteUri = vscode.Uri.parse(buildRemoteTunnelUriString(link.tunnelName, workspacePath));
      await vscode.commands.executeCommand('vscode.openFolder', remoteUri, {
        forceNewWindow: true,
      });
    } catch (err) {
      if (!ac.signal.aborted) {
        const message = err instanceof Error ? err.message : String(err);
        const choice = await vscode.window.showErrorMessage(
          `VS Code connection failed: ${message}`,
          'View Output',
        );
        if (choice === 'View Output') {
          output.show(true);
        }
      }
    } finally {
      updateState({ connectingBoxId: null });
    }
  };

  const handleExecCommand = async (box: RsiboxBox): Promise<void> => {
    const command = await vscode.window.showInputBox({
      title: `Run Command in ${box.name || box.id.slice(0, 12)}`,
      prompt: 'Enter shell command to execute inside the Box',
      placeHolder: 'nvidia-smi',
    });
    if (!command || !command.trim()) {
      return;
    }
    output.show(true);
    const ac = new AbortController();
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Running command in ${box.name || box.id.slice(0, 12)}`,
          cancellable: true,
        },
        async (_progress, token) => {
          token.onCancellationRequested(() => ac.abort());
          await client.execCommand(box.id, command.trim(), undefined, ac.signal);
        },
      );
    } catch (err) {
      if (!ac.signal.aborted) {
        void vscode.window.showErrorMessage(
          `Command failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  };

  const handleInstallPackageSet = async (boxId?: string): Promise<void> => {
    const box = await resolveBoxById(boxId, 'Select a Box to install a package set', true);
    if (!box) {
      return;
    }
    const packageSets: Array<vscode.QuickPickItem & { value: PackageSetName }> = [
      {
        label: 'accelerator',
        description: 'GPU drivers, CUDA/ROCm toolkit & ML runtime dependencies',
        value: 'accelerator',
      },
      {
        label: 'docker',
        description: 'Docker Engine & container runtime',
        value: 'docker',
      },
    ];
    const picked = await vscode.window.showQuickPick(
      packageSets,
      { placeHolder: `Install package set in ${box.name || box.id.slice(0, 12)}` },
    );
    if (!picked) {
      return;
    }
    output.show(true);
    const ac = new AbortController();
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Installing "${picked.value}" in ${box.name || box.id.slice(0, 12)}…`,
          cancellable: true,
        },
        async (_progress, token) => {
          token.onCancellationRequested(() => ac.abort());
          await client.installPackageSet(box.id, picked.value, undefined, ac.signal);
        },
      );
      void vscode.window.showInformationMessage(`Installed "${picked.value}" package set.`);
    } catch (err) {
      if (!ac.signal.aborted) {
        void vscode.window.showErrorMessage(
          `Package-set install failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  };

  const handleUploadFile = async (boxId?: string): Promise<void> => {
    const box = await resolveBoxById(boxId, 'Select a Box to upload a file to', true);
    if (!box) {
      return;
    }
    const pickedFiles = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      openLabel: 'Upload to Box',
    });
    const picked = pickedFiles?.[0];
    if (!picked) {
      return;
    }
    const localPath = picked.fsPath;
    const defaultRemote = `/root/workspace/${path.basename(localPath)}`;
    const remotePath = await vscode.window.showInputBox({
      title: 'Destination Path in Box',
      prompt: 'Enter Unix file path inside the Box',
      value: defaultRemote,
    });
    if (!remotePath || !remotePath.trim()) {
      return;
    }
    const ac = new AbortController();
    try {
      const res = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Uploading ${path.basename(localPath)}…`,
          cancellable: true,
        },
        (_progress, token) => {
          token.onCancellationRequested(() => ac.abort());
          return client.uploadFile(box.id, localPath, remotePath.trim(), undefined, ac.signal);
        },
      );
      void vscode.window.showInformationMessage(res || `Uploaded to ${remotePath.trim()}`);
    } catch (err) {
      if (!ac.signal.aborted) {
        void vscode.window.showErrorMessage(
          `Upload failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  };

  const handleDownloadFile = async (boxId?: string): Promise<void> => {
    const box = await resolveBoxById(boxId, 'Select a Box to download a file from', true);
    if (!box) {
      return;
    }
    const remotePath = await vscode.window.showInputBox({
      title: 'Remote File Path in Box',
      prompt: 'Enter Unix file path inside the Box to download',
      placeHolder: '/root/workspace/output.log',
    });
    if (!remotePath || !remotePath.trim()) {
      return;
    }
    const defaultFileName = path.posix.basename(remotePath.trim()) || 'download';
    const saveUri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(
        path.join(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '', defaultFileName),
      ),
      saveLabel: 'Download Here',
    });
    if (!saveUri) {
      return;
    }
    const ac = new AbortController();
    try {
      const res = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Downloading ${defaultFileName}…`,
          cancellable: true,
        },
        (_progress, token) => {
          token.onCancellationRequested(() => ac.abort());
          return client.downloadFile(box.id, remotePath.trim(), saveUri.fsPath, undefined, ac.signal);
        },
      );
      void vscode.window.showInformationMessage(res || `Downloaded to ${saveUri.fsPath}`);
    } catch (err) {
      if (!ac.signal.aborted) {
        void vscode.window.showErrorMessage(
          `Download failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  };

  const handleViewEvents = async (box: RsiboxBox): Promise<void> => {
    try {
      const history = await client.getBoxEvents(box.id);
      const now = Date.now();
      const lines = [
        `Lifecycle events for ${box.name || box.id} (${box.id})`,
        history.truncated ? 'Note: earlier history is unavailable.' : '',
        '',
        'TIME                       STATE          DURATION    REASON',
        '----------------------------------------------------------------------',
        ...history.items.map((ev, idx) => {
          const ts = new Date(ev.tsMs).toISOString();
          const next = history.items[idx + 1];
          const nextTs = next
            ? next.tsMs
            : ev.state !== 'terminated' && ev.state !== 'failed'
                ? now
                : ev.tsMs;
          const dur = nextTs > ev.tsMs ? formatDurationMs(nextTs - ev.tsMs) : '-';
          const reason = ev.reason || ev.reasonCode || '-';
          return `${ts.padEnd(26)} ${ev.state.padEnd(14)} ${dur.padEnd(11)} ${reason}`;
        }),
      ].filter((line, idx) => idx !== 1 || line !== '');

      const doc = await vscode.workspace.openTextDocument({
        content: lines.join('\n') + '\n',
        language: 'plaintext',
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Could not load events: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const handleInspectJson = async (box: RsiboxBox): Promise<void> => {
    try {
      const raw = await client.getBoxRaw(box.id);
      const doc = await vscode.workspace.openTextDocument({
        content: raw,
        language: 'json',
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Could not fetch Box JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const handleStopBox = async (boxId?: string): Promise<void> => {
    const box = await resolveBoxById(boxId, 'Select a Box to stop', true);
    if (!box) {
      return;
    }
    const label = box.name ? `"${box.name}" (${box.id})` : box.id;
    const confirm = await vscode.window.showWarningMessage(
      `Stop RSIBox ${label}? This terminates the Box and releases its compute resources.`,
      { modal: true },
      'Stop Box',
    );
    if (confirm !== 'Stop Box') {
      return;
    }
    try {
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Stopping ${box.name || box.id.slice(0, 12)}…`,
        },
        () => client.stopBox(box.id),
      );
      jupyterProvider.invalidateBox(box.id);
      void vscode.window.showInformationMessage(result || `Stopped ${box.id}`);
      await refreshAll();
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Stop failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const handleConnectJupyter = async (boxId?: string): Promise<void> => {
    let box = boxId ? state.boxes.find((b) => b.id === boxId) : undefined;
    if (boxId && !box) {
      await refreshAll({ silent: true });
      box = state.boxes.find((b) => b.id === boxId);
    }
    await jupyterProvider.connectJupyter(box);
  };

  const handleMoreActions = async (boxId: string): Promise<void> => {
    const box = state.boxes.find((b) => b.id === boxId);
    if (!box) {
      return;
    }
    const active = isActiveBoxState(box.state);
    const items: Array<vscode.QuickPickItem & { action: MoreAction }> = [];

    if (box.state === 'running') {
      items.push({
        label: '$(notebook) Attach Jupyter Kernel',
        description: 'Connect local .ipynb over RSIBox Jupyter ingress',
        action: 'jupyter',
      });
    }
    if (active) {
      items.push(
        {
          label: '$(terminal) Run Command',
          description: 'Stream output to RSIBox output channel',
          action: 'exec',
        },
        {
          label: '$(package) Install Package Set',
          description: 'accelerator or docker',
          action: 'pkg',
        },
        {
          label: '$(cloud-upload) Upload File',
          description: 'Upload a local file into the Box (Direct-First)',
          action: 'upload',
        },
        {
          label: '$(cloud-download) Download File',
          description: 'Download a file from the Box (Direct-First)',
          action: 'download',
        },
      );
    }
    items.push(
      {
        label: '$(history) View Lifecycle Events',
        description: 'Inspect sandbox state transitions',
        action: 'events',
      },
      {
        label: '$(json) Inspect JSON',
        description: 'View full sandbox API record',
        action: 'json',
      },
      { label: '$(copy) Copy Box ID', description: box.id, action: 'copy' },
    );
    if (active) {
      items.push({
        label: '$(debug-stop) Stop Box',
        description: 'Terminate this Box',
        action: 'stop',
      });
    }

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: `Actions for ${box.name || box.id}`,
    });
    if (!picked) {
      return;
    }

    switch (picked.action) {
      case 'jupyter':
        await handleConnectJupyter(box.id);
        break;
      case 'exec':
        await handleExecCommand(box);
        break;
      case 'pkg':
        await handleInstallPackageSet(box.id);
        break;
      case 'upload':
        await handleUploadFile(box.id);
        break;
      case 'download':
        await handleDownloadFile(box.id);
        break;
      case 'events':
        await handleViewEvents(box);
        break;
      case 'json':
        await handleInspectJson(box);
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(box.id);
        void vscode.window.showInformationMessage(`Copied Box ID: ${box.id}`);
        break;
      case 'stop':
        await handleStopBox(box.id);
        break;
    }
  };

  const handleWebviewMessage = (msg: WebviewToExtensionMessage): void => {
    switch (msg.type) {
      case 'ready':
        void refreshAll();
        break;
      case 'refresh':
        void refreshAll();
        break;
      case 'login':
        void handleLogin();
        break;
      case 'openPortal':
        void vscode.env.openExternal(vscode.Uri.parse(RSIBOX_PORTAL_URL));
        break;
      case 'switchProject':
        void handleSwitchProject();
        break;
      case 'copyText':
        void vscode.env.clipboard.writeText(msg.text).then(() => {
          if (msg.label) {
            void vscode.window.showInformationMessage(`Copied ${msg.label} to clipboard.`);
          }
        });
        break;
      case 'openSettings':
        void vscode.commands.executeCommand('workbench.action.openSettings', 'rsibox');
        break;
      case 'showOutput':
        output.show(true);
        break;
      case 'createBox':
        void handleCreateBox(msg.payload);
        break;
      case 'openDesktop':
        void connectBox(msg.boxId, 'desktop');
        break;
      case 'openWeb':
        void connectBox(msg.boxId, 'web');
        break;
      case 'connectJupyter':
        void handleConnectJupyter(msg.boxId);
        break;
      case 'moreActions':
        void handleMoreActions(msg.boxId);
        break;
    }
  };

  const provider = new RsiboxControlCenterProvider(state, {
    onMessage: handleWebviewMessage,
    log,
    onVisibilityChanged: (visible) => {
      if (visible) {
        void refreshAll({ silent: true });
        startPollingIfNeeded();
      } else {
        stopPolling();
      }
    },
  });

  const maybeRegisterJupyter = () => {
    if (
      !jupyterProvider.isRegistered &&
      (vscode.workspace.notebookDocuments.length > 0 ||
        vscode.extensions.getExtension(JUPYTER_EXTENSION_ID)?.isActive)
    ) {
      void jupyterProvider.registerIfAvailable();
    }
  };

  context.subscriptions.push(
    output,
    statusBar,
    jupyterProvider,
    vscode.window.registerWebviewViewProvider(RsiboxControlCenterProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.onDidOpenNotebookDocument(() => {
      void jupyterProvider.registerIfAvailable();
    }),
    vscode.extensions.onDidChange(() => {
      maybeRegisterJupyter();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('rsibox.apiUrl')) {
        invalidateSession();
        void refreshAll();
      } else if (e.affectsConfiguration('rsibox.refreshIntervalSeconds')) {
        startPollingIfNeeded();
      }
    }),
    context.secrets.onDidChange((e) => {
      if (e.key === SECRET_API_KEY) {
        invalidateSession();
        void refreshAll({ silent: true });
      }
    }),
    vscode.commands.registerCommand('rsibox.refresh', () => refreshAll()),
    vscode.commands.registerCommand('rsibox.login', () => handleLogin()),
    vscode.commands.registerCommand('rsibox.logout', () => handleLogout()),
    vscode.commands.registerCommand('rsibox.switchProject', () => handleSwitchProject()),
    vscode.commands.registerCommand('rsibox.createBox', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.rsibox');
      provider.openCreatePanel();
    }),
    vscode.commands.registerCommand('rsibox.openDesktop', (boxId?: string) =>
      connectBox(boxId, 'desktop'),
    ),
    vscode.commands.registerCommand('rsibox.openWeb', (boxId?: string) =>
      connectBox(boxId, 'web'),
    ),
    vscode.commands.registerCommand('rsibox.connectJupyter', (boxId?: string) =>
      handleConnectJupyter(boxId),
    ),
    vscode.commands.registerCommand('rsibox.stopBox', (boxId?: string) => handleStopBox(boxId)),
    vscode.commands.registerCommand('rsibox.installPackageSet', (boxId?: string) =>
      handleInstallPackageSet(boxId),
    ),
    vscode.commands.registerCommand('rsibox.uploadFile', (boxId?: string) =>
      handleUploadFile(boxId),
    ),
    vscode.commands.registerCommand('rsibox.downloadFile', (boxId?: string) =>
      handleDownloadFile(boxId),
    ),
    vscode.commands.registerCommand('rsibox.showOutput', () => output.show(true)),
    { dispose: stopPolling },
  );

  // Register JupyterServerCollection immediately if a notebook is already open or ms-toolsai.jupyter is active
  maybeRegisterJupyter();

  // Initial background check so the status bar populates immediately
  void refreshAll({ silent: true });
}

export function deactivate(): void {
  // All resources are registered via context.subscriptions
}
