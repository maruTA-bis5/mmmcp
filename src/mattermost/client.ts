import { AsyncLocalStorage } from 'node:async_hooks';
import { Client4, ClientError } from '@mattermost/client';

import { DEFAULT_LOGOUT_TIMEOUT_MS } from '../shutdown.js';
import {
    DEFAULT_SESSION_IDLE_TIMEOUT_SECONDS,
    type FileInfo,
    MAX_SESSION_IDLE_TIMEOUT_SECONDS,
    type MattermostApi,
    type MattermostClientOptions,
    type TokenMattermostClientOptions,
} from './types.js';

interface PasswordSessionConfig {
    username: string;
    password: string;
    sessionIdleTimeoutSeconds: number;
    logoutTimeoutMs: number;
    initialToken?: string | undefined;
    serverVersion: string;
    client: Client4;
}

export class MattermostClient {
    readonly api: MattermostApi;

    private readonly client: Client4;
    private readonly shouldLogout: boolean;
    private readonly credentials: { username: string; password: string } | undefined;
    private readonly sessionIdleTimeoutMs: number;
    private readonly logoutTimeoutMs: number;
    private readonly sessionEpochStorage = new AsyncLocalStorage<number>();
    private token: string;
    private userAgent: string | undefined;
    private serverVersion: string;
    private readonly activeOperationsByEpoch = new Map<number, number>();
    private sessionGeneration = 0;
    private explicitLogoutEpoch = 0;
    private hasActiveSession = false;
    private idleLogoutTimer: ReturnType<typeof setTimeout> | undefined;
    private loginPromise: Promise<void> | undefined;
    private logoutPromise: Promise<void> | undefined;

    constructor(options: TokenMattermostClientOptions);
    constructor(url: string, token: string);
    constructor(options: TokenMattermostClientOptions, suppliedToken: undefined, shouldLogout: boolean);
    constructor(
        options: TokenMattermostClientOptions,
        suppliedToken: undefined,
        shouldLogout: boolean,
        serverVersion: string,
    );
    constructor(
        optionsOrUrl: TokenMattermostClientOptions | string,
        suppliedToken?: string,
        shouldLogout = false,
        serverVersion?: string,
        passwordSession?: PasswordSessionConfig,
    ) {
        const { url, token } =
            typeof optionsOrUrl === 'string' ? { url: optionsOrUrl, token: suppliedToken ?? '' } : optionsOrUrl;

        if (!url) {
            throw new Error('Mattermost server URL is required');
        }
        if (passwordSession === undefined && !token) {
            throw new Error('Mattermost personal access token is required');
        }

        const cleanUrl = url.replace(/\/+$/, '');
        const client = passwordSession?.client ?? new Client4();
        client.setUrl(cleanUrl);
        if (passwordSession === undefined) {
            client.setToken(token);
        } else if (passwordSession.initialToken) {
            client.setToken(passwordSession.initialToken);
        } else {
            client.setToken('');
        }

        this.client = client;
        this.token = passwordSession === undefined ? token : (passwordSession.initialToken ?? '');
        this.shouldLogout = shouldLogout;
        this.credentials =
            passwordSession === undefined
                ? undefined
                : { username: passwordSession.username, password: passwordSession.password };
        this.sessionIdleTimeoutMs =
            passwordSession === undefined ? 0 : passwordSession.sessionIdleTimeoutSeconds * 1000;
        this.logoutTimeoutMs = passwordSession?.logoutTimeoutMs ?? DEFAULT_LOGOUT_TIMEOUT_MS;
        this.serverVersion = passwordSession?.serverVersion ?? serverVersion ?? client.serverVersion;
        this.api = this.credentials === undefined ? client : this.createApiProxy(client);
        if (passwordSession?.initialToken) {
            this.hasActiveSession = true;
            this.sessionGeneration = 1;
            if (this.sessionIdleTimeoutMs > 0) {
                this.scheduleIdleLogout();
            }
        }
    }

