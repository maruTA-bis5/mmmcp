import { AsyncLocalStorage } from 'node:async_hooks';
import { type Client4, ClientError } from '@mattermost/client';

export interface PasswordSessionManagerConfig {
    client: Client4;
    username: string;
    password: string;
    sessionIdleTimeoutSeconds: number;
    logoutTimeoutMs: number;
    initialToken?: string | undefined;
    onServerVersion?: ((version: string) => void) | undefined;
}

/**
 * Manages a single active Mattermost username/password session with serialized transitions.
 *
 * Concurrency invariants:
 * - `token` is the single source of truth for whether a session is active (`''` = logged out).
 * - `generation` starts at `1` if a startup token was retained (`0` otherwise) and increments
 *   on every successful login so concurrent 401 retries share a single re-authentication.
 * - `logoutEpoch` increments on every explicit `logout()`. Operations and late 401 retries
 *   bound to an earlier epoch never trigger re-login, spurious logout, or idle timer resets.
 * - `activeByEpoch` reference-counts in-flight operations and late 401 retries per epoch so
 *   a session is only released once its own epoch becomes idle.
 * - `inFlightTransition` serializes login and logout operations so at most one transition
 *   executes at a time.
 * - Non-401 logout failures intentionally retain the single active session rather than
 *   abandoning an unrevoked token and opening extra server-side sessions. If the server
 *   actually revoked the session behind a failed/timed-out request, the next API call receives
 *   401 and recovers via the single-retry re-login path.
 */
export class PasswordSessionManager {
    private readonly client: Client4;
    private readonly username: string;
    private readonly password: string;
    private readonly sessionIdleTimeoutMs: number;
    private readonly logoutTimeoutMs: number;
    private readonly onServerVersion: ((version: string) => void) | undefined;
    private readonly epochStorage = new AsyncLocalStorage<number>();
    private readonly activeByEpoch = new Map<number, number>();

    private token: string;
    private userAgent: string | undefined;
    private generation: number;
    private logoutEpoch = 0;
    private idleTimer: ReturnType<typeof setTimeout> | undefined;
    private inFlightTransition: { kind: 'login' | 'logout'; promise: Promise<void> } | undefined;

    constructor(config: PasswordSessionManagerConfig) {
        this.client = config.client;
        this.username = config.username;
        this.password = config.password;
        this.sessionIdleTimeoutMs = config.sessionIdleTimeoutSeconds * 1000;
        this.logoutTimeoutMs = config.logoutTimeoutMs;
        this.onServerVersion = config.onServerVersion;
        this.token = config.initialToken ?? '';
        this.generation = this.token !== '' ? 1 : 0;
        this.client.setToken(this.token);
        if (this.token !== '' && this.sessionIdleTimeoutMs > 0) {
            this.scheduleIdleLogout();
        }
    }

    public getToken(): string {
        return this.token;
    }

    public setUserAgent(userAgent: string): void {
        this.userAgent = userAgent;
    }

    public async withSession<T>(operation: () => Promise<T>): Promise<T> {
        const epoch = this.logoutEpoch;
        this.incrementActive(epoch);
        this.clearIdleLogoutTimer();
        let sessionAcquired = false;

        try {
            sessionAcquired = await this.acquireSession(epoch);
            if (!sessionAcquired) {
                throw new Error('Mattermost session was closed.');
            }
            return await this.epochStorage.run(epoch, operation);
        } finally {
            this.decrementActive(epoch);
            if (this.logoutEpoch === epoch && (sessionAcquired || this.token !== '')) {
                await this.releaseSessionIfIdle(epoch);
            }
        }
    }

    public runWith401Retry<T>(operation: () => T): T {
        const generation = this.generation;
        const epoch = this.epochStorage.getStore() ?? this.logoutEpoch;
        const result = operation();
        if (!isPromiseLike(result)) {
            return result;
        }
        return Promise.resolve(result).catch((error: unknown) => {
            if (!isUnauthorizedError(error)) {
                throw error;
            }
            return this.retryAfterUnauthorized(error, generation, epoch, operation);
        }) as T;
    }

