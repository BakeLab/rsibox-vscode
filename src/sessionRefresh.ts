import type { MeResponse } from '@rsibox/sdk';
import type { ControlCenterState } from './controlCenterView';
import {
  accountLabelFromMe,
  type RsiboxBox,
  type RsiboxProject,
  type RsiboxProjectOffers,
} from './parsers';
import { RsiboxClientError } from './sdkClient';

export interface SessionRefreshClient {
  listProjects(): Promise<RsiboxProject[]>;
  listBoxes(): Promise<RsiboxBox[]>;
  getProjectOffers(slug?: string): Promise<RsiboxProjectOffers>;
  getMe(): Promise<MeResponse>;
  getResolvedProject(): Promise<string | undefined>;
  resetClient(): void;
}

export interface SessionRefreshJupyter {
  syncBoxes(boxes: RsiboxBox[]): void;
  invalidateAll(): void;
}

export interface SessionRefresherDeps {
  client: SessionRefreshClient;
  jupyterProvider: SessionRefreshJupyter;
  getStoredProject: () => string | undefined;
  setStoredProject: (slug: string | undefined) => Promise<void>;
  getState: () => ControlCenterState;
  updateState: (patch: Partial<ControlCenterState>) => void;
  startPollingIfNeeded: () => void;
  stopPolling: () => void;
  log: (line: string) => void;
}

export interface SessionRefresher {
  readonly refreshAll: (options?: { silent?: boolean }) => Promise<void>;
  readonly invalidateSession: (clear?: Partial<ControlCenterState>) => void;
}

/**
 * Suppresses self-triggered `SecretStorage.onDidChange` events around our own
 * `store`/`delete` calls while letting external changes (e.g., from another window)
 * pass through immediately.
 */
export class SecretChangeSuppressor {
  private readonly pending: Array<{ consumed: boolean }> = [];
  private readonly fallbackMs: number;

  constructor(fallbackMs = 1000) {
    this.fallbackMs = fallbackMs;
  }

  async run(op: () => PromiseLike<void>): Promise<void> {
    const token = { consumed: false };
    this.pending.push(token);
    const drop = () => {
      if (token.consumed) return;
      token.consumed = true;
      const idx = this.pending.indexOf(token);
      if (idx >= 0) this.pending.splice(idx, 1);
    };
    try {
      await op();
    } catch (err) {
      drop();
      throw err;
    }
    const timer = setTimeout(drop, this.fallbackMs);
    timer.unref();
  }

  consumeIfSelf(): boolean {
    const token = this.pending.shift();
    if (!token) {
      return false;
    }
    token.consumed = true;
    return true;
  }
}

export function createSessionRefresher(deps: SessionRefresherDeps): SessionRefresher {
  // Bumped whenever credentials, API origin, or project change. A refresh that started
  // under an older generation must not publish its (stale) results.
  let sessionGeneration = 0;
  let refreshInFlight: { generation: number; promise: Promise<void> } | null = null;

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
      deps.updateState({
        refreshing: true,
        ...(options?.silent ? {} : { errorMessage: undefined }),
      });
      try {
        // Always fetch projects first so a stale active project (e.g. after switching
        // accounts) is cleared/updated before querying project-scoped boxes and offers.
        const projects = await deps.client.listProjects();
        if (isStale()) {
          deps.updateState({ refreshing: false });
          return;
        }

        const storedProject = deps.getStoredProject()?.trim() || '';
        let currentProject = storedProject;
        let needClientReset = false;

        if (currentProject && projects.length > 0 && !projects.some((p) => p.slug === currentProject)) {
          currentProject = '';
          await deps.setStoredProject(undefined);
          needClientReset = true;
        }
        if (isStale()) {
          deps.updateState({ refreshing: false });
          return;
        }

        if (!currentProject) {
          const resolved = (await deps.client.getResolvedProject())?.trim() || '';
          if (isStale()) {
            deps.updateState({ refreshing: false });
            return;
          }
          if (resolved && (projects.length === 0 || projects.some((p) => p.slug === resolved))) {
            currentProject = resolved;
          } else {
            const fallback = (projects.find((p) => p.slug === 'default') ?? projects[0])?.slug ?? '';
            currentProject = fallback;
            if (fallback && fallback !== resolved && (fallback !== 'default' || Boolean(resolved))) {
              await deps.setStoredProject(fallback);
              needClientReset = true;
            }
          }
        }
        if (isStale()) {
          deps.updateState({ refreshing: false });
          return;
        }
        if (needClientReset) {
          deps.client.resetClient();
        }

        const prevState = deps.getState();
        const boxesPromise = deps.client.listBoxes();
        const offersPromise = deps.client
          .getProjectOffers(currentProject || undefined)
          .catch((offersErr: unknown) => {
            deps.log(
              `[warn] could not fetch project offers: ${offersErr instanceof Error ? offersErr.message : String(offersErr)}`,
            );
            return prevState.offers;
          });
        const mePromise =
          !prevState.accountLabel || !options?.silent
            ? deps.client
                .getMe()
                .then((me) => accountLabelFromMe(me))
                .catch(() => prevState.accountLabel)
            : Promise.resolve(prevState.accountLabel);

        const [boxes, offers, accountLabel] = await Promise.all([
          boxesPromise,
          offersPromise,
          mePromise,
        ]);
        if (isStale()) {
          deps.updateState({ refreshing: false });
          return;
        }
        if (offers?.project) {
          currentProject = offers.project;
        }

        deps.updateState({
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
        deps.jupyterProvider.syncBoxes(boxes);
        deps.startPollingIfNeeded();
      } catch (err) {
        if (isStale()) {
          // Failure of a request made with superseded credentials/project; the queued
          // refresh for the current session will report its own outcome.
          deps.updateState({ refreshing: false });
          return;
        }
        if (err instanceof RsiboxClientError && err.kind === 'NOT_AUTHENTICATED') {
          deps.stopPolling();
          deps.jupyterProvider.invalidateAll();
          deps.updateState({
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
        const message = err instanceof Error ? err.message : String(err);
        deps.log(`[error] ${message}`);
        deps.updateState({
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
    deps.client.resetClient();
    deps.jupyterProvider.invalidateAll();
    deps.updateState({
      status: 'loading',
      accountLabel: undefined,
      projects: [],
      boxes: [],
      offers: null,
      ...clear,
    });
  };

  return { refreshAll, invalidateSession };
}