    public static async create(options: MattermostClientOptions): Promise<MattermostClient> {
        if ('token' in options.auth) {
            const client = new MattermostClient({ url: options.url, token: options.auth.token });
            // validate
            const me = client.api.getMe();
            await me.catch((error: unknown) => {
                if (error instanceof ClientError && (error.status_code === 401 || error.status_code === 403)) {
                    throw new Error('Invalid Mattermost personal access token');
                }
                throw error;
            });
            return client;
        }

        const timeoutSeconds = options.sessionIdleTimeoutSeconds ?? DEFAULT_SESSION_IDLE_TIMEOUT_SECONDS;
        if (
            !Number.isInteger(timeoutSeconds) ||
            timeoutSeconds < 0 ||
            timeoutSeconds > MAX_SESSION_IDLE_TIMEOUT_SECONDS
        ) {
            throw new Error(
                `Invalid session idle timeout "${timeoutSeconds}". Use an integer between 0 and ${MAX_SESSION_IDLE_TIMEOUT_SECONDS}.`,
            );
        }

        const logoutTimeoutMs = options.logoutTimeoutMs ?? DEFAULT_LOGOUT_TIMEOUT_MS;
        const client = new Client4();
        const cleanUrl = options.url.replace(/\/+$/, '');
        client.setUrl(cleanUrl);
        client.setToken('');
        try {
            await client.login(options.auth.username, options.auth.password);
        } catch (error: unknown) {
            if (error instanceof ClientError) {
                if (error.status_code === 401 || error.status_code === 403) {
                    // Preserve ServerError details for authentication failures
                    throw error;
                }
                // Other ClientErrors (e.g., network errors) should be wrapped
                throw new Error(`Could not connect to Mattermost (${cleanUrl}). Reason: ${error.message}`);
            }
            if (error instanceof Error) {
                throw new Error(`Could not connect to Mattermost (${cleanUrl}). Reason: ${error.message}`);
            }
            throw error;
        }

        const startupToken = client.getToken();
        if (!startupToken) {
            throw new Error('Mattermost login did not return a session token.');
        }

        const serverVersion = client.serverVersion;
        let initialToken: string | undefined;
        try {
            await sendLogoutRequest(client, startupToken, logoutTimeoutMs);
            client.setToken('');
        } catch (error: unknown) {
            if (isUnauthorizedError(error)) {
                client.setToken('');
            } else {
                initialToken = startupToken;
                console.error('Failed to log out from Mattermost after startup credential check.', error);
            }
        }

        // Call implementation signature via internal helper cast since public overloads hide passwordSession.
        return new (
            MattermostClient as unknown as new (
                options: TokenMattermostClientOptions,
                suppliedToken: undefined,
                shouldLogout: boolean,
                serverVersion: string,
                passwordSession: PasswordSessionConfig,
            ) => MattermostClient
        )({ url: cleanUrl, token: '' }, undefined, true, serverVersion, {
            username: options.auth.username,
            password: options.auth.password,
            sessionIdleTimeoutSeconds: timeoutSeconds,
            logoutTimeoutMs,
            initialToken,
            serverVersion,
            client,
        });
    }

    public async withSession<T>(operation: () => Promise<T>): Promise<T> {
        if (this.credentials === undefined) {
            return operation();
        }

        const startLogoutEpoch = this.explicitLogoutEpoch;
        this.incrementActiveOperations(startLogoutEpoch);
        this.clearIdleLogoutTimer();
        let sessionAcquired = false;

        try {
            await this.ensureSession(startLogoutEpoch);
            sessionAcquired = true;
            if (this.explicitLogoutEpoch !== startLogoutEpoch) {
                throw new Error('Mattermost session was closed.');
            }
            return await this.sessionEpochStorage.run(startLogoutEpoch, operation);
        } finally {
            this.decrementActiveOperations(startLogoutEpoch);
            if (this.explicitLogoutEpoch === startLogoutEpoch && (sessionAcquired || this.hasActiveSession)) {
                await this.releaseSessionIfIdle(startLogoutEpoch);
            }
        }
    }

    public async logout(): Promise<void> {
        this.clearIdleLogoutTimer();
        if (this.credentials === undefined) {
            if (this.shouldLogout) {
                await this.performLogout();
            }
            return;
        }

        this.explicitLogoutEpoch += 1;
        while (this.loginPromise !== undefined) {
            await this.loginPromise.catch(() => undefined);
        }

        await this.performLogout();
    }

    public getServerVersion(): string {
        return this.serverVersion || this.client.serverVersion;
    }

    async getFileInfo(fileId: string): Promise<FileInfo> {
        return this.executeWith401Retry(async () => {
            const response = await fetch(`${this.api.getFileRoute(fileId)}/info`, {
                headers: { Authorization: `Bearer ${this.token}` },
            });

            if (!response.ok) {
                await throwMattermostResponseError(response, 'Mattermost file info request failed');
            }

            return (await response.json()) as FileInfo;
        });
    }

    async downloadFile(fileId: string): Promise<Response> {
        return this.executeWith401Retry(async () => {
            const response = await fetch(this.api.getFileRoute(fileId), {
                headers: { Authorization: `Bearer ${this.token}` },
            });

            if (!response.ok) {
                await throwMattermostResponseError(response, 'Mattermost file download failed');
            }

            return response;
        });
    }

    setUserAgent(userAgent: string): void {
        this.userAgent = userAgent;
        this.client.setUserAgent(userAgent);
    }

