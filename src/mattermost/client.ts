import { AsyncLocalStorage } from 'node:async_hooks';
import { Client4, ClientError } from '@mattermost/client';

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
    serverVersion: string;
    client: Client4;
}

export class MattermostClient {
    readonly api: MattermostApi;

    private readonly client: Client4;
    private readonly shouldLogout: boolean;
    private readonly credentials: { username: string; password: string } | undefined;
    private readonly sessionIdleTimeoutMs: number;
    private readonly sessionEpochStorage = new AsyncLocalStorage<number>();
    private token: string;
    private serverVersion: string;
    private activeOperations = 0;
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

        const client = new Client4();
        const cleanUrl = options.url.replace(/\/+$/, '');
        client.setUrl(cleanUrl);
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

        const serverVersion = client.serverVersion;
        try {
            await client.logout();
        } catch (error: unknown) {
            if (!isUnauthorizedError(error)) {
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

        try {
            await this.ensureSession(startLogoutEpoch);
            if (this.explicitLogoutEpoch !== startLogoutEpoch) {
                throw new Error('Mattermost session was closed.');
            }
            return await this.sessionEpochStorage.run(startLogoutEpoch, operation);
        } finally {
            this.activeOperations -= 1;
            if (this.activeOperations === 0) {
                if (this.sessionIdleTimeoutMs === 0) {
                    await this.performLogout().catch((error: unknown) => {
                        console.error('Failed to log out from Mattermost.', error);
                    });
                } else {
                    this.scheduleIdleLogout();
                }
            }
        }
    }

    public async logout(): Promise<void> {
        this.clearIdleLogoutTimer();
        if (this.credentials === undefined) {
            if (this.shouldLogout) {
                await this.client.logout();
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
                        const refreshed = await this.reloginIfNeeded(generation, requestLogoutEpoch);
                        if (!refreshed) {
                            throw error;
                        }
                        return await invoke();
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
            const refreshed = await this.reloginIfNeeded(generation, requestLogoutEpoch);
            if (!refreshed) {
                throw error;
            }
            return await operation();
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
        await this.client.login(this.credentials.username, this.credentials.password);
        this.token = this.client.getToken();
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
            if (!this.hasActiveSession && this.token === '' && !this.client.getToken()) {
                return;
            }
            try {
                await this.client.logout();
            } catch (error: unknown) {
                if (isUnauthorizedError(error)) {
                    return;
                }
                throw error;
            } finally {
                this.hasActiveSession = false;
                this.token = '';
                this.client.setToken('');
            }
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
        if (!this.hasActiveSession && this.token === '') {
            return;
        }
        const timer = setTimeout(() => {
            this.idleLogoutTimer = undefined;
            if (this.activeOperations !== 0) {
                return;
            }
            void this.performLogout().catch((error: unknown) => {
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

async function throwMattermostResponseError(response: Response, message: string): Promise<never> {
    const body = await response.text();
    const error = new Error(`${message} with status ${response.status}`);
    Object.assign(error, {
        status_code: response.status,
        detailed_error: body,
    });
    throw error;
}
