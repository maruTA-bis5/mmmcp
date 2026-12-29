import { afterEach, describe, expect, it, vi } from 'vitest';

import { MattermostClient } from '../src/mattermost/client.js';
import { GetServerInfoTool } from '../src/tools/server/get-server-info.js';
import type { ToolResult, ToolServer } from '../src/tools/shared.js';
import { registerTool } from '../src/tools/tool.js';
import { WhoamiTool } from '../src/tools/users/whoami.js';

const BASE_URL = 'https://mattermost.example';
const USERNAME = 'alice';
const PASSWORD = 'secret';

interface MockFetchState {
    loginCount: number;
    logoutCount: number;
    nextTokenId: number;
    activeTokens: Set<string>;
    revokedTokens: Set<string>;
    serverVersion: string;
}

function createMockFetchState(serverVersion = '11.9.0.11.9.0.abc.false'): MockFetchState {
    return {
        loginCount: 0,
        logoutCount: 0,
        nextTokenId: 0,
        activeTokens: new Set<string>(),
        revokedTokens: new Set<string>(),
        serverVersion,
    };
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
    const headers = new Headers(init.headers);
    if (!headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
    }
    return new Response(JSON.stringify(body), { ...init, headers });
}

function extractBearerToken(init?: RequestInit): string {
    const headers = new Headers(init?.headers);
    const auth = headers.get('Authorization') ?? '';
    return auth.replace(/^bearer\s+/i, '');
}

function installMattermostFetch(
    state: MockFetchState,
    options?: {
        onLogin?: (loginNumber: number) => Promise<Response> | Response;
        onLogout?: (logoutNumber: number, token: string) => Promise<Response> | Response;
        onRequest?: (
            pathname: string,
            token: string,
            init?: RequestInit,
        ) => Promise<Response | undefined> | Response | undefined;
    },
): ReturnType<typeof vi.fn<typeof fetch>> {
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const token = extractBearerToken(init);

        if (url.pathname === '/api/v4/users/login') {
            state.loginCount += 1;
            if (options?.onLogin) {
                return options.onLogin(state.loginCount);
            }
            const newToken = `token-${++state.nextTokenId}`;
            state.activeTokens.add(newToken);
            return jsonResponse(
                { id: 'user-1', username: USERNAME },
                {
                    status: 200,
                    headers: {
                        Token: newToken,
                        'X-Version-Id': state.serverVersion,
                    },
                },
            );
        }

        if (url.pathname === '/api/v4/users/logout') {
            state.logoutCount += 1;
            if (options?.onLogout) {
                return options.onLogout(state.logoutCount, token);
            }
            if (!state.activeTokens.has(token)) {
                return jsonResponse(
                    {
                        id: 'api.context.session_expired.app_error',
                        message: 'Invalid or expired session',
                        status_code: 401,
                    },
                    { status: 401 },
                );
            }
            state.activeTokens.delete(token);
            state.revokedTokens.add(token);
            return jsonResponse({ status: 'OK' }, { status: 200 });
        }

        const custom = await options?.onRequest?.(url.pathname, token, init);
        if (custom !== undefined) {
            return custom;
        }

        if (!state.activeTokens.has(token)) {
            return jsonResponse(
                {
                    id: 'api.context.session_expired.app_error',
                    message: 'Invalid or expired session',
                    status_code: 401,
                },
                { status: 401 },
            );
        }

        if (url.pathname === '/api/v4/users/me') {
            return jsonResponse({ id: 'user-1', username: USERNAME }, { status: 200 });
        }

        if (url.pathname === '/api/v4/files/aaaaaaaaaaaaaaaaaaaaaaaaaa/info') {
            return jsonResponse({ id: 'aaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'doc.txt' }, { status: 200 });
        }

        if (url.pathname === '/api/v4/files/aaaaaaaaaaaaaaaaaaaaaaaaaa') {
            return new Response('file-bytes', { status: 200 });
        }

        return jsonResponse({ message: `Unhandled path: ${url.pathname}` }, { status: 404 });
    });

    vi.stubGlobal('fetch', mockFetch);
    return mockFetch;
}

function createDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('MattermostClient session management', () => {
    it('logs in and immediately logs out at startup while preserving serverVersion', async () => {
        const state = createMockFetchState('11.9.0.11.9.0.xyz.false');
        installMattermostFetch(state);

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
        });

        expect(state.loginCount).toBe(1);
        expect(state.logoutCount).toBe(1);
        expect(state.activeTokens.size).toBe(0);
        expect(client.getServerVersion()).toBe('11.9.0.11.9.0.xyz.false');
    });

    it('preserves startup error behavior for 401 and network failures', async () => {
        const state = createMockFetchState();
        installMattermostFetch(state, {
            onLogin: () =>
                jsonResponse(
                    {
                        id: 'api.user.login.invalid_credentials_email_username',
                        message: 'Enter a valid email or username and/or password.',
                        status_code: 401,
                    },
                    { status: 401 },
                ),
        });

        await expect(
            MattermostClient.create({ url: BASE_URL, auth: { username: USERNAME, password: 'wrong' } }),
        ).rejects.toMatchObject({
            status_code: 401,
            server_error_id: 'api.user.login.invalid_credentials_email_username',
        });

        vi.stubGlobal(
            'fetch',
            vi.fn<typeof fetch>(async () => {
                throw new Error('ECONNREFUSED');
            }),
        );

        await expect(
            MattermostClient.create({ url: BASE_URL, auth: { username: USERNAME, password: PASSWORD } }),
        ).rejects.toThrow(`Could not connect to Mattermost (${BASE_URL}). Reason:`);
    });

    it('rejects invalid sessionIdleTimeoutSeconds passed directly to create()', async () => {
        const state = createMockFetchState();
        installMattermostFetch(state);

        await expect(
            MattermostClient.create({
                url: BASE_URL,
                auth: { username: USERNAME, password: PASSWORD },
                sessionIdleTimeoutSeconds: -1,
            }),
        ).rejects.toThrow('Invalid session idle timeout');

        await expect(
            MattermostClient.create({
                url: BASE_URL,
                auth: { username: USERNAME, password: PASSWORD },
                sessionIdleTimeoutSeconds: 1.5,
            }),
        ).rejects.toThrow('Invalid session idle timeout');
    });

    it('keeps PAT auth untouched and never retries on 401', async () => {
        const state = createMockFetchState();
        let meCalls = 0;
        let fileCalls = 0;
        installMattermostFetch(state, {
            onRequest: (pathname, token) => {
                if (pathname === '/api/v4/users/me') {
                    meCalls += 1;
                    if (meCalls === 1 && token === 'pat-token') {
                        return jsonResponse({ id: 'user-1', username: USERNAME }, { status: 200 });
                    }
                    return jsonResponse(
                        { id: 'unauthorized', message: 'Unauthorized', status_code: 401 },
                        { status: 401 },
                    );
                }
                if (pathname === '/api/v4/files/aaaaaaaaaaaaaaaaaaaaaaaaaa/info') {
                    fileCalls += 1;
                    return jsonResponse(
                        { id: 'unauthorized', message: 'Unauthorized', status_code: 401 },
                        { status: 401 },
                    );
                }
                return undefined;
            },
        });

        const client = await MattermostClient.create({ url: BASE_URL, auth: { token: 'pat-token' } });
        expect(state.loginCount).toBe(0);
        expect(state.logoutCount).toBe(0);

        await expect(client.withSession(() => client.api.getMe())).rejects.toMatchObject({ status_code: 401 });
        expect(meCalls).toBe(2);

        await expect(client.getFileInfo('aaaaaaaaaaaaaaaaaaaaaaaaaa')).rejects.toMatchObject({ status_code: 401 });
        expect(fileCalls).toBe(1);

        await client.logout();
        expect(state.loginCount).toBe(0);
        expect(state.logoutCount).toBe(0);
    });

    it('deduplicates concurrent logins and tracks ref count until idle timeout expires', async () => {
        vi.useFakeTimers();
        const state = createMockFetchState();
        const loginGate = createDeferred<Response>();

        installMattermostFetch(state, {
            onLogin: loginNumber => {
                if (loginNumber === 2) {
                    return loginGate.promise;
                }
                const newToken = `token-${++state.nextTokenId}`;
                state.activeTokens.add(newToken);
                return jsonResponse(
                    { id: 'user-1', username: USERNAME },
                    { status: 200, headers: { Token: newToken, 'X-Version-Id': state.serverVersion } },
                );
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 10,
        });
        expect(state.loginCount).toBe(1);
        expect(state.logoutCount).toBe(1);

        const op1Gate = createDeferred<void>();
        const op2Gate = createDeferred<void>();

        const p1 = client.withSession(async () => {
            await op1Gate.promise;
            return client.api.getMe();
        });
        const p2 = client.withSession(async () => {
            await op2Gate.promise;
            return client.api.getMe();
        });
        const p3 = client.withSession(async () => client.api.getMe());

        await vi.advanceTimersByTimeAsync(0);
        expect(state.loginCount).toBe(2);

        const tok = `token-${++state.nextTokenId}`;
        state.activeTokens.add(tok);
        loginGate.resolve(
            jsonResponse(
                { id: 'user-1', username: USERNAME },
                { status: 200, headers: { Token: tok, 'X-Version-Id': state.serverVersion } },
            ),
        );

        await p3;
        await vi.advanceTimersByTimeAsync(15_000);
        expect(state.logoutCount).toBe(1); // op1 and op2 are still active

        op1Gate.resolve();
        await p1;
        await vi.advanceTimersByTimeAsync(15_000);
        expect(state.logoutCount).toBe(1); // op2 is still active

        op2Gate.resolve();
        await p2;

        // Timer should reset when a new call arrives before expiry
        await vi.advanceTimersByTimeAsync(5_000);
        expect(state.logoutCount).toBe(1);
        await client.withSession(() => client.api.getMe());
        expect(state.loginCount).toBe(2); // reused active session

        await vi.advanceTimersByTimeAsync(9_999);
        expect(state.logoutCount).toBe(1);

        await vi.advanceTimersByTimeAsync(1);
        expect(state.logoutCount).toBe(2);
        expect(state.activeTokens.size).toBe(0);
    });

    it('logs out immediately and awaits completion when sessionIdleTimeoutSeconds is 0', async () => {
        const state = createMockFetchState();
        installMattermostFetch(state);

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 0,
        });

        expect(state.loginCount).toBe(1);
        expect(state.logoutCount).toBe(1);

        await client.withSession(() => client.api.getMe());
        expect(state.loginCount).toBe(2);
        expect(state.logoutCount).toBe(2);
        expect(state.activeTokens.size).toBe(0);
    });

    it('serializes a new tool call behind an in-flight logout', async () => {
        const state = createMockFetchState();
        const logoutGate = createDeferred<Response>();
        const events: string[] = [];

        installMattermostFetch(state, {
            onLogin: loginNumber => {
                events.push(`login-${loginNumber}`);
                const newToken = `token-${++state.nextTokenId}`;
                state.activeTokens.add(newToken);
                return jsonResponse(
                    { id: 'user-1', username: USERNAME },
                    { status: 200, headers: { Token: newToken, 'X-Version-Id': state.serverVersion } },
                );
            },
            onLogout: (logoutNumber, token) => {
                events.push(`logout-start-${logoutNumber}`);
                if (logoutNumber === 2) {
                    return logoutGate.promise.then(response => {
                        state.activeTokens.delete(token);
                        events.push(`logout-end-${logoutNumber}`);
                        return response;
                    });
                }
                state.activeTokens.delete(token);
                events.push(`logout-end-${logoutNumber}`);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 0,
        });

        const firstCall = client.withSession(() => client.api.getMe());
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(events).toContain('logout-start-2');
        expect(events).not.toContain('login-3');

        const secondCall = client.withSession(() => client.api.getMe());
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(events).not.toContain('login-3');

        logoutGate.resolve(jsonResponse({ status: 'OK' }, { status: 200 }));
        await Promise.all([firstCall, secondCall]);

        expect(events.indexOf('logout-end-2')).toBeLessThan(events.indexOf('login-3'));
        expect(state.activeTokens.size).toBe(0);
    });

    it('retries once on 401 for client.api calls and keeps sync methods synchronous', async () => {
        const state = createMockFetchState();
        installMattermostFetch(state);

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 60,
        });

        expect(client.api.getUrl()).toBe(BASE_URL);
        expect(client.api.getFileRoute('aaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(
            `${BASE_URL}/api/v4/files/aaaaaaaaaaaaaaaaaaaaaaaaaa`,
        );

        await client.withSession(async () => {
            // Simulate server-side session revocation
            state.activeTokens.clear();
            const me = await client.api.getMe();
            expect(me.username).toBe(USERNAME);
        });

        expect(state.loginCount).toBe(3); // startup + initial session + 401 relogin
        await client.logout();
    });

    it('deduplicates concurrent 401 re-logins via generation tracking', async () => {
        const state = createMockFetchState();
        const reloginGate = createDeferred<Response>();
        let meCalls = 0;

        installMattermostFetch(state, {
            onLogin: loginNumber => {
                if (loginNumber === 3) {
                    return reloginGate.promise;
                }
                const newToken = `token-${++state.nextTokenId}`;
                state.activeTokens.add(newToken);
                return jsonResponse(
                    { id: 'user-1', username: USERNAME },
                    { status: 200, headers: { Token: newToken, 'X-Version-Id': state.serverVersion } },
                );
            },
            onRequest: (pathname, token) => {
                if (pathname === '/api/v4/users/me') {
                    meCalls += 1;
                }
                if (!state.activeTokens.has(token)) {
                    return jsonResponse({ id: 'expired', message: 'Expired', status_code: 401 }, { status: 401 });
                }
                return undefined;
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 60,
        });

        await client.withSession(async () => {
            state.activeTokens.clear();
            const p1 = client.api.getMe();
            const p2 = client.api.getMe();
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(state.loginCount).toBe(3);

            const freshToken = `token-${++state.nextTokenId}`;
            state.activeTokens.add(freshToken);
            reloginGate.resolve(
                jsonResponse(
                    { id: 'user-1', username: USERNAME },
                    { status: 200, headers: { Token: freshToken, 'X-Version-Id': state.serverVersion } },
                ),
            );

            const [r1, r2] = await Promise.all([p1, p2]);
            expect(r1.username).toBe(USERNAME);
            expect(r2.username).toBe(USERNAME);
        });

        expect(state.loginCount).toBe(3);
        expect(meCalls).toBe(4);
        await client.logout();
    });

    it('retries at most once on persistent 401 and does not loop on failed re-login', async () => {
        const state = createMockFetchState();
        let meCalls = 0;

        installMattermostFetch(state, {
            onRequest: pathname => {
                if (pathname === '/api/v4/users/me') {
                    meCalls += 1;
                    return jsonResponse(
                        { id: 'forbidden', message: 'Unauthorized', status_code: 401 },
                        { status: 401 },
                    );
                }
                return undefined;
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 60,
        });

        await expect(client.withSession(() => client.api.getMe())).rejects.toMatchObject({ status_code: 401 });
        expect(meCalls).toBe(2);
        expect(state.loginCount).toBe(3); // startup + initial + single relogin
        await client.logout();

        // Now fail login during 401 recovery
        const state2 = createMockFetchState();
        installMattermostFetch(state2, {
            onLogin: loginNumber => {
                if (loginNumber >= 3) {
                    return jsonResponse(
                        { id: 'api.user.login.invalid_credentials_email_username', message: 'Bad', status_code: 401 },
                        { status: 401 },
                    );
                }
                const newToken = `token-${++state2.nextTokenId}`;
                state2.activeTokens.add(newToken);
                return jsonResponse(
                    { id: 'user-1', username: USERNAME },
                    { status: 200, headers: { Token: newToken, 'X-Version-Id': state2.serverVersion } },
                );
            },
        });

        const client2 = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 60,
        });
        await expect(
            client2.withSession(async () => {
                state2.activeTokens.clear();
                return client2.api.getMe();
            }),
        ).rejects.toMatchObject({ status_code: 401 });
        expect(state2.loginCount).toBe(3);
    });

    it('retries getFileInfo and downloadFile once on 401 with refreshed Bearer token', async () => {
        const state = createMockFetchState();
        installMattermostFetch(state);

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 60,
        });

        await client.withSession(async () => {
            state.activeTokens.clear();
            const info = await client.getFileInfo('aaaaaaaaaaaaaaaaaaaaaaaaaa');
            expect(info.name).toBe('doc.txt');

            state.activeTokens.clear();
            const response = await client.downloadFile('aaaaaaaaaaaaaaaaaaaaaaaaaa');
            expect(await response.text()).toBe('file-bytes');
        });

        expect(state.loginCount).toBe(4); // startup + initial + info relogin + download relogin
        await client.logout();
    });

    it('skips login for get_server_info while logging in for other tools via registerTool', async () => {
        const state = createMockFetchState('11.9.0.11.9.0.test.false');
        installMattermostFetch(state);

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 0,
        });
        expect(state.loginCount).toBe(1);
        expect(state.logoutCount).toBe(1);

        const handlers = new Map<string, (input: unknown) => Promise<ToolResult>>();
        const server = {
            registerTool(name: string, _def: unknown, handler: unknown) {
                handlers.set(name, handler as (input: unknown) => Promise<ToolResult>);
            },
        } as unknown as ToolServer;

        registerTool(server, new GetServerInfoTool(client));
        registerTool(server, new WhoamiTool(client));

        const infoResult = await handlers.get('get_server_info')?.({});
        expect(infoResult?.isError).toBeUndefined();
        expect(state.loginCount).toBe(1);
        expect(state.logoutCount).toBe(1);
        expect(infoResult && 'structuredContent' in infoResult ? infoResult.structuredContent : undefined).toEqual({
            mattermost_url: BASE_URL,
            server_version: '11.9.0.11.9.0.test.false',
        });

        const whoamiResult = await handlers.get('whoami')?.({});
        expect(whoamiResult?.isError).toBeUndefined();
        expect(state.loginCount).toBe(2);
        expect(state.logoutCount).toBe(2);
    });

    it('treats logout() as a no-op when no session is active and waits for in-flight login', async () => {
        const state = createMockFetchState();
        const loginGate = createDeferred<Response>();

        installMattermostFetch(state, {
            onLogin: loginNumber => {
                if (loginNumber === 2) {
                    return loginGate.promise;
                }
                const newToken = `token-${++state.nextTokenId}`;
                state.activeTokens.add(newToken);
                return jsonResponse(
                    { id: 'user-1', username: USERNAME },
                    { status: 200, headers: { Token: newToken, 'X-Version-Id': state.serverVersion } },
                );
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 60,
        });

        // Already logged out -> no-op
        await client.logout();
        expect(state.logoutCount).toBe(1);

        // Start a session whose login hangs, then call logout()
        const opPromise = client.withSession(() => client.api.getMe()).catch(() => undefined);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(state.loginCount).toBe(2);

        const logoutPromise = client.logout();
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(state.logoutCount).toBe(1);

        const newToken = `token-${++state.nextTokenId}`;
        state.activeTokens.add(newToken);
        loginGate.resolve(
            jsonResponse(
                { id: 'user-1', username: USERNAME },
                { status: 200, headers: { Token: newToken, 'X-Version-Id': state.serverVersion } },
            ),
        );

        await logoutPromise;
        await opPromise;
        expect(state.logoutCount).toBe(2);
        expect(state.activeTokens.size).toBe(0);
    });

    it('swallows and logs idle logout errors without unhandled rejections', async () => {
        vi.useFakeTimers();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const state = createMockFetchState();

        installMattermostFetch(state, {
            onLogout: logoutNumber => {
                if (logoutNumber === 2) {
                    return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
                }
                state.activeTokens.clear();
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 5,
        });

        await client.withSession(() => client.api.getMe());
        await vi.advanceTimersByTimeAsync(5_000);

        expect(state.logoutCount).toBe(2);
        expect(errorSpy).toHaveBeenCalledWith(
            'Failed to log out from Mattermost after idle timeout.',
            expect.anything(),
        );
    });

    it('does not re-login when logout() revokes a session during an in-flight API call', async () => {
        const state = createMockFetchState();
        const meGate = createDeferred<Response>();

        installMattermostFetch(state, {
            onRequest: pathname => {
                if (pathname === '/api/v4/users/me') {
                    return meGate.promise;
                }
                return undefined;
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 60,
        });

        const opPromise = client.withSession(() => client.api.getMe());
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(state.loginCount).toBe(2);

        const logoutPromise = client.logout();
        await logoutPromise;
        expect(state.logoutCount).toBe(2);
        expect(state.activeTokens.size).toBe(0);

        meGate.resolve(
            jsonResponse(
                { id: 'api.context.session_expired.app_error', message: 'Expired', status_code: 401 },
                { status: 401 },
            ),
        );

        await expect(opPromise).rejects.toMatchObject({ status_code: 401 });
        expect(state.loginCount).toBe(2);
        expect(state.activeTokens.size).toBe(0);
    });

    it('times out stalled logout, aborts the request, unblocks subsequent tool calls, and retries revocation', async () => {
        const state = createMockFetchState();
        const revokedAttempts: Array<{ logoutNumber: number; token: string; userAgent: string | null }> = [];
        let aborted = false;

        installMattermostFetch(state, {
            onLogout: (logoutNumber, token) => {
                if (logoutNumber === 2) {
                    return new Promise<Response>(() => undefined);
                }
                if (!state.activeTokens.has(token)) {
                    return jsonResponse({ message: 'Expired', status_code: 401 }, { status: 401 });
                }
                state.activeTokens.delete(token);
                state.revokedTokens.add(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const baseFetch = globalThis.fetch;
        vi.stubGlobal(
            'fetch',
            vi.fn<typeof fetch>(async (input, init) => {
                const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
                if (url.pathname === '/api/v4/users/logout') {
                    const headers = new Headers(init?.headers);
                    const token = extractBearerToken(init);
                    revokedAttempts.push({
                        logoutNumber: state.logoutCount + 1,
                        token,
                        userAgent: headers.get('User-Agent'),
                    });
                    if (state.logoutCount + 1 === 2) {
                        init?.signal?.addEventListener('abort', () => {
                            aborted = true;
                        });
                    }
                }
                return baseFetch(input, init);
            }),
        );

        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 0,
            logoutTimeoutMs: 30,
        });
        client.setUserAgent('mmmcp-test/1.0');

        // First call succeeds, but its logout stalls and times out after 30ms.
        await client.withSession(() => client.api.getMe());
        expect(aborted).toBe(true);
        expect(errorSpy).toHaveBeenCalledWith('Failed to log out from Mattermost.', expect.any(Error));
        expect(state.activeTokens.has('token-2')).toBe(true);
        expect(revokedAttempts[1]).toMatchObject({ token: 'token-2', userAgent: 'mmmcp-test/1.0' });

        // Subsequent tool call is not blocked and retries revoking token-2 along with token-3.
        await client.withSession(() => client.api.getMe());
        expect(state.loginCount).toBe(3);
        expect(state.activeTokens.size).toBe(0);
        expect(state.revokedTokens.has('token-2')).toBe(true);
        expect(state.revokedTokens.has('token-3')).toBe(true);

        // Once revoked, further logout() is a no-op.
        const logoutCountAfter = state.logoutCount;
        await client.logout();
        expect(state.logoutCount).toBe(logoutCountAfter);
    });

    it('retains failed startup and runtime logout tokens until revoked or 401', async () => {
        const state = createMockFetchState();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const attemptedTokens: string[] = [];
        let failStartupAndFirstRetry = true;

        installMattermostFetch(state, {
            onLogout: (_logoutNumber, token) => {
                attemptedTokens.push(token);
                if (token === 'token-1' && failStartupAndFirstRetry) {
                    return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
                }
                if (token === 'token-2' && attemptedTokens.filter(t => t === 'token-2').length === 1) {
                    return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
                }
                if (token === 'token-2') {
                    // Simulate already-expired session on retry -> should stop retrying.
                    state.activeTokens.delete(token);
                    return jsonResponse({ message: 'Expired', status_code: 401 }, { status: 401 });
                }
                state.activeTokens.delete(token);
                state.revokedTokens.add(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 60,
        });
        expect(errorSpy).toHaveBeenCalledWith(
            'Failed to log out from Mattermost after startup credential check.',
            expect.anything(),
        );
        expect(state.activeTokens.has('token-1')).toBe(true);

        // Open a runtime session (token-2); logout fails for both token-1 and token-2.
        await client.withSession(() => client.api.getMe());
        await expect(client.logout()).rejects.toMatchObject({ status_code: 500 });
        expect(state.activeTokens.has('token-1')).toBe(true);
        expect(state.activeTokens.has('token-2')).toBe(true);

        // Retry logout: token-1 succeeds (200) and token-2 returns 401 (considered done).
        failStartupAndFirstRetry = false;
        await client.logout();
        expect(state.revokedTokens.has('token-1')).toBe(true);
        expect(state.activeTokens.size).toBe(0);

        // No tokens remain pending, so logout() is now a no-op.
        const attemptsBefore = attemptedTokens.length;
        await client.logout();
        expect(attemptedTokens.length).toBe(attemptsBefore);
    });

    it('rejects a login response without a Token header at startup and runtime', async () => {
        const state = createMockFetchState();
        installMattermostFetch(state, {
            onLogin: loginNumber => {
                if (loginNumber === 1) {
                    return jsonResponse(
                        { id: 'user-1', username: USERNAME },
                        { status: 200, headers: { 'X-Version-Id': state.serverVersion } },
                    );
                }
                if (loginNumber === 3) {
                    return jsonResponse(
                        { id: 'user-1', username: USERNAME },
                        { status: 200, headers: { 'X-Version-Id': state.serverVersion } },
                    );
                }
                const newToken = `token-${++state.nextTokenId}`;
                state.activeTokens.add(newToken);
                return jsonResponse(
                    { id: 'user-1', username: USERNAME },
                    { status: 200, headers: { Token: newToken, 'X-Version-Id': state.serverVersion } },
                );
            },
        });

        await expect(
            MattermostClient.create({ url: BASE_URL, auth: { username: USERNAME, password: PASSWORD } }),
        ).rejects.toThrow('Mattermost login did not return a session token.');
        expect(state.logoutCount).toBe(0);

        // Startup succeeds on login #2, then runtime login #3 omits Token header.
        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 60,
        });
        await expect(client.withSession(() => client.api.getMe())).rejects.toThrow(
            'Mattermost login did not return a session token.',
        );
        expect(state.logoutCount).toBe(1);

        // Session was NOT marked active, so a subsequent call performs login #4.
        await client.withSession(() => client.api.getMe());
        expect(state.loginCount).toBe(4);
        await client.logout();
        expect(state.activeTokens.size).toBe(0);
    });

    it('releases a session re-opened by a late 401 retry after withSession exits (0s timeout)', async () => {
        const state = createMockFetchState();
        const delayed401Gate = createDeferred<Response>();
        let meCalls = 0;

        installMattermostFetch(state, {
            onRequest: (pathname, token) => {
                if (pathname === '/api/v4/users/me') {
                    meCalls += 1;
                    if (meCalls === 1) {
                        return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
                    }
                    if (meCalls === 2) {
                        return delayed401Gate.promise;
                    }
                }
                if (!state.activeTokens.has(token)) {
                    return jsonResponse({ message: 'Expired', status_code: 401 }, { status: 401 });
                }
                return undefined;
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 0,
        });

        let lateRequestPromise: Promise<unknown> | undefined;
        await expect(
            client.withSession(async () => {
                const failing = client.api.getMe();
                lateRequestPromise = client.api.getMe();
                await failing;
            }),
        ).rejects.toMatchObject({ status_code: 500 });

        // withSession has exited and logged out the initial session.
        expect(state.logoutCount).toBe(2);
        expect(state.activeTokens.size).toBe(0);

        // The sibling request now receives 401, re-logins, retries, and must release the new session immediately.
        delayed401Gate.resolve(jsonResponse({ message: 'Expired', status_code: 401 }, { status: 401 }));
        await lateRequestPromise;

        expect(state.loginCount).toBe(3);
        expect(state.logoutCount).toBe(3);
        expect(state.activeTokens.size).toBe(0);
    });

    it('schedules idle logout for a session re-opened by a late 401 retry (>0s timeout)', async () => {
        vi.useFakeTimers();
        const state = createMockFetchState();
        const delayed401Gate = createDeferred<Response>();
        let fileCalls = 0;

        installMattermostFetch(state, {
            onRequest: (pathname, token) => {
                if (pathname === '/api/v4/users/me') {
                    return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
                }
                if (pathname === '/api/v4/files/aaaaaaaaaaaaaaaaaaaaaaaaaa/info') {
                    fileCalls += 1;
                    if (fileCalls === 1) {
                        return delayed401Gate.promise;
                    }
                }
                if (!state.activeTokens.has(token)) {
                    return jsonResponse({ message: 'Expired', status_code: 401 }, { status: 401 });
                }
                return undefined;
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 10,
        });

        let lateFilePromise: Promise<unknown> | undefined;
        await expect(
            client.withSession(async () => {
                const failing = client.api.getMe();
                lateFilePromise = client.getFileInfo('aaaaaaaaaaaaaaaaaaaaaaaaaa');
                await failing;
            }),
        ).rejects.toMatchObject({ status_code: 500 });

        // Advance past the initial idle logout so the first session is closed.
        await vi.advanceTimersByTimeAsync(10_000);
        expect(state.logoutCount).toBe(2);
        expect(state.activeTokens.size).toBe(0);

        // Late 401 triggers re-login and retry after withSession has exited.
        delayed401Gate.resolve(jsonResponse({ message: 'Expired', status_code: 401 }, { status: 401 }));
        await lateFilePromise;

        expect(state.loginCount).toBe(3);
        expect(state.activeTokens.size).toBe(1);

        // Idle logout must have been scheduled for the newly opened session.
        await vi.advanceTimersByTimeAsync(9_999);
        expect(state.logoutCount).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(state.logoutCount).toBe(3);
        expect(state.activeTokens.size).toBe(0);
    });

    it.each([{ firstToFinish: 'api' as const }, { firstToFinish: 'file' as const }])(
        'keeps shared session open across concurrent late 401 retries until both finish ($firstToFinish finishes first)',
        async ({ firstToFinish }) => {
            const state = createMockFetchState();
            const api401Gate = createDeferred<Response>();
            const file401Gate = createDeferred<Response>();
            const secondRetryGate = createDeferred<Response>();
            const firstRetryDone = createDeferred<void>();
            let meCalls = 0;
            let fileCalls = 0;

            installMattermostFetch(state, {
                onRequest: (pathname, token) => {
                    if (pathname === '/api/v4/users/me') {
                        meCalls += 1;
                        if (meCalls === 1) {
                            return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
                        }
                        if (meCalls === 2) {
                            return api401Gate.promise;
                        }
                        if (firstToFinish === 'file') {
                            return secondRetryGate.promise;
                        }
                    }
                    if (pathname === '/api/v4/files/aaaaaaaaaaaaaaaaaaaaaaaaaa/info') {
                        fileCalls += 1;
                        if (fileCalls === 1) {
                            return file401Gate.promise;
                        }
                        if (firstToFinish === 'api') {
                            return secondRetryGate.promise;
                        }
                    }
                    if (!state.activeTokens.has(token)) {
                        return jsonResponse({ message: 'Expired', status_code: 401 }, { status: 401 });
                    }
                    return undefined;
                },
            });

            const client = await MattermostClient.create({
                url: BASE_URL,
                auth: { username: USERNAME, password: PASSWORD },
                sessionIdleTimeoutSeconds: 0,
            });

            let lateApiPromise!: Promise<{ username: string }>;
            let lateFilePromise!: Promise<{ name: string }>;
            await expect(
                client.withSession(async () => {
                    const failing = client.api.getMe();
                    lateApiPromise = client.api.getMe();
                    lateFilePromise = client.getFileInfo('aaaaaaaaaaaaaaaaaaaaaaaaaa');
                    await failing;
                }),
            ).rejects.toMatchObject({ status_code: 500 });

            expect(state.logoutCount).toBe(2);
            expect(state.activeTokens.size).toBe(0);

            // Both sibling requests receive 401 after withSession exited.
            api401Gate.resolve(jsonResponse({ message: 'Expired', status_code: 401 }, { status: 401 }));
            file401Gate.resolve(jsonResponse({ message: 'Expired', status_code: 401 }, { status: 401 }));

            if (firstToFinish === 'api') {
                await lateApiPromise.then(me => {
                    expect(me.username).toBe(USERNAME);
                    firstRetryDone.resolve();
                });
            } else {
                await lateFilePromise.then(info => {
                    expect(info.name).toBe('doc.txt');
                    firstRetryDone.resolve();
                });
            }
            await firstRetryDone.promise;

            // Both retries share one re-login, and logout must NOT run while the second retry is still in flight.
            expect(state.loginCount).toBe(3);
            expect(state.logoutCount).toBe(2);
            expect(state.activeTokens.size).toBe(1);

            secondRetryGate.resolve(
                firstToFinish === 'api'
                    ? jsonResponse({ id: 'aaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'doc.txt' }, { status: 200 })
                    : jsonResponse({ id: 'user-1', username: USERNAME }, { status: 200 }),
            );

            const [me, file] = await Promise.all([lateApiPromise, lateFilePromise]);
            expect(me.username).toBe(USERNAME);
            expect(file.name).toBe('doc.txt');
            expect(state.loginCount).toBe(3);
            expect(state.logoutCount).toBe(3);
            expect(state.activeTokens.size).toBe(0);
        },
    );

    it('caps background revocation batches, rotates failed tokens, and drains all on explicit logout()', async () => {
        const state = createMockFetchState();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        let failLogout = true;
        let currentCallAttempts: string[] = [];
        const batchSizes: number[] = [];

        installMattermostFetch(state, {
            onLogout: (_logoutNumber, token) => {
                currentCallAttempts.push(token);
                if (failLogout) {
                    return jsonResponse({ message: 'Service unavailable', status_code: 500 }, { status: 500 });
                }
                if (!state.activeTokens.has(token)) {
                    return jsonResponse({ message: 'Expired', status_code: 401 }, { status: 401 });
                }
                state.activeTokens.delete(token);
                state.revokedTokens.add(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 0,
        });

        // Accumulate 7 unrevoked tokens (token-1 from startup + token-2..token-7 from runtime sessions).
        for (let i = 0; i < 6; i += 1) {
            currentCallAttempts = [];
            await client.withSession(() => client.api.getMe());
            expect(currentCallAttempts.length).toBeLessThanOrEqual(5);
        }
        expect(state.activeTokens.size).toBe(7);

        // During an outage, explicit logout() stops after one zero-progress batch of at most 5 requests.
        currentCallAttempts = [];
        await expect(client.logout()).rejects.toMatchObject({ status_code: 500 });
        const firstBatch = [...currentCallAttempts];
        expect(firstBatch).toHaveLength(5);

        // A second logout() rotates failed tokens so all 7 are retried across two calls.
        currentCallAttempts = [];
        await expect(client.logout()).rejects.toMatchObject({ status_code: 500 });
        const secondBatch = [...currentCallAttempts];
        expect(secondBatch).toHaveLength(5);
        const combined = new Set([...firstBatch, ...secondBatch]);
        expect(combined.size).toBe(7);

        // Once the server recovers, a single explicit logout() drains all 7 retained tokens in batches (5 + 2).
        failLogout = false;
        let lastBatchStart = 0;
        currentCallAttempts = [];
        const baseFetch = globalThis.fetch;
        vi.stubGlobal(
            'fetch',
            vi.fn<typeof fetch>(async (input, init) => {
                const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
                if (url.pathname === '/api/v4/users/logout' && currentCallAttempts.length - lastBatchStart === 5) {
                    batchSizes.push(5);
                    lastBatchStart = currentCallAttempts.length;
                }
                return baseFetch(input, init);
            }),
        );

        await client.logout();
        if (currentCallAttempts.length > lastBatchStart) {
            batchSizes.push(currentCallAttempts.length - lastBatchStart);
        }
        expect(batchSizes).toEqual([5, 2]);
        expect(currentCallAttempts).toHaveLength(7);
        expect(state.activeTokens.size).toBe(0);
        expect(state.revokedTokens.size).toBe(7);

        // Queue is now empty, so logout() is a no-op.
        currentCallAttempts = [];
        await client.logout();
        expect(currentCallAttempts).toHaveLength(0);
    });

    it('waits for an in-flight background logout batch and then drains remaining tokens on explicit logout()', async () => {
        const state = createMockFetchState();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        let failLogout = true;
        let backgroundBatchGate: ReturnType<typeof createDeferred<void>> | undefined;
        let gatedRequestsSeen = 0;

        installMattermostFetch(state, {
            onLogout: async (_logoutNumber, token) => {
                if (failLogout) {
                    return jsonResponse({ message: 'Service unavailable', status_code: 500 }, { status: 500 });
                }
                if (backgroundBatchGate !== undefined && gatedRequestsSeen < 5) {
                    gatedRequestsSeen += 1;
                    await backgroundBatchGate.promise;
                }
                state.activeTokens.delete(token);
                state.revokedTokens.add(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 0,
        });

        // Accumulate 6 unrevoked tokens (token-1..token-6).
        for (let i = 0; i < 5; i += 1) {
            await client.withSession(() => client.api.getMe());
        }
        expect(state.activeTokens.size).toBe(6);

        // Server recovers; 7th session triggers a background logout batch of 5 (leaving 2 tokens).
        failLogout = false;
        backgroundBatchGate = createDeferred<void>();
        const runtimeCall = client.withSession(() => client.api.getMe());
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(gatedRequestsSeen).toBe(5);

        // Explicit logout() waits for the in-flight background batch, then drains the remaining 2 tokens.
        const explicitLogout = client.logout();
        backgroundBatchGate.resolve();
        await Promise.all([runtimeCall, explicitLogout]);

        expect(state.activeTokens.size).toBe(0);
        expect(state.revokedTokens.size).toBe(7);
    });

    it('blocks new sessions at 64 pending revocations without evicting, drains all on recovery, and resumes', async () => {
        const state = createMockFetchState();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        let failLogout = true;
        let currentCallAttempts: string[] = [];

        installMattermostFetch(state, {
            onLogout: (_logoutNumber, token) => {
                currentCallAttempts.push(token);
                if (failLogout) {
                    return jsonResponse({ message: 'Service unavailable', status_code: 500 }, { status: 500 });
                }
                state.activeTokens.delete(token);
                state.revokedTokens.add(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 0,
        });

        // Accumulate 64 unrevoked tokens (token-1 from startup + token-2..token-64 from runtime sessions).
        for (let i = 0; i < 63; i += 1) {
            currentCallAttempts = [];
            await client.withSession(() => client.api.getMe());
            expect(currentCallAttempts.length).toBeLessThanOrEqual(5);
        }
        expect(state.loginCount).toBe(64);
        expect(state.activeTokens.size).toBe(64);

        // Attempting a 65th session during the outage tries one bounded revocation batch, does not evict,
        // does not create a 65th login, and throws the backpressure error.
        currentCallAttempts = [];
        await expect(client.withSession(() => client.api.getMe())).rejects.toThrow(
            'Cannot create a new Mattermost session while too many previous sessions are pending logout.',
        );
        expect(currentCallAttempts).toHaveLength(5);
        expect(state.loginCount).toBe(64);
        expect(state.activeTokens.size).toBe(64);

        // Once the server recovers, a single explicit logout() revokes all 64 tokens.
        failLogout = false;
        currentCallAttempts = [];
        await client.logout();
        expect(currentCallAttempts).toHaveLength(64);
        expect(state.activeTokens.size).toBe(0);
        expect(state.revokedTokens.size).toBe(64);

        // Subsequent sessions succeed again and clean up properly.
        await client.withSession(() => client.api.getMe());
        expect(state.loginCount).toBe(65);
        expect(state.activeTokens.size).toBe(0);
    });

    it('self-heals at the 64-token backpressure cap once the server recovers', async () => {
        const state = createMockFetchState();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        let failLogout = true;
        let currentCallAttempts: string[] = [];

        installMattermostFetch(state, {
            onLogout: (_logoutNumber, token) => {
                currentCallAttempts.push(token);
                if (failLogout) {
                    return jsonResponse({ message: 'Service unavailable', status_code: 500 }, { status: 500 });
                }
                state.activeTokens.delete(token);
                state.revokedTokens.add(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 0,
        });

        for (let i = 0; i < 63; i += 1) {
            await client.withSession(() => client.api.getMe());
        }
        expect(state.activeTokens.size).toBe(64);

        // Server recovers without calling explicit logout(): next withSession() revokes a batch of 5,
        // freeing room to log in and complete the call.
        failLogout = false;
        currentCallAttempts = [];
        await client.withSession(() => client.api.getMe());
        expect(state.loginCount).toBe(65);
        expect(currentCallAttempts).toHaveLength(10); // 5 in ensureSession recovery + 5 on idle release
        expect(state.revokedTokens.size).toBe(10);
        expect(state.activeTokens.size).toBe(55);

        await client.logout();
        expect(state.activeTokens.size).toBe(0);
        expect(state.revokedTokens.size).toBe(65);
    });

    it.each([200, 401])('cancels logout response body for status %i before resolving', async status => {
        const state = createMockFetchState();
        const cancelGate = createDeferred<void>();
        const cancelSpy = vi.fn(() => cancelGate.promise);
        const body = new ReadableStream<Uint8Array>({
            start() {
                // Keep stream open until explicitly cancelled.
            },
            cancel: cancelSpy,
        });

        installMattermostFetch(state, {
            onLogout: (logoutNumber, token) => {
                if (logoutNumber === 2) {
                    return new Response(body, { status });
                }
                state.activeTokens.delete(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 60,
        });

        await client.withSession(() => client.api.getMe());
        let resolved = false;
        const logoutPromise = client.logout().then(() => {
            resolved = true;
        });
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(cancelSpy).toHaveBeenCalledOnce();
        expect(resolved).toBe(false);

        cancelGate.resolve();
        await logoutPromise;
        expect(resolved).toBe(true);
    });

    it.each([200, 401])('times out logout when status %i response body cancel stalls', async status => {
        const state = createMockFetchState();
        const cancelSpy = vi.fn(() => new Promise<void>(() => undefined));
        const body = new ReadableStream<Uint8Array>({
            start() {
                // Keep stream open until explicitly cancelled.
            },
            cancel: cancelSpy,
        });

        installMattermostFetch(state, {
            onLogout: (logoutNumber, token) => {
                if (logoutNumber === 2) {
                    return new Response(body, { status });
                }
                state.activeTokens.delete(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 60,
            logoutTimeoutMs: 30,
        });

        await client.withSession(() => client.api.getMe());
        await expect(client.logout()).rejects.toThrow('Mattermost logout timed out.');
        expect(cancelSpy).toHaveBeenCalledOnce();
    });
});