    public async logout(timeoutMs?: number): Promise<void> {
        this.clearIdleLogoutTimer();
        this.logoutEpoch += 1;
        const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;

        // Wait for any in-flight login so a just-created session cannot leak.
        while (this.inFlightTransition?.kind === 'login') {
            await this.inFlightTransition.promise.catch(() => undefined);
        }

        // Wait for any in-flight logout (e.g. idle logout). If it failed with a non-401 error
        // (leaving token active), fall through to perform one fresh retry within remaining budget.
        if (this.inFlightTransition?.kind === 'logout') {
            await this.inFlightTransition.promise.catch(() => undefined);
        }

        if (this.token === '') {
            return;
        }

        // If another explicit logout already started a retry while we waited, join it.
        if (this.inFlightTransition?.kind === 'logout') {
            await this.inFlightTransition.promise;
            return;
        }

        const effectiveTimeoutMs = this.remainingLogoutTimeoutMs(deadline);
        await this.startTransition('logout', () => this.doLogout(effectiveTimeoutMs));
    }

    private async retryAfterUnauthorized<T>(
        error: unknown,
        failedGeneration: number,
        epoch: number,
        operation: () => T,
    ): Promise<T> {
        this.incrementActive(epoch);
        if (this.logoutEpoch === epoch) {
            this.clearIdleLogoutTimer();
        }
        let refreshed = false;
        try {
            refreshed = await this.acquireSession(epoch, failedGeneration);
            if (!refreshed) {
                throw error;
            }
            return await operation();
        } finally {
            this.decrementActive(epoch);
            if (this.logoutEpoch === epoch && (refreshed || this.token !== '')) {
                await this.releaseSessionIfIdle(epoch);
            }
        }
    }

    private async acquireSession(epoch: number, failedGeneration?: number): Promise<boolean> {
        while (true) {
            if (this.logoutEpoch !== epoch) {
                return false;
            }

            const transition = this.inFlightTransition;
            if (transition?.kind === 'logout') {
                await transition.promise.catch(() => undefined);
                continue;
            }

            if (transition?.kind === 'login') {
                await transition.promise;
                if (this.logoutEpoch !== epoch) {
                    return false;
                }
                if (this.token !== '' && (failedGeneration === undefined || this.generation > failedGeneration)) {
                    return true;
                }
                continue;
            }

            if (this.token !== '' && (failedGeneration === undefined || this.generation > failedGeneration)) {
                return true;
            }

            await this.startTransition('login', () => this.doLogin());
            return this.logoutEpoch === epoch && this.token !== '';
        }
    }

    private startTransition(kind: 'login' | 'logout', fn: () => Promise<void>): Promise<void> {
        const transition: { kind: 'login' | 'logout'; promise: Promise<void> } = {
            kind,
            promise: Promise.resolve(),
        };
        const promise = fn().finally(() => {
            if (this.inFlightTransition === transition) {
                this.inFlightTransition = undefined;
            }
        });
        transition.promise = promise;
        this.inFlightTransition = transition;
        return promise;
    }

    private runLogout(timeoutMs: number): Promise<void> {
        if (this.inFlightTransition?.kind === 'logout') {
            return this.inFlightTransition.promise;
        }
        return this.startTransition('logout', () => this.doLogout(timeoutMs));
    }

    private async doLogin(): Promise<void> {
        this.token = '';
        this.client.setToken('');
        await this.client.login(this.username, this.password);
        const token = this.client.getToken();
        if (!token) {
            throw new Error('Mattermost login did not return a session token.');
        }
        this.token = token;
        if (this.client.serverVersion) {
            this.onServerVersion?.(this.client.serverVersion);
        }
        this.generation += 1;
    }

    private async doLogout(timeoutMs: number): Promise<void> {
        const activeToken = this.token || this.client.getToken();
        if (!activeToken) {
            this.token = '';
            this.client.setToken('');
            return;
        }

        try {
            await sendLogoutRequest(this.client, activeToken, timeoutMs, this.userAgent);
        } catch (error: unknown) {
            if (isUnauthorizedError(error)) {
                this.token = '';
                this.client.setToken('');
                return;
            }
            this.token = activeToken;
            this.client.setToken(activeToken);
            throw error;
        }

        this.token = '';
        this.client.setToken('');
    }

