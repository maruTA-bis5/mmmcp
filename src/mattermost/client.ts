import { Client4, ClientError } from '@mattermost/client';

import { DEFAULT_LOGOUT_TIMEOUT_MS } from '../shutdown.js';
import {
    isUnauthorizedError,
    PasswordSessionManager,
    sendLogoutRequest,
    throwMattermostResponseError,
} from './session-manager.js';
import {
    DEFAULT_SESSION_IDLE_TIMEOUT_SECONDS,
    type FileInfo,
    MAX_SESSION_IDLE_TIMEOUT_SECONDS,
    type MattermostApi,
    type MattermostClientOptions,
    type TokenMattermostClientOptions,
} from './types.js';

export class MattermostClient {
    readonly api: MattermostApi;

    private readonly client: Client4;
    private readonly token: string;
    private readonly sessionManager: PasswordSessionManager | undefined;
    private serverVersion: string;

    private constructor(
        client: Client4,
        token: string,
        serverVersion: string,
        sessionManager?: PasswordSessionManager,
    ) {
        this.client = client;
        this.token = token;
        this.serverVersion = serverVersion;
        this.sessionManager = sessionManager;
        this.api = sessionManager ? this.createApiProxy(client, sessionManager) : client;
    }

    public static fromToken(options: TokenMattermostClientOptions): MattermostClient {
        if (!options.url) {
            throw new Error('Mattermost server URL is required');
        }
        if (!options.token) {
            throw new Error('Mattermost personal access token is required');
        }

        const cleanUrl = options.url.replace(/\/+$/, '');
        const client = new Client4();
        client.setUrl(cleanUrl);
        client.setToken(options.token);
        return new MattermostClient(client, options.token, client.serverVersion);
    }

    public static async create(options: MattermostClientOptions): Promise<MattermostClient> {
        if ('token' in options.auth) {
            const client = MattermostClient.fromToken({ url: options.url, token: options.auth.token });
            await client.api.getMe().catch((error: unknown) => {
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

        let instance: MattermostClient | undefined;
        const sessionManager = new PasswordSessionManager({
            client,
            username: options.auth.username,
            password: options.auth.password,
            sessionIdleTimeoutSeconds: timeoutSeconds,
            logoutTimeoutMs,
            initialToken,
            onServerVersion: version => {
                if (instance !== undefined) {
                    instance.serverVersion = version;
                }
            },
        });
        instance = new MattermostClient(client, '', serverVersion, sessionManager);
        return instance;
    }

    public async withSession<T>(operation: () => Promise<T>): Promise<T> {
        return this.sessionManager ? this.sessionManager.withSession(operation) : operation();
    }

    public async logout(timeoutMs?: number): Promise<void> {
        await this.sessionManager?.logout(timeoutMs);
    }

    public getServerVersion(): string {
        return this.serverVersion || this.client.serverVersion;
    }

    async getFileInfo(fileId: string): Promise<FileInfo> {
        return this.executeWith401Retry(async () => {
            const response = await fetch(`${this.api.getFileRoute(fileId)}/info`, {
                headers: { Authorization: `Bearer ${this.getActiveToken()}` },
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
                headers: { Authorization: `Bearer ${this.getActiveToken()}` },
            });

            if (!response.ok) {
                await throwMattermostResponseError(response, 'Mattermost file download failed');
            }

            return response;
        });
    }

    setUserAgent(userAgent: string): void {
        this.sessionManager?.setUserAgent(userAgent);
        this.client.setUserAgent(userAgent);
    }

    private getActiveToken(): string {
        return this.sessionManager ? this.sessionManager.getToken() : this.token;
    }

    private executeWith401Retry<T>(operation: () => Promise<T>): Promise<T> {
        return this.sessionManager ? this.sessionManager.runWith401Retry(operation) : operation();
    }

    private createApiProxy(client: Client4, sessionManager: PasswordSessionManager): MattermostApi {
        return new Proxy(client, {
            get: (target, property) => {
                const value = Reflect.get(target, property, target) as unknown;
                if (typeof value !== 'function') {
                    return value;
                }
                if (property === 'getUrl' || property === 'getFileRoute') {
                    return value.bind(target);
                }
                return (...args: unknown[]) => sessionManager.runWith401Retry(() => value.apply(target, args));
            },
        });
    }
}
