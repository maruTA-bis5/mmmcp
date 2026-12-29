import { EventEmitter } from 'node:events';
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

        harness.controller.dispose();

        expect(harness.processEmitter.listenerCount('SIGINT')).toBe(0);
        expect(harness.processEmitter.listenerCount('SIGTERM')).toBe(0);
        expect(harness.processEmitter.listenerCount('SIGHUP')).toBe(0);
        expect(harness.processEmitter.listenerCount('uncaughtException')).toBe(0);
        expect(harness.processEmitter.listenerCount('unhandledRejection')).toBe(0);
        expect(harness.stdinEmitter.listenerCount('end')).toBe(0);
        expect(harness.stdinEmitter.listenerCount('close')).toBe(0);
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
});
