import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

import {
    createShutdownController,
    type ShutdownClient,
    type ShutdownProcessTarget,
    type ShutdownStdinTarget,
} from '../src/shutdown.js';

function createDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function createHarness(options?: {
    logout?: () => Promise<void>;
    close?: () => Promise<void>;
    logoutTimeoutMs?: number;
    getClient?: () => ShutdownClient | undefined;
    waitForClient?: () => Promise<ShutdownClient | undefined>;
}) {
    const processEmitter = new EventEmitter();
    const stdinEmitter = new EventEmitter();
    const exit = vi.fn<(code: number) => void>();
    const onError = vi.fn<(message: string, error: unknown) => void>();
    const logout = vi.fn(options?.logout ?? (async () => undefined));
    const close = vi.fn(options?.close ?? (async () => undefined));

    const processTarget: ShutdownProcessTarget = {
        on: (event, listener) => processEmitter.on(event, listener),
        off: (event, listener) => processEmitter.off(event, listener),
        exit,
    };
    const stdin: ShutdownStdinTarget = {
        on: (event, listener) => stdinEmitter.on(event, listener),
        off: (event, listener) => stdinEmitter.off(event, listener),
    };

    const controller = createShutdownController({
        client: options?.getClient || options?.waitForClient ? undefined : { logout },
        getClient: options?.getClient,
        waitForClient: options?.waitForClient,
        getHandle: () => ({ close }),
        logoutTimeoutMs: options?.logoutTimeoutMs ?? 100,
        stdin,
        processTarget,
        onError,
    });

    return {
        controller,
        processEmitter,
        stdinEmitter,
        exit,
        onError,
        logout,
        close,
    };
}

async function flushMicrotasks(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 10));
}

