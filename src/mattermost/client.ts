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

const MAX_REVOCATION_BATCH_SIZE = 5;
const MAX_PENDING_REVOCATION_TOKENS = 64;

interface PasswordSessionConfig {
    username: string;
    password: string;
    sessionIdleTimeoutSeconds: number;
    logoutTimeoutMs: number;
    pendingRevocationToken?: string | undefined;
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
    private readonly pendingRevocationTokens = new Set<string>();
    private readonly sessionEpochStorage = new AsyncLocalStorage<number>();
    private token: string;
    private userAgent: string | undefined;
    private serverVersion: string;
    private activeOperations = 0;
    private sessionGeneration = 0;
    private explicitLogoutEpoch = 0;
    private hasActiveSession = false;
    private idleLogoutTimer: ReturnType<typeof setTimeout> | undefined;
    private loginPromise: Promise<void> | undefined;
    private logoutPromise: Promise<void> | undefined;
    private logoutDrainingAll = false;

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
        } else {
            client.setToken('');
        }

        this.client = client;
        this.token = passwordSession === undefined ? token : '';
        this.shouldLogout = shouldLogout;
        this.credentials =
            passwordSession === undefined
                ? undefined
                : { username: passwordSession.username, password: passwordSession.password };
        this.sessionIdleTimeoutMs =
            passwordSession === undefined ? 0 : passwordSession.sessionIdleTimeoutSeconds * 1000;
        this.logoutTimeoutMs = passwordSession?.logoutTimeoutMs ?? DEFAULT_LOGOUT_TIMEOUT_MS;
        if (passwordSession?.pendingRevocationToken) {
            this.enqueueRevocationToken(passwordSession.pendingRevocationToken);
        }
        this.serverVersion = passwordSession?.serverVersion ?? serverVersion ?? client.serverVersion;
        this.api = this.credentials === undefined ? client : this.createApiProxy(client);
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
        let pendingRevocationToken: string | undefined;
        try {
            await sendLogoutRequest(client, startupToken, logoutTimeoutMs);
        } catch (error: unknown) {
            if (!isUnauthorizedError(error)) {
                pendingRevocationToken = startupToken;
                console.error('Failed to log out from Mattermost after startup credential check.', error);
            }
        } finally {
            client.setToken('');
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
            pendingRevocationToken,
            serverVersion,
            client,
        });
    }

    public async withSession<T>(operation: () => Promise<T>): Promise<T> {
        if (this.credentials === undefined) {
            return operation();
        }

        const startLogoutEpoch = this.explicitLogoutEpoch;
        this.activeOperations += 1;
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
            this.activeOperations -= 1;
            if (sessionAcquired || this.hasActiveSession) {
                await this.releaseSessionIfIdle();
            }
        }
    }

    public async logout(): Promise<void> {
        this.clearIdleLogoutTimer();
        if (this.credentials === undefined) {
            if (this.shouldLogout) {
                await this.performLogout(true);
            }
            return;
        }

        this.explicitLogoutEpoch += 1;
        while (this.loginPromise !== undefined) {
            await this.loginPromise.catch(() => undefined);
        }

        await this.performLogout(true);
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
        this.activeOperations += 1;
        this.clearIdleLogoutTimer();
        let refreshed = false;
        try {
            refreshed = await this.reloginIfNeeded(generation, requestLogoutEpoch);
            if (!refreshed) {
                throw error;
            }
            return await operation();
        } finally {
            this.activeOperations -= 1;
            if (refreshed || this.hasActiveSession) {
                await this.releaseSessionIfIdle();
            }
        }
    }

    private async releaseSessionIfIdle(): Promise<void> {
        if (this.activeOperations !== 0) {
            return;
        }
        if (this.sessionIdleTimeoutMs === 0) {
            await this.performLogout(false).catch((error: unknown) => {
                console.error('Failed to log out from Mattermost.', error);
            });
        } else {
            this.scheduleIdleLogout();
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

            if (this.pendingRevocationTokens.size >= MAX_PENDING_REVOCATION_TOKENS) {
                await this.performLogout(false).catch(() => undefined);
                if (expectedLogoutEpoch !== undefined && this.explicitLogoutEpoch !== expectedLogoutEpoch) {
                    throw new Error('Mattermost session was closed.');
                }
                if (this.pendingRevocationTokens.size >= MAX_PENDING_REVOCATION_TOKENS) {
                    throw new Error(
                        'Cannot create a new Mattermost session while too many previous sessions are pending logout.',
                    );
                }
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

            if (this.pendingRevocationTokens.size >= MAX_PENDING_REVOCATION_TOKENS) {
                await this.performLogout(false).catch(() => undefined);
                if (this.explicitLogoutEpoch !== requestLogoutEpoch) {
                    return false;
                }
                if (this.pendingRevocationTokens.size >= MAX_PENDING_REVOCATION_TOKENS) {
                    throw new Error(
                        'Cannot create a new Mattermost session while too many previous sessions are pending logout.',
                    );
                }
                continue;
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

    private async performLogout(drainAll = false): Promise<void> {
        while (this.logoutPromise !== undefined) {
            if (!drainAll || this.logoutDrainingAll) {
                return this.logoutPromise;
            }
            const existing = this.logoutPromise;
            await existing.catch(() => undefined);
            if (this.pendingRevocationTokens.size === 0 && !this.token && !this.client.getToken()) {
                return;
            }
        }

        const run = async (): Promise<void> => {
            const activeToken = this.token || this.client.getToken();
            if (activeToken) {
                this.enqueueRevocationToken(activeToken);
            }
            this.hasActiveSession = false;
            this.token = '';
            this.client.setToken('');

            if (this.pendingRevocationTokens.size === 0) {
                return;
            }

            const deadline = Date.now() + this.logoutTimeoutMs;
            let firstError: unknown;
            let hasError = false;
            let prioritizeActiveToken = Boolean(activeToken);

            while (this.pendingRevocationTokens.size > 0) {
                const firstToken =
                    prioritizeActiveToken && activeToken && this.pendingRevocationTokens.has(activeToken)
                        ? activeToken
                        : undefined;
                prioritizeActiveToken = false;

                const tokensToRevoke: string[] = [];
                if (firstToken !== undefined) {
                    tokensToRevoke.push(firstToken);
                }
                for (const token of this.pendingRevocationTokens) {
                    if (tokensToRevoke.length >= MAX_REVOCATION_BATCH_SIZE) {
                        break;
                    }
                    if (token !== firstToken) {
                        tokensToRevoke.push(token);
                    }
                }

                const remainingMs = Math.max(1, deadline - Date.now());
                let revokedInBatch = 0;
                const results = await Promise.allSettled(
                    tokensToRevoke.map(async token => {
                        try {
                            await sendLogoutRequest(this.client, token, remainingMs, this.userAgent);
                            this.pendingRevocationTokens.delete(token);
                            revokedInBatch += 1;
                        } catch (error: unknown) {
                            if (isUnauthorizedError(error)) {
                                this.pendingRevocationTokens.delete(token);
                                revokedInBatch += 1;
                                return;
                            }
                            if (this.pendingRevocationTokens.has(token)) {
                                this.pendingRevocationTokens.delete(token);
                                this.pendingRevocationTokens.add(token);
                            }
                            throw error;
                        }
                    }),
                );

                for (const result of results) {
                    if (result.status === 'rejected' && !hasError) {
                        hasError = true;
                        firstError = result.reason;
                    }
                }

                if (
                    !drainAll ||
                    this.pendingRevocationTokens.size === 0 ||
                    revokedInBatch === 0 ||
                    Date.now() >= deadline
                ) {
                    break;
                }
            }

            if (hasError && (!drainAll || this.pendingRevocationTokens.size > 0)) {
                throw firstError;
            }
            if (drainAll && this.pendingRevocationTokens.size > 0) {
                throw new Error('Mattermost logout timed out.');
            }
        };

        const task = run();
        this.logoutPromise = task;
        this.logoutDrainingAll = drainAll;
        try {
            await task;
        } finally {
            if (this.logoutPromise === task) {
                this.logoutPromise = undefined;
                this.logoutDrainingAll = false;
            }
        }
    }

    private enqueueRevocationToken(token: string): void {
        // Never evict unrevoked tokens; backpressure blocks creating new sessions instead.
        this.pendingRevocationTokens.delete(token);
        this.pendingRevocationTokens.add(token);
    }

    private scheduleIdleLogout(): void {
        this.clearIdleLogoutTimer();
        if (!this.hasActiveSession && this.token === '' && this.pendingRevocationTokens.size === 0) {
            return;
        }
        const timer = setTimeout(() => {
            this.idleLogoutTimer = undefined;
            if (this.activeOperations !== 0) {
                return;
            }
            void this.performLogout(false).catch((error: unknown) => {
                console.error('Failed to log out from Mattermost after idle timeout.', error);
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