    private createApiProxy(client: Client4): MattermostApi {
        return new Proxy(client, {
            get: (target, property) => {
                const value = Reflect.get(target, property, target) as unknown;
                if (typeof value !== 'function') {
                    return value;
                }
                if (property === 'getUrl' || property === 'getFileRoute') {
                    return value.bind(target);
                }
                return (...args: unknown[]) => {
                    const invoke = () => value.apply(target, args) as unknown;
                    const generation = this.sessionGeneration;
                    const requestLogoutEpoch = this.sessionEpochStorage.getStore() ?? this.explicitLogoutEpoch;
                    const result = invoke();
                    if (!isPromiseLike(result)) {
                        return result;
                    }
                    return Promise.resolve(result).catch(async (error: unknown) => {
                        if (!isUnauthorizedError(error)) {
                            throw error;
                        }
                        return this.retryAfterUnauthorized(error, generation, requestLogoutEpoch, invoke);
                    });
                };
            },
        });
    }

    private async executeWith401Retry<T>(operation: () => Promise<T>): Promise<T> {
        if (this.credentials === undefined) {
            return operation();
        }

        const generation = this.sessionGeneration;
        const requestLogoutEpoch = this.sessionEpochStorage.getStore() ?? this.explicitLogoutEpoch;
        try {
            return await operation();
        } catch (error: unknown) {
            if (!isUnauthorizedError(error)) {
                throw error;
            }
            return this.retryAfterUnauthorized(error, generation, requestLogoutEpoch, operation);
        }
    }

    private async retryAfterUnauthorized<T>(
        error: unknown,
        generation: number,
        requestLogoutEpoch: number,
        operation: () => T | Promise<T>,
    ): Promise<T> {
        this.incrementActiveOperations(requestLogoutEpoch);
        if (this.explicitLogoutEpoch === requestLogoutEpoch) {
            this.clearIdleLogoutTimer();
        }
        let refreshed = false;
        try {
            refreshed = await this.reloginIfNeeded(generation, requestLogoutEpoch);
            if (!refreshed) {
                throw error;
            }
            return await operation();
        } finally {
            this.decrementActiveOperations(requestLogoutEpoch);
            if (this.explicitLogoutEpoch === requestLogoutEpoch && (refreshed || this.hasActiveSession)) {
                await this.releaseSessionIfIdle(requestLogoutEpoch);
            }
        }
    }

    private async releaseSessionIfIdle(epoch: number): Promise<void> {
        if (this.explicitLogoutEpoch !== epoch || this.getActiveOperations(epoch) !== 0) {
            return;
        }
        if (this.sessionIdleTimeoutMs === 0) {
            await this.performLogout().catch((error: unknown) => {
                console.error('Failed to log out from Mattermost.', error);
            });
        } else {
            this.scheduleIdleLogout();
        }
    }

    private getActiveOperations(epoch: number): number {
        return this.activeOperationsByEpoch.get(epoch) ?? 0;
    }

    private incrementActiveOperations(epoch: number): void {
        this.activeOperationsByEpoch.set(epoch, this.getActiveOperations(epoch) + 1);
    }

    private decrementActiveOperations(epoch: number): void {
        const next = this.getActiveOperations(epoch) - 1;
        if (next <= 0) {
            this.activeOperationsByEpoch.delete(epoch);
        } else {
            this.activeOperationsByEpoch.set(epoch, next);
        }
    }

    private async ensureSession(expectedLogoutEpoch?: number): Promise<void> {
        if (this.credentials === undefined) {
            return;
        }

        while (true) {
            if (expectedLogoutEpoch !== undefined && this.explicitLogoutEpoch !== expectedLogoutEpoch) {
                throw new Error('Mattermost session was closed.');
            }

            if (this.logoutPromise !== undefined) {
                await this.logoutPromise.catch(() => undefined);
                continue;
            }

            if (this.hasActiveSession) {
                return;
            }

            if (this.loginPromise !== undefined) {
                await this.loginPromise;
                continue;
            }

            await this.runDeduplicatedLogin();
            return;
        }
    }

    private async reloginIfNeeded(failedGeneration: number, requestLogoutEpoch: number): Promise<boolean> {
        if (this.credentials === undefined) {
            return false;
        }

        while (true) {
            if (this.explicitLogoutEpoch !== requestLogoutEpoch) {
                return false;
            }

            if (this.logoutPromise !== undefined) {
                await this.logoutPromise.catch(() => undefined);
                continue;
            }

            if (this.sessionGeneration > failedGeneration && this.hasActiveSession) {
                return true;
            }

            if (this.loginPromise !== undefined) {
                await this.loginPromise;
                return this.explicitLogoutEpoch === requestLogoutEpoch && this.hasActiveSession;
            }

            this.hasActiveSession = false;
            this.token = '';
            this.client.setToken('');

            await this.runDeduplicatedLogin();
            return this.explicitLogoutEpoch === requestLogoutEpoch && this.hasActiveSession;
        }
    }

