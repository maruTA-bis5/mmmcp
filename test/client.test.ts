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

function issueToken(state: MockFetchState): string {
    const newToken = `token-${++state.nextTokenId}`;
    state.activeTokens.add(newToken);
    return newToken;
}

function loginSuccessResponse(state: MockFetchState, token = issueToken(state)): Response {
    return jsonResponse(
        { id: 'user-1', username: USERNAME },
        {
            status: 200,
            headers: {
                Token: token,
                'X-Version-Id': state.serverVersion,
            },
        },
    );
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
            return loginSuccessResponse(state);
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
            onLogin: loginNumber => (loginNumber === 2 ? loginGate.promise : loginSuccessResponse(state)),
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

        loginGate.resolve(loginSuccessResponse(state));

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
                return loginSuccessResponse(state);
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
            onLogin: loginNumber => (loginNumber === 3 ? reloginGate.promise : loginSuccessResponse(state)),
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

            reloginGate.resolve(loginSuccessResponse(state));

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
                return loginSuccessResponse(state2);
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
            onLogin: loginNumber => (loginNumber === 2 ? loginGate.promise : loginSuccessResponse(state)),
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

        loginGate.resolve(loginSuccessResponse(state));

        await logoutPromise;
        await opPromise;
        expect(state.logoutCount).toBe(2);
        expect(state.activeTokens.size).toBe(0);
    });

    it('swallows and logs idle logout errors, retries after another idle interval, and succeeds on recovery', async () => {
        vi.useFakeTimers();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const state = createMockFetchState();

        installMattermostFetch(state, {
            onLogout: (logoutNumber, token) => {
                if (logoutNumber === 2) {
                    return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
                }
                state.activeTokens.delete(token);
                state.revokedTokens.add(token);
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
        expect(state.activeTokens.has('token-2')).toBe(true);
        expect(errorSpy).toHaveBeenCalledWith(
            'Failed to log out from Mattermost after idle timeout.',
            expect.anything(),
        );

        // Retries after another full idle interval and revokes the single retained session.
        await vi.advanceTimersByTimeAsync(4_999);
        expect(state.logoutCount).toBe(2);

        await vi.advanceTimersByTimeAsync(1);
        expect(state.logoutCount).toBe(3);
        expect(state.activeTokens.size).toBe(0);
        expect(state.revokedTokens.has('token-2')).toBe(true);
    });

    it('does not reschedule idle logout retry if a tool starts or explicit logout() runs while failing', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        // Case 1: New tool starts while idle logout is failing
        const state1 = createMockFetchState();
        const logoutGate1 = createDeferred<Response>();
        const toolGate = createDeferred<void>();

        installMattermostFetch(state1, {
            onLogout: (logoutNumber, token) => {
                if (logoutNumber === 2) {
                    return logoutGate1.promise;
                }
                state1.activeTokens.delete(token);
                state1.revokedTokens.add(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const client1 = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 5,
        });

        await client1.withSession(() => client1.api.getMe());
        await vi.advanceTimersByTimeAsync(5_000);
        expect(state1.logoutCount).toBe(2);

        const ongoingTool = client1.withSession(async () => {
            await toolGate.promise;
            return client1.api.getMe();
        });
        await vi.advanceTimersByTimeAsync(0);

        logoutGate1.resolve(jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 }));
        await vi.advanceTimersByTimeAsync(10_000);
        // Must not fire another idle logout while ongoingTool is still active.
        expect(state1.logoutCount).toBe(2);

        toolGate.resolve();
        await ongoingTool;
        expect(state1.loginCount).toBe(2); // reused token-2

        // Once the tool finishes, a fresh idle interval logs out token-2.
        await vi.advanceTimersByTimeAsync(5_000);
        expect(state1.logoutCount).toBe(3);
        expect(state1.activeTokens.size).toBe(0);

        // Case 2: Explicit logout() runs while idle logout is failing
        const state2 = createMockFetchState();
        const logoutGate2 = createDeferred<Response>();

        installMattermostFetch(state2, {
            onLogout: (logoutNumber, token) => {
                if (logoutNumber === 2) {
                    return logoutGate2.promise;
                }
                if (logoutNumber === 3) {
                    return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
                }
                state2.activeTokens.delete(token);
                state2.revokedTokens.add(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const client2 = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 5,
        });

        await client2.withSession(() => client2.api.getMe());
        await vi.advanceTimersByTimeAsync(5_000);
        expect(state2.logoutCount).toBe(2);

        const explicitLogoutPromise = client2.logout();
        logoutGate2.resolve(jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 }));
        await expect(explicitLogoutPromise).rejects.toMatchObject({ status_code: 500 });
        // Explicit logout retried once (logout #3) after joining failing idle logout #2.
        expect(state2.logoutCount).toBe(3);

        await vi.advanceTimersByTimeAsync(15_000);
        // Must not reschedule the idle timer after explicit logout() incremented logoutEpoch.
        expect(state2.logoutCount).toBe(3);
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

    it('times out stalled logout, aborts the request, retains the single session, and revokes it on the next call', async () => {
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

        // Subsequent tool call reuses token-2 without opening a third session, then revokes token-2 on exit.
        await client.withSession(() => client.api.getMe());
        expect(state.loginCount).toBe(2);
        expect(state.activeTokens.size).toBe(0);
        expect(state.revokedTokens.has('token-2')).toBe(true);

        // Once revoked, further logout() is a no-op.
        const logoutCountAfter = state.logoutCount;
        await client.logout();
        expect(state.logoutCount).toBe(logoutCountAfter);
    });

    it('retains startup session on non-401 logout failure, schedules idle logout when > 0, and reuses it', async () => {
        vi.useFakeTimers();
        const state = createMockFetchState();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        let failLogout = true;

        installMattermostFetch(state, {
            onLogout: (_logoutNumber, token) => {
                if (failLogout) {
                    return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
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
            sessionIdleTimeoutSeconds: 10,
        });
        expect(errorSpy).toHaveBeenCalledWith(
            'Failed to log out from Mattermost after startup credential check.',
            expect.anything(),
        );
        expect(state.loginCount).toBe(1);
        expect(state.logoutCount).toBe(1);
        expect(state.activeTokens.has('token-1')).toBe(true);

        // First withSession reuses token-1 without calling login a second time.
        await client.withSession(() => client.api.getMe());
        expect(state.loginCount).toBe(1);
        expect(state.activeTokens.size).toBe(1);

        // When logout still fails on explicit logout(), token-1 remains retained.
        await expect(client.logout()).rejects.toMatchObject({ status_code: 500 });
        expect(state.activeTokens.has('token-1')).toBe(true);

        // Once the server recovers, logout() revokes token-1 cleanly and subsequent logout() is a no-op.
        failLogout = false;
        await client.logout();
        expect(state.activeTokens.size).toBe(0);
        expect(state.revokedTokens.has('token-1')).toBe(true);

        const logoutCountAfter = state.logoutCount;
        await client.logout();
        expect(state.logoutCount).toBe(logoutCountAfter);

        // Verify idle logout timer is scheduled directly from create() even if no tool is ever called.
        const state2 = createMockFetchState();
        let failStartupOnly = true;
        installMattermostFetch(state2, {
            onLogout: (_logoutNumber, token) => {
                if (failStartupOnly) {
                    failStartupOnly = false;
                    return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
                }
                state2.activeTokens.delete(token);
                state2.revokedTokens.add(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 10,
        });
        expect(state2.logoutCount).toBe(1);
        expect(state2.activeTokens.has('token-1')).toBe(true);

        await vi.advanceTimersByTimeAsync(9_999);
        expect(state2.logoutCount).toBe(1);

        await vi.advanceTimersByTimeAsync(1);
        expect(state2.logoutCount).toBe(2);
        expect(state2.activeTokens.size).toBe(0);
        expect(state2.revokedTokens.has('token-1')).toBe(true);

        // Verify idle logout timer is NOT scheduled when sessionIdleTimeoutSeconds is 0.
        const state3 = createMockFetchState();
        installMattermostFetch(state3, {
            onLogout: () => jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 }),
        });

        await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 0,
        });
        expect(state3.logoutCount).toBe(1);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(state3.logoutCount).toBe(1);
    });

    it('rejects a login response without a Token header at startup and runtime', async () => {
        const state = createMockFetchState();
        installMattermostFetch(state, {
            onLogin: loginNumber => {
                if (loginNumber === 1 || loginNumber === 3) {
                    return jsonResponse(
                        { id: 'user-1', username: USERNAME },
                        { status: 200, headers: { 'X-Version-Id': state.serverVersion } },
                    );
                }
                return loginSuccessResponse(state);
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

    it('reuses the single active session across a sustained logout outage and revokes it on recovery', async () => {
        const state = createMockFetchState();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        let failLogout = true;

        installMattermostFetch(state, {
            onLogout: (_logoutNumber, token) => {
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
        expect(state.loginCount).toBe(1);
        expect(state.activeTokens.size).toBe(1);

        // Repeated tool calls during a sustained outage reuse token-1 without opening additional sessions.
        for (let i = 0; i < 5; i += 1) {
            await client.withSession(() => client.api.getMe());
            expect(state.loginCount).toBe(1);
            expect(state.activeTokens.size).toBe(1);
        }

        // Once the server recovers, the next call's exit revokes the single active session cleanly.
        failLogout = false;
        await client.withSession(() => client.api.getMe());
        expect(state.loginCount).toBe(1);
        expect(state.activeTokens.size).toBe(0);
        expect(state.revokedTokens.has('token-1')).toBe(true);

        // Further logout() is a no-op.
        const logoutCountAfter = state.logoutCount;
        await client.logout();
        expect(state.logoutCount).toBe(logoutCountAfter);
    });

    it('recovers via single 401 re-login if a timed-out logout actually revoked the session server-side', async () => {
        const state = createMockFetchState();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        installMattermostFetch(state, {
            onLogout: (logoutNumber, token) => {
                if (logoutNumber === 2) {
                    // Server actually revokes the token before stalling the response.
                    state.activeTokens.delete(token);
                    state.revokedTokens.add(token);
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

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 0,
            logoutTimeoutMs: 30,
        });

        // First call opens token-2; logout times out locally while the server already revoked token-2.
        await client.withSession(() => client.api.getMe());
        expect(state.loginCount).toBe(2);
        expect(state.revokedTokens.has('token-2')).toBe(true);
        expect(state.activeTokens.size).toBe(0);

        // Next call reuses retained token-2, hits 401, transparently re-logs in once as token-3, and revokes it on exit.
        await client.withSession(async () => {
            const me = await client.api.getMe();
            expect(me.username).toBe(USERNAME);
        });
        expect(state.loginCount).toBe(3);
        expect(state.activeTokens.size).toBe(0);
        expect(state.revokedTokens.has('token-3')).toBe(true);
    });

    it('clears startup token when startup logout returns 401 instead of retaining it', async () => {
        const state = createMockFetchState();
        installMattermostFetch(state, {
            onLogout: (logoutNumber, token) => {
                if (logoutNumber === 1) {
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
        expect(state.loginCount).toBe(1);
        expect(state.logoutCount).toBe(1);

        // Since startup 401 cleared token-1, the next tool call performs a fresh login (login #2).
        await client.withSession(() => client.api.getMe());
        expect(state.loginCount).toBe(2);
        await client.logout();
        expect(state.activeTokens.size).toBe(0);
    });

    it('clears retained session when runtime logout retry returns 401', async () => {
        const state = createMockFetchState();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        installMattermostFetch(state, {
            onLogout: (logoutNumber, token) => {
                if (logoutNumber === 2) {
                    return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
                }
                state.activeTokens.delete(token);
                return jsonResponse({ message: 'Expired', status_code: 401 }, { status: 401 });
            },
        });

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 60,
        });

        await client.withSession(() => client.api.getMe());
        await expect(client.logout()).rejects.toMatchObject({ status_code: 500 });
        expect(state.activeTokens.has('token-2')).toBe(true);

        // Retry gets 401 -> treated as already revoked and cleared cleanly.
        await client.logout();
        expect(state.activeTokens.size).toBe(0);

        const logoutCountAfter = state.logoutCount;
        await client.logout();
        expect(state.logoutCount).toBe(logoutCountAfter);
    });

    it('does not trigger a spurious logout or reschedule an idle timer when a stale-epoch withSession exits behind a failing explicit logout()', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        // Case 1: sessionIdleTimeoutSeconds === 0
        const stateZero = createMockFetchState();
        const logoutGateZero = createDeferred<Response>();

        installMattermostFetch(stateZero, {
            onLogout: (logoutNumber, token) => {
                if (logoutNumber === 2) {
                    return logoutGateZero.promise;
                }
                if (logoutNumber === 3) {
                    return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
                }
                stateZero.activeTokens.delete(token);
                stateZero.revokedTokens.add(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const clientZero = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 0,
        });

        // op1 finishes its request and stalls inside logout #2 (still at epoch 0).
        const op1Zero = clientZero.withSession(() => clientZero.api.getMe());
        await vi.advanceTimersByTimeAsync(0);
        expect(stateZero.logoutCount).toBe(2);

        // staleWaiter captures epoch 0 and waits behind the in-flight logout #2.
        const staleWaiterZero = clientZero.withSession(() => clientZero.api.getMe());
        const staleWaiterAssertionZero = expect(staleWaiterZero).rejects.toThrow('Mattermost session was closed.');
        await vi.advanceTimersByTimeAsync(0);

        // Explicit logout() bumps epoch to 1 and joins the in-flight logout #2.
        const explicitLogoutZero = clientZero.logout();
        await vi.advanceTimersByTimeAsync(0);
        expect(stateZero.logoutCount).toBe(2);

        logoutGateZero.resolve(jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 }));
        await op1Zero;
        await expect(explicitLogoutZero).rejects.toMatchObject({ status_code: 500 });
        await staleWaiterAssertionZero;

        // Explicit logout retried once (logout #3); staleWaiter's finally must NOT fire a spurious logout #4.
        expect(stateZero.logoutCount).toBe(3);
        expect(stateZero.activeTokens.has('token-2')).toBe(true);

        // Case 2: sessionIdleTimeoutSeconds > 0
        const stateIdle = createMockFetchState();
        const logoutGateIdle = createDeferred<Response>();

        installMattermostFetch(stateIdle, {
            onLogout: (logoutNumber, token) => {
                if (logoutNumber === 2) {
                    return logoutGateIdle.promise;
                }
                if (logoutNumber === 3) {
                    return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
                }
                stateIdle.activeTokens.delete(token);
                stateIdle.revokedTokens.add(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const clientIdle = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 5,
        });

        await clientIdle.withSession(() => clientIdle.api.getMe());
        // Fire the idle logout timer (logout #2) and keep it in flight at epoch 0.
        await vi.advanceTimersByTimeAsync(5_000);
        expect(stateIdle.logoutCount).toBe(2);

        // staleWaiter captures epoch 0 and waits behind the in-flight idle logout #2.
        const staleWaiterIdle = clientIdle.withSession(() => clientIdle.api.getMe());
        const staleWaiterAssertionIdle = expect(staleWaiterIdle).rejects.toThrow('Mattermost session was closed.');
        await vi.advanceTimersByTimeAsync(0);

        // Explicit logout() bumps epoch to 1 and joins the in-flight logout #2.
        const explicitLogoutIdle = clientIdle.logout();
        await vi.advanceTimersByTimeAsync(0);
        expect(stateIdle.logoutCount).toBe(2);

        logoutGateIdle.resolve(jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 }));
        await expect(explicitLogoutIdle).rejects.toMatchObject({ status_code: 500 });
        await staleWaiterAssertionIdle;

        // Explicit logout retried once (logout #3); staleWaiter's finally must NOT have resurrected an idle retry timer.
        await vi.advanceTimersByTimeAsync(15_000);
        expect(stateIdle.logoutCount).toBe(3);
        expect(stateIdle.activeTokens.has('token-2')).toBe(true);
    });

    it('releases epoch-1 session immediately when sessionIdleTimeoutSeconds is 0 even while an epoch-0 operation is still pending', async () => {
        const state = createMockFetchState();
        installMattermostFetch(state);

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 0,
        });
        expect(state.loginCount).toBe(1);
        expect(state.logoutCount).toBe(1);

        const opAStarted = createDeferred<void>();
        const opAGate = createDeferred<void>();

        const opA = client.withSession(async () => {
            opAStarted.resolve();
            await opAGate.promise;
            return 'a';
        });
        await opAStarted.promise;
        expect(state.loginCount).toBe(2);
        expect(state.activeTokens.has('token-2')).toBe(true);

        // Explicit logout advances epoch 0 -> 1 and revokes token-2 while opA is still pending.
        await client.logout();
        expect(state.logoutCount).toBe(2);
        expect(state.activeTokens.size).toBe(0);

        // opB runs and completes in epoch 1 before opA resolves -> must log out immediately.
        await client.withSession(() => client.api.getMe());
        expect(state.loginCount).toBe(3);
        expect(state.logoutCount).toBe(3);
        expect(state.activeTokens.size).toBe(0);

        // When stale opA finishes later, it must not trigger any spurious logout.
        opAGate.resolve();
        await expect(opA).resolves.toBe('a');
        expect(state.logoutCount).toBe(3);
        expect(state.activeTokens.size).toBe(0);
    });

    it('schedules and fires idle logout for epoch-1 session even while an epoch-0 operation is still pending', async () => {
        vi.useFakeTimers();
        const state = createMockFetchState();
        installMattermostFetch(state);

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 5,
        });
        expect(state.loginCount).toBe(1);
        expect(state.logoutCount).toBe(1);

        const opAStarted = createDeferred<void>();
        const opAGate = createDeferred<void>();

        const opA = client.withSession(async () => {
            opAStarted.resolve();
            await opAGate.promise;
            return 'a';
        });
        await opAStarted.promise;
        expect(state.loginCount).toBe(2);
        expect(state.activeTokens.has('token-2')).toBe(true);

        // Explicit logout advances epoch 0 -> 1 and revokes token-2 while opA is still pending.
        await client.logout();
        expect(state.logoutCount).toBe(2);
        expect(state.activeTokens.size).toBe(0);

        // opB runs and completes in epoch 1 before opA resolves -> must schedule idle logout.
        await client.withSession(() => client.api.getMe());
        expect(state.loginCount).toBe(3);
        expect(state.logoutCount).toBe(2);
        expect(state.activeTokens.has('token-3')).toBe(true);

        // Idle timer expires and revokes token-3 even though opA is still pending.
        await vi.advanceTimersByTimeAsync(4_999);
        expect(state.logoutCount).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(state.logoutCount).toBe(3);
        expect(state.activeTokens.size).toBe(0);

        // When stale opA finishes later, it must not trigger any spurious logout.
        opAGate.resolve();
        await expect(opA).resolves.toBe('a');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(state.logoutCount).toBe(3);
        expect(state.activeTokens.size).toBe(0);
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

    it('retries once when explicit logout() joins an in-flight idle logout that fails with 500', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        // Case 1: retry succeeds and revokes the session cleanly.
        const stateRecover = createMockFetchState();
        const idleLogoutGateRecover = createDeferred<Response>();

        installMattermostFetch(stateRecover, {
            onLogout: (logoutNumber, token) => {
                if (logoutNumber === 2) {
                    return idleLogoutGateRecover.promise;
                }
                stateRecover.activeTokens.delete(token);
                stateRecover.revokedTokens.add(token);
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const clientRecover = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 5,
        });

        await clientRecover.withSession(() => clientRecover.api.getMe());
        await vi.advanceTimersByTimeAsync(5_000);
        expect(stateRecover.logoutCount).toBe(2);

        const explicitLogout1 = clientRecover.logout();
        const explicitLogout2 = clientRecover.logout();
        idleLogoutGateRecover.resolve(jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 }));
        await Promise.all([explicitLogout1, explicitLogout2]);

        // Both concurrent explicit logout() callers share a single retry (logout #3).
        expect(stateRecover.logoutCount).toBe(3);
        expect(stateRecover.activeTokens.size).toBe(0);
        expect(stateRecover.revokedTokens.has('token-2')).toBe(true);

        // Case 2: retry also fails with 500 -> rejects cleanly without looping.
        const stateFail = createMockFetchState();
        const idleLogoutGateFail = createDeferred<Response>();

        installMattermostFetch(stateFail, {
            onLogout: (logoutNumber, token) => {
                if (logoutNumber === 1) {
                    stateFail.activeTokens.delete(token);
                    stateFail.revokedTokens.add(token);
                    return jsonResponse({ status: 'OK' }, { status: 200 });
                }
                if (logoutNumber === 2) {
                    return idleLogoutGateFail.promise;
                }
                return jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 });
            },
        });

        const clientFail = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 5,
        });

        await clientFail.withSession(() => clientFail.api.getMe());
        await vi.advanceTimersByTimeAsync(5_000);
        expect(stateFail.logoutCount).toBe(2);

        const failingLogout = clientFail.logout();
        idleLogoutGateFail.resolve(jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 }));
        await expect(failingLogout).rejects.toMatchObject({ status_code: 500 });
        expect(stateFail.logoutCount).toBe(3);
        expect(stateFail.activeTokens.has('token-2')).toBe(true);
    });

    it('bounds logout request timeout to the caller-supplied customTimeoutMs', async () => {
        const state = createMockFetchState();
        let aborted = false;

        installMattermostFetch(state, {
            onLogout: logoutNumber => {
                if (logoutNumber === 2) {
                    return new Promise<Response>(() => undefined);
                }
                return jsonResponse({ status: 'OK' }, { status: 200 });
            },
        });

        const baseFetch = globalThis.fetch;
        vi.stubGlobal(
            'fetch',
            vi.fn<typeof fetch>(async (input, init) => {
                const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
                if (url.pathname === '/api/v4/users/logout' && state.logoutCount + 1 === 2) {
                    init?.signal?.addEventListener('abort', () => {
                        aborted = true;
                    });
                }
                return baseFetch(input, init);
            }),
        );

        const client = await MattermostClient.create({
            url: BASE_URL,
            auth: { username: USERNAME, password: PASSWORD },
            sessionIdleTimeoutSeconds: 60,
            logoutTimeoutMs: 5_000,
        });

        await client.withSession(() => client.api.getMe());
        const startedAt = Date.now();
        await expect(client.logout(30)).rejects.toThrow('Mattermost logout timed out.');
        const elapsedMs = Date.now() - startedAt;

        expect(aborted).toBe(true);
        expect(elapsedMs).toBeLessThan(1_000);
    });

    it('skips logout retry when customTimeoutMs budget expires during an in-flight idle logout', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const state = createMockFetchState();
        const idleLogoutGate = createDeferred<Response>();

        installMattermostFetch(state, {
            onLogout: logoutNumber => {
                if (logoutNumber === 2) {
                    return idleLogoutGate.promise;
                }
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

        const logoutPromise = client.logout(20);
        const assertion = expect(logoutPromise).rejects.toThrow('Mattermost logout timed out.');
        await vi.advanceTimersByTimeAsync(25);
        idleLogoutGate.resolve(jsonResponse({ message: 'Internal error', status_code: 500 }, { status: 500 }));
        await assertion;

        // Budget was already spent during logout #2, so retry #3 must not start.
        expect(state.logoutCount).toBe(2);
        expect(state.activeTokens.has('token-2')).toBe(true);
    });
});