describe('createShutdownController', () => {
    it.each([
        { event: 'SIGINT', expectedCode: 130 },
        { event: 'SIGTERM', expectedCode: 143 },
        { event: 'SIGHUP', expectedCode: 129 },
    ])('handles $event and exits with code $expectedCode', async ({ event, expectedCode }) => {
        const harness = createHarness();
        harness.controller.install();

        harness.processEmitter.emit(event);
        await flushMicrotasks();

        expect(harness.close).toHaveBeenCalledOnce();
        expect(harness.logout).toHaveBeenCalledOnce();
        expect(harness.exit).toHaveBeenCalledWith(expectedCode);
    });

    it.each(['end', 'close'])('handles stdin %s and exits with code 0', async event => {
        const harness = createHarness();
        harness.controller.install();

        harness.stdinEmitter.emit(event);
        await flushMicrotasks();

        expect(harness.close).toHaveBeenCalledOnce();
        expect(harness.logout).toHaveBeenCalledOnce();
        expect(harness.exit).toHaveBeenCalledWith(0);
    });

    it.each([
        { event: 'uncaughtException', payload: new Error('boom'), expectedMessage: 'Uncaught exception.' },
        { event: 'unhandledRejection', payload: new Error('reject'), expectedMessage: 'Unhandled promise rejection.' },
    ])('handles $event, logs error, and exits with code 1', async ({ event, payload, expectedMessage }) => {
        const harness = createHarness();
        harness.controller.install();

        harness.processEmitter.emit(event, payload);
        await flushMicrotasks();

        expect(harness.onError).toHaveBeenCalledWith(expectedMessage, payload);
        expect(harness.close).toHaveBeenCalledOnce();
        expect(harness.logout).toHaveBeenCalledOnce();
        expect(harness.exit).toHaveBeenCalledWith(1);
    });

    it('deduplicates concurrent and duplicate shutdown triggers', async () => {
        const harness = createHarness();
        harness.controller.install();

        const p1 = harness.controller.shutdown(0);
        const p2 = harness.controller.shutdown(143);
        harness.stdinEmitter.emit('end');
        harness.stdinEmitter.emit('close');
        harness.processEmitter.emit('SIGTERM');

        await Promise.all([p1, p2]);

        expect(harness.close).toHaveBeenCalledOnce();
        expect(harness.logout).toHaveBeenCalledOnce();
        expect(harness.exit).toHaveBeenCalledTimes(1);
        expect(harness.exit).toHaveBeenCalledWith(0);
    });

    it('times out hanging logout and still exits', async () => {
        const harness = createHarness({
            logout: () => new Promise<void>(() => undefined),
            logoutTimeoutMs: 20,
        });
        harness.controller.install();

        await harness.controller.shutdown(143);

        expect(harness.onError).toHaveBeenCalledWith(
            'Failed to log out from Mattermost.',
            expect.objectContaining({ message: 'Mattermost logout timed out.' }),
        );
        expect(harness.exit).toHaveBeenCalledWith(143);
    });

    it('continues shutdown when handle.close() or client.logout() rejects', async () => {
        const harness = createHarness({
            close: async () => {
                throw new Error('close failed');
            },
            logout: async () => {
                throw new Error('logout failed');
            },
        });
        harness.controller.install();

        await harness.controller.shutdown(0);

        expect(harness.onError).toHaveBeenCalledWith('Failed to close MCP server.', expect.any(Error));
        expect(harness.onError).toHaveBeenCalledWith('Failed to log out from Mattermost.', expect.any(Error));
        expect(harness.exit).toHaveBeenCalledWith(0);
    });

    it('detaches all listeners on dispose()', () => {
        const harness = createHarness();
        harness.controller.install();

        expect(harness.processEmitter.listenerCount('SIGINT')).toBe(1);
        expect(harness.processEmitter.listenerCount('SIGTERM')).toBe(1);
        expect(harness.processEmitter.listenerCount('SIGHUP')).toBe(1);
        expect(harness.processEmitter.listenerCount('uncaughtException')).toBe(1);
        expect(harness.processEmitter.listenerCount('unhandledRejection')).toBe(1);
        expect(harness.stdinEmitter.listenerCount('end')).toBe(1);
        expect(harness.stdinEmitter.listenerCount('close')).toBe(1);
        expect(harness.stdinEmitter.listenerCount('readable')).toBe(1);

        harness.controller.dispose();

        expect(harness.processEmitter.listenerCount('SIGINT')).toBe(0);
        expect(harness.processEmitter.listenerCount('SIGTERM')).toBe(0);
        expect(harness.processEmitter.listenerCount('SIGHUP')).toBe(0);
        expect(harness.processEmitter.listenerCount('uncaughtException')).toBe(0);
        expect(harness.processEmitter.listenerCount('unhandledRejection')).toBe(0);
        expect(harness.stdinEmitter.listenerCount('end')).toBe(0);
        expect(harness.stdinEmitter.listenerCount('close')).toBe(0);
        expect(harness.stdinEmitter.listenerCount('readable')).toBe(0);
    });

    it('keeps listeners installed during cleanup so a second signal routes to the same shutdown, then disposes', async () => {
        const logoutGate = createDeferred<void>();
        const harness = createHarness({
            logout: () => logoutGate.promise,
            logoutTimeoutMs: 500,
        });
        harness.controller.install();

        harness.processEmitter.emit('SIGINT');
        await flushMicrotasks();

        // Listeners must still be installed while logout cleanup is running.
        expect(harness.controller.isShuttingDown()).toBe(true);
        expect(harness.processEmitter.listenerCount('SIGINT')).toBe(1);
        expect(harness.processEmitter.listenerCount('SIGTERM')).toBe(1);
        expect(harness.exit).not.toHaveBeenCalled();

        // A second signal during cleanup must be absorbed by the same shutdownPromise.
        harness.processEmitter.emit('SIGTERM');
        await flushMicrotasks();
        expect(harness.close).toHaveBeenCalledOnce();
        expect(harness.logout).toHaveBeenCalledOnce();
        expect(harness.exit).not.toHaveBeenCalled();

        logoutGate.resolve();
        await flushMicrotasks();

        expect(harness.processEmitter.listenerCount('SIGINT')).toBe(0);
        expect(harness.processEmitter.listenerCount('SIGTERM')).toBe(0);
        expect(harness.processEmitter.listenerCount('SIGHUP')).toBe(0);
        expect(harness.processEmitter.listenerCount('uncaughtException')).toBe(0);
        expect(harness.processEmitter.listenerCount('unhandledRejection')).toBe(0);
        expect(harness.stdinEmitter.listenerCount('end')).toBe(0);
        expect(harness.stdinEmitter.listenerCount('close')).toBe(0);
        expect(harness.stdinEmitter.listenerCount('readable')).toBe(0);
        expect(harness.exit).toHaveBeenCalledTimes(1);
        expect(harness.exit).toHaveBeenCalledWith(130);
    });

    it('waits for pending client startup during shutdown and logs it out', async () => {
        const startupGate = createDeferred<ShutdownClient>();
        const startupLogout = vi.fn(async () => undefined);
        let client: ShutdownClient | undefined;
        const harness = createHarness({
            getClient: () => client,
            waitForClient: () => startupGate.promise,
            logoutTimeoutMs: 500,
        });
        harness.controller.install();

        expect(harness.controller.isShuttingDown()).toBe(false);
        const shutdownPromise = harness.controller.shutdown(143);
        expect(harness.controller.isShuttingDown()).toBe(true);

        await flushMicrotasks();
        expect(startupLogout).not.toHaveBeenCalled();
        expect(harness.exit).not.toHaveBeenCalled();

        client = { logout: startupLogout };
        startupGate.resolve(client);
        await shutdownPromise;

        expect(startupLogout).toHaveBeenCalledOnce();
        expect(harness.exit).toHaveBeenCalledWith(143);
    });

    it('handles waitForClient rejection and timeout cleanly without skipping exit', async () => {
        const failingHarness = createHarness({
            getClient: () => undefined,
            waitForClient: async () => {
                throw new Error('startup failed');
            },
            logoutTimeoutMs: 100,
        });
        failingHarness.controller.install();
        await failingHarness.controller.shutdown(143);
        expect(failingHarness.onError).toHaveBeenCalledWith(
            'Failed to finish Mattermost client startup before shutdown.',
            expect.objectContaining({ message: 'startup failed' }),
        );
        expect(failingHarness.exit).toHaveBeenCalledWith(143);

        const timeoutHarness = createHarness({
            getClient: () => undefined,
            waitForClient: () => new Promise<ShutdownClient>(() => undefined),
            logoutTimeoutMs: 20,
        });
        timeoutHarness.controller.install();
        await timeoutHarness.controller.shutdown(143);
        expect(timeoutHarness.onError).toHaveBeenCalledWith(
            'Failed to finish Mattermost client startup before shutdown.',
            expect.objectContaining({ message: 'Mattermost client startup timed out.' }),
        );
        expect(timeoutHarness.exit).toHaveBeenCalledWith(143);
    });

    it('detaches readable on onServerStarting() while keeping end/close/signal listeners intact', () => {
        const harness = createHarness();
        harness.controller.install();
        expect(harness.stdinEmitter.listenerCount('readable')).toBe(1);

        harness.controller.onServerStarting();
        harness.controller.onServerStarting();
        expect(harness.stdinEmitter.listenerCount('readable')).toBe(0);
        expect(harness.stdinEmitter.listenerCount('end')).toBe(1);
        expect(harness.stdinEmitter.listenerCount('close')).toBe(1);
        expect(harness.processEmitter.listenerCount('SIGTERM')).toBe(1);

        harness.controller.dispose();
        expect(harness.stdinEmitter.listenerCount('end')).toBe(0);
        expect(harness.stdinEmitter.listenerCount('close')).toBe(0);
    });

    it.each([
        { name: 'readableEnded', state: { readableEnded: true } },
        { name: 'destroyed', state: { destroyed: true } },
    ])('triggers shutdown immediately on install() when stdin is already $name', async ({ state }) => {
        const stdinEmitter = new EventEmitter();
        const processEmitter = new EventEmitter();
        const exit = vi.fn<(code: number) => void>();
        const logout = vi.fn(async () => undefined);
        const stdin: ShutdownStdinTarget = {
            ...state,
            on: (event, listener) => stdinEmitter.on(event, listener),
            off: (event, listener) => stdinEmitter.off(event, listener),
        };
        const processTarget: ShutdownProcessTarget = {
            on: (event, listener) => processEmitter.on(event, listener),
            off: (event, listener) => processEmitter.off(event, listener),
            exit,
        };
        const controller = createShutdownController({
            client: { logout },
            logoutTimeoutMs: 100,
            stdin,
            processTarget,
        });

        controller.install();
        expect(controller.isShuttingDown()).toBe(true);
        expect(stdinEmitter.listenerCount('readable')).toBe(0);

        await flushMicrotasks();
        expect(logout).toHaveBeenCalledOnce();
        expect(exit).toHaveBeenCalledWith(0);
    });

    it('preserves early stdin bytes buffered before onServerStarting() on a PassThrough stream', async () => {
        const stdin = new PassThrough();
        const processEmitter = new EventEmitter();
        const exit = vi.fn<(code: number) => void>();
        const controller = createShutdownController({
            client: { logout: async () => undefined },
            logoutTimeoutMs: 100,
            stdin,
            processTarget: {
                on: (event, listener) => processEmitter.on(event, listener),
                off: (event, listener) => processEmitter.off(event, listener),
                exit,
            },
        });

        controller.install();
        const payload = '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n';
        stdin.write(payload);
        await flushMicrotasks();

        expect(controller.isShuttingDown()).toBe(false);
        expect(stdin.listenerCount('readable')).toBe(1);

        const received: string[] = [];
        controller.onServerStarting();
        expect(stdin.listenerCount('readable')).toBe(0);
        stdin.on('data', (chunk: Buffer) => {
            received.push(chunk.toString('utf8'));
        });
        await flushMicrotasks();

        expect(received.join('')).toBe(payload);
        expect(controller.isShuttingDown()).toBe(false);

        stdin.end();
        await flushMicrotasks();
        expect(exit).toHaveBeenCalledWith(0);
    });

    it('detects real OS pipe EOF during pending waitForClient() and exits within logoutTimeoutMs', async () => {
        const shutdownModuleUrl = new URL('../src/shutdown.ts', import.meta.url).href;
        const script = [
            `import { createShutdownController } from ${JSON.stringify(shutdownModuleUrl)};`,
            // Simulate an active HTTP socket keeping the event loop alive while MattermostClient.create() is pending.
            'const keepAlive = setInterval(() => undefined, 1000);',
            'const controller = createShutdownController({',
            '    waitForClient: () => new Promise(() => undefined),',
            '    logoutTimeoutMs: 50,',
            '    onError: (msg) => process.stdout.write("ERR:" + msg + "\\n"),',
            '    processTarget: {',
            '        on: (e, l) => process.on(e, l),',
            '        off: (e, l) => process.off(e, l),',
            '        exit: (code) => {',
            '            clearInterval(keepAlive);',
            '            process.stdout.write("EXIT:" + code + "\\n");',
            '            process.exit(code);',
            '        },',
            '    },',
            '});',
            'controller.install();',
            'process.stdout.write("READY\\n");',
        ].join('\n');

        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
            stdio: ['pipe', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        const ready = createDeferred<void>();
        const exited = createDeferred<{ code: number | null; signal: NodeJS.Signals | null }>();
        child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
            if (stdout.includes('READY\n')) {
                ready.resolve();
            }
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
        });
        child.on('exit', (code, signal) => exited.resolve({ code, signal }));

        await ready.promise;
        const closedAt = Date.now();
        child.stdin.end();

        const result = await exited.promise;
        const elapsedMs = Date.now() - closedAt;

        expect(stderr).toBe('');
        expect(result).toEqual({ code: 0, signal: null });
        expect(stdout).toContain('ERR:Failed to finish Mattermost client startup before shutdown.');
        expect(stdout).toContain('EXIT:0');
        expect(elapsedMs).toBeLessThan(1500);
    });

    it('preserves early bytes written to a real OS pipe across onServerStarting() handoff', async () => {
        const shutdownModuleUrl = new URL('../src/shutdown.ts', import.meta.url).href;
        const payload = '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n';
        const script = [
            `import { createShutdownController } from ${JSON.stringify(shutdownModuleUrl)};`,
            'const controller = createShutdownController({',
            '    client: { logout: async () => undefined },',
            '    logoutTimeoutMs: 100,',
            '    processTarget: {',
            '        on: (e, l) => process.on(e, l),',
            '        off: (e, l) => process.off(e, l),',
            '        exit: (code) => process.exit(code),',
            '    },',
            '});',
            'process.stdin.once("readable", () => {',
            '    controller.onServerStarting();',
            '    const chunks = [];',
            '    process.stdin.on("data", (chunk) => {',
            '        chunks.push(chunk.toString("utf8"));',
            '        const combined = chunks.join("");',
            '        if (combined.includes("\\n")) {',
            '            process.stdout.write("DATA:" + combined);',
            '            controller.dispose();',
            '            process.exit(0);',
            '        }',
            '    });',
            '});',
            'controller.install();',
            'process.stdout.write("READY\\n");',
        ].join('\n');

        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
            stdio: ['pipe', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        const ready = createDeferred<void>();
        const exited = createDeferred<{ code: number | null; signal: NodeJS.Signals | null }>();
        child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
            if (stdout.includes('READY\n')) {
                ready.resolve();
            }
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
        });
        child.on('exit', (code, signal) => exited.resolve({ code, signal }));

        await ready.promise;
        child.stdin.write(payload);

        const result = await exited.promise;
        expect(stderr).toBe('');
        expect(result).toEqual({ code: 0, signal: null });
        expect(stdout).toContain(`DATA:${payload}`);
    });
});