    private async releaseSessionIfIdle(epoch: number): Promise<void> {
        if (this.logoutEpoch !== epoch || this.getActiveCount(epoch) !== 0) {
            return;
        }
        if (this.sessionIdleTimeoutMs === 0) {
            await this.runLogout(this.logoutTimeoutMs).catch((error: unknown) => {
                console.error('Failed to log out from Mattermost.', error);
            });
        } else {
            this.scheduleIdleLogout();
        }
    }

    private scheduleIdleLogout(): void {
        this.clearIdleLogoutTimer();
        if (this.sessionIdleTimeoutMs <= 0 || this.token === '') {
            return;
        }
        const scheduledEpoch = this.logoutEpoch;
        const timer = setTimeout(() => {
            this.idleTimer = undefined;
            if (this.logoutEpoch !== scheduledEpoch || this.getActiveCount(scheduledEpoch) !== 0) {
                return;
            }
            void this.runLogout(this.logoutTimeoutMs).catch((error: unknown) => {
                console.error('Failed to log out from Mattermost after idle timeout.', error);
                if (
                    this.logoutEpoch === scheduledEpoch &&
                    this.getActiveCount(scheduledEpoch) === 0 &&
                    this.token !== ''
                ) {
                    this.scheduleIdleLogout();
                }
            });
        }, this.sessionIdleTimeoutMs);
        timer.unref?.();
        this.idleTimer = timer;
    }

    private clearIdleLogoutTimer(): void {
        if (this.idleTimer !== undefined) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
        }
    }

    private remainingLogoutTimeoutMs(deadline: number | undefined): number {
        if (deadline === undefined) {
            return this.logoutTimeoutMs;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            throw new Error('Mattermost logout timed out.');
        }
        return remaining;
    }

    private getActiveCount(epoch: number): number {
        return this.activeByEpoch.get(epoch) ?? 0;
    }

    private incrementActive(epoch: number): void {
        this.activeByEpoch.set(epoch, this.getActiveCount(epoch) + 1);
    }

    private decrementActive(epoch: number): void {
        const next = this.getActiveCount(epoch) - 1;
        if (next <= 0) {
            this.activeByEpoch.delete(epoch);
        } else {
            this.activeByEpoch.set(epoch, next);
        }
    }
}

export function isUnauthorizedError(error: unknown): boolean {
    if (error instanceof ClientError) {
        return error.status_code === 401;
    }
    if (typeof error === 'object' && error !== null && 'status_code' in error) {
        return (error as { status_code?: unknown }).status_code === 401;
    }
    return false;
}

export async function sendLogoutRequest(
    client: Client4,
    token: string,
    timeoutMs: number,
    userAgent?: string,
): Promise<void> {
    const controller = new AbortController();
    const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        'X-Requested-With': 'XMLHttpRequest',
    };
    if (userAgent) {
        headers['User-Agent'] = userAgent;
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutError = new Error('Mattermost logout timed out.');
    const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
            controller.abort(timeoutError);
            reject(timeoutError);
        }, timeoutMs);
        timeoutId.unref?.();
    });

    const requestPromise = (async () => {
        const response = await fetch(`${client.getUsersRoute()}/logout`, {
            method: 'POST',
            headers,
            signal: controller.signal,
        });
        if (!response.ok && response.status !== 401) {
            await throwMattermostResponseError(response, 'Mattermost logout failed');
        }
        await response.body?.cancel();
    })();

    try {
        await Promise.race([requestPromise, timeoutPromise]);
    } finally {
        if (timeoutId !== undefined) {
            clearTimeout(timeoutId);
        }
        requestPromise.catch(() => undefined);
    }
}

export async function throwMattermostResponseError(response: Response, message: string): Promise<never> {
    const body = await response.text();
    const error = new Error(`${message} with status ${response.status}`);
    Object.assign(error, {
        status_code: response.status,
        detailed_error: body,
    });
    throw error;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return (
        (typeof value === 'object' || typeof value === 'function') &&
        value !== null &&
        typeof (value as { then?: unknown }).then === 'function'
    );
}
