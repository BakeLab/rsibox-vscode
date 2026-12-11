import * as vscode from 'vscode';
import { formatDurationMs, isActiveBoxState, type RsiboxBox } from './parsers';

export class RsiboxStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private boxes: RsiboxBox[] = [];
  private currentProject = '';
  private authenticated = false;
  private timer: NodeJS.Timeout | undefined;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.name = 'RSIBox';
    this.item.command = 'workbench.view.extension.rsibox';
    this.render();
    this.item.show();
    this.startTick();
  }

  update(state: { authenticated: boolean; project: string; boxes: RsiboxBox[] }): void {
    this.authenticated = state.authenticated;
    this.currentProject = state.project;
    this.boxes = state.boxes;
    this.render();
    this.startTick();
  }

  private startTick(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    const intervalMs = this.desiredTickMs();
    if (intervalMs === null) {
      return;
    }
    this.timer = setInterval(() => {
      this.render();
      // Switch to per-second ticks once the soonest expiry drops under 15 minutes,
      // even if no state update arrives (polling stops while the view is hidden).
      if (this.desiredTickMs() !== intervalMs) {
        this.startTick();
      }
    }, intervalMs);
  }

  private desiredTickMs(): number | null {
    const active = this.boxes.filter((b) => isActiveBoxState(b.state) && b.expiresMs !== null);
    if (!this.authenticated || active.length === 0) {
      return null;
    }
    const soonest = Math.min(...active.map((b) => b.expiresMs ?? Number.POSITIVE_INFINITY));
    const remaining = soonest - Date.now();
    return remaining < 15 * 60_000 ? 1_000 : 15_000;
  }

  private render(): void {
    if (!this.authenticated) {
      this.item.text = '$(vm-outline) RSIBox';
      this.item.tooltip = 'Open RSIBox Control Center';
      this.item.backgroundColor = undefined;
      return;
    }

    const active = this.boxes.filter((b) => isActiveBoxState(b.state));
    if (active.length === 0) {
      this.item.text = '$(vm-outline) RSIBox';
      this.item.tooltip = this.currentProject
        ? `RSIBox (${this.currentProject}) · No active boxes`
        : 'RSIBox · No active boxes';
      this.item.backgroundColor = undefined;
      return;
    }

    const now = Date.now();
    let soonestBox: RsiboxBox | null = null;
    let soonestRemaining = Number.POSITIVE_INFINITY;
    for (const box of active) {
      if (box.expiresMs !== null) {
        const rem = box.expiresMs - now;
        if (rem < soonestRemaining) {
          soonestRemaining = rem;
          soonestBox = box;
        }
      }
    }

    const label = active.length === 1 ? '1 box' : `${active.length} boxes`;
    if (soonestBox && Number.isFinite(soonestRemaining)) {
      const countdown = soonestRemaining <= 0 ? 'expiring' : formatDurationMs(soonestRemaining);
      this.item.text = `$(vm-running) ${label} · ${countdown}`;
      const soonestName = soonestBox.name || soonestBox.id.slice(0, 12);
      this.item.tooltip = [
        `RSIBox${this.currentProject ? ` (${this.currentProject})` : ''}`,
        `${label} active`,
        `Soonest expiring: ${soonestName} (${countdown})`,
        'Click to open RSIBox Control Center',
      ].join('\n');

      if (soonestRemaining < 5 * 60_000) {
        this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
      } else if (soonestRemaining < 15 * 60_000) {
        this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
      } else {
        this.item.backgroundColor = undefined;
      }
    } else {
      this.item.text = `$(vm-running) ${label}`;
      this.item.tooltip = `RSIBox${this.currentProject ? ` (${this.currentProject})` : ''} · ${label} active`;
      this.item.backgroundColor = undefined;
    }
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.item.dispose();
  }
}