    private async runDeduplicatedLogin(): Promise<void> {
        const loginTask = this.performLogin();
        this.loginPromise = loginTask;
        try {
            await loginTask;
        } finally {
            if (this.loginPromise === loginTask) {
                this.loginPromise = undefined;
            }
        }
    }

    private async performLogin(): Promise<void> {
        if (this.credentials === undefined) {
            return;
        }
        this.hasActiveSession = false;
        this.token = '';
        this.client.setToken('');
        await this.client.login(this.credentials.username, this.credentials.password);
        const token = this.client.getToken();
        if (!token) {
            throw new Error('Mattermost login did not return a session token.');
        }
        this.token = token;
        if (this.client.serverVersion) {
            this.serverVersion = this.client.serverVersion;
        }
        this.hasActiveSession = true;
        this.sessionGeneration += 1;
    }

    private async performLogout(): Promise<void> {
        if (this.logoutPromise !== undefined) {
            return this.logoutPromise;
        }

        const run = async (): Promise<void> => {
            const activeToken = this.token || this.client.getToken();
            if (!activeToken) {
                this.hasActiveSession = false;
                this.token = '';
                this.client.setToken('');
                return;
            }

            // Intentionally retain the single active session on non-401 logout failure
            // to minimize active server-side sessions (at most 1 per client) rather than
            // abandoning unrevoked tokens and opening additional sessions. If the server
            // actually revoked the session behind a timed-out request, the next API call
            // receives 401 and transparently recovers via the single-retry 401 re-login path.
            try {
                await sendLogoutRequest(this.client, activeToken, this.logoutTimeoutMs, this.userAgent);
            } catch (error: unknown) {
                if (isUnauthorizedError(error)) {
                    this.hasActiveSession = false;
                    this.token = '';
                    this.client.setToken('');
                    return;
                }
                if (this.credentials !== undefined) {
                    this.hasActiveSession = true;
                    this.token = activeToken;
                    this.client.setToken(activeToken);
                }
                throw error;
            }

            this.hasActiveSession = false;
            this.token = '';
            this.client.setToken('');
        };

        const task = run();
        this.logoutPromise = task;
        try {
            await task;
        } finally {
            if (this.logoutPromise === task) {
                this.logoutPromise = undefined;
            }
        }
    }

    private scheduleIdleLogout(): void {
        this.clearIdleLogoutTimer();
        if (this.sessionIdleTimeoutMs <= 0 || (!this.hasActiveSession && this.token === '')) {
            return;
        }
        const scheduledLogoutEpoch = this.explicitLogoutEpoch;
        const timer = setTimeout(() => {
            this.idleLogoutTimer = undefined;
            if (
                this.explicitLogoutEpoch !== scheduledLogoutEpoch ||
                this.getActiveOperations(scheduledLogoutEpoch) !== 0
            ) {
                return;
            }
            void this.performLogout().catch((error: unknown) => {
                console.error('Failed to log out from Mattermost after idle timeout.', error);
                if (
                    this.explicitLogoutEpoch === scheduledLogoutEpoch &&
                    this.getActiveOperations(scheduledLogoutEpoch) === 0 &&
                    this.hasActiveSession
                ) {
                    this.scheduleIdleLogout();
                }
            });
        }, this.sessionIdleTimeoutMs);
        timer.unref?.();
        this.idleLogoutTimer = timer;
    }

    private clearIdleLogoutTimer(): void {
        if (this.idleLogoutTimer !== undefined) {
            clearTimeout(this.idleLogoutTimer);
            this.idleLogoutTimer = undefined;
        }
    }
}

function isUnauthorizedError(error: unknown): boolean {
    if (error instanceof ClientError) {
        return error.status_code === 401;
    }
    if (typeof error === 'object' && error !== null && 'status_code' in error) {
        return (error as { status_code?: unknown }).status_code === 401;
    }
    return false;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return (
        (typeof value === 'object' || typeof value === 'function') &&
        value !== null &&
        typeof (value as { then?: unknown }).then === 'function'
    );
}

async function sendLogoutRequest(client: Client4, token: string, timeoutMs: number, userAgent?: string): Promise<void> {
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

async function throwMattermostResponseError(response: Response, message: string): Promise<never> {
    const body = await response.text();
    const error = new Error(`${message} with status ${response.status}`);
    Object.assign(error, {
        status_code: response.status,
        detailed_error: body,
    });
    throw error;
}
