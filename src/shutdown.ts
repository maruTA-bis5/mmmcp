import { PassThrough, type Readable } from 'node:stream';

export const DEFAULT_LOGOUT_TIMEOUT_MS = 5000;
// Node.js stream backpressure threshold: sending more than 10 MiB before serveStdio()
// starts reading pauses stdin until the transport attaches.
const DEFAULT_STARTUP_STDIN_HIGH_WATER_MARK = 10 * 1024 * 1024;

export interface BufferedStdin {
    stream: PassThrough;
    dispose: () => void;
}

export function createBufferedStdin(stdin: Readable = process.stdin): BufferedStdin {
    const stream = new PassThrough({ highWaterMark: DEFAULT_STARTUP_STDIN_HIGH_WATER_MARK });
    let disposed = false;

    // Piping puts stdin into flowing mode immediately so Node detects EOF even when unread
    // inbound bytes (such as an early initialize message) arrived before EOF.
    stdin.pipe(stream);
    // Node's pipe() attaches its own internal 'error' listener to `stream`. Track it so we
    // only forward stdin errors to caller-attached listeners (e.g. StdioServerTransport).
    const pipeErrorListeners = new Set(stream.listeners('error'));

    const onError = (error: Error): void => {
        for (const listener of stream.rawListeners('error')) {
            if (!pipeErrorListeners.has(listener)) {
                listener.call(stream, error);
            }
        }
    };

    stdin.on('error', onError);

    const dispose = (): void => {
        if (disposed) {
            return;
        }
        disposed = true;
        stdin.off('error', onError);
        stdin.unpipe(stream);
        if (stdin.listenerCount('data') === 0) {
            stdin.pause();
        }
        if (!stream.writableEnded && !stream.destroyed) {
            stream.end();
        }
    };

    return { stream, dispose };
}

export interface ShutdownClient {
    logout(timeoutMs?: number): Promise<void>;
}

export interface ClosableServerHandle {
    close(): Promise<void>;
}

export interface ShutdownStdinTarget {
    readonly readableEnded?: boolean;
    readonly destroyed?: boolean;
    on(event: 'end' | 'close', listener: () => void): unknown;
    off(event: 'end' | 'close', listener: () => void): unknown;
}

export interface ShutdownProcessTarget {
    on(event: 'SIGINT' | 'SIGTERM' | 'SIGHUP', listener: () => void): unknown;
    on(event: 'uncaughtException', listener: (error: Error) => void): unknown;
    on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
    off(event: 'SIGINT' | 'SIGTERM' | 'SIGHUP', listener: () => void): unknown;
    off(event: 'uncaughtException', listener: (error: Error) => void): unknown;
    off(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
    exit(code: number): unknown;
}

export interface ShutdownOptions {
    client?: ShutdownClient | undefined;
    getClient?: (() => ShutdownClient | undefined) | undefined;
    waitForClient?: (() => Promise<ShutdownClient | undefined>) | undefined;
    getHandle?: (() => ClosableServerHandle | undefined) | undefined;
    logoutTimeoutMs?: number | undefined;
    stdin?: ShutdownStdinTarget | undefined;
    processTarget?: ShutdownProcessTarget | undefined;
    onError?: ((message: string, error: unknown) => void) | undefined;
    onCleanup?: (() => void) | undefined;
}

export interface ShutdownController {
    install(): void;
    dispose(): void;
    isShuttingDown(): boolean;
    shutdown(exitCode: number): Promise<void>;
}

export function createShutdownController(options: ShutdownOptions): ShutdownController {
    const {
        client,
        getClient,
        waitForClient,
        getHandle,
        logoutTimeoutMs = DEFAULT_LOGOUT_TIMEOUT_MS,
        onError = (message: string, error: unknown) => {
            console.error(message, error);
        },
        onCleanup,
    } = options;
    const stdin: ShutdownStdinTarget = options.stdin ?? process.stdin;
    const processTarget: ShutdownProcessTarget = options.processTarget ?? process;

    let installed = false;
    let cleanedUp = false;
    let shutdownPromise: Promise<void> | undefined;

    const onSigint = () => {
        void shutdown(130);
    };
    const onSigterm = () => {
        void shutdown(143);
    };
    const onSighup = () => {
        void shutdown(129);
    };
    const onUncaughtException = (error: Error) => {
        onError('Uncaught exception.', error);
        void shutdown(1);
    };
    const onUnhandledRejection = (reason: unknown) => {
        onError('Unhandled promise rejection.', reason);
        void shutdown(1);
    };
    const onStdinEnd = () => {
        void shutdown(0);
    };
    const onStdinClose = () => {
        void shutdown(0);
    };

    const install = (): void => {
        if (installed) {
            return;
        }
        installed = true;
        processTarget.on('SIGINT', onSigint);
        processTarget.on('SIGTERM', onSigterm);
        processTarget.on('SIGHUP', onSighup);
        processTarget.on('uncaughtException', onUncaughtException);
        processTarget.on('unhandledRejection', onUnhandledRejection);
        stdin.on('end', onStdinEnd);
        stdin.on('close', onStdinClose);
        if (stdin.readableEnded || stdin.destroyed) {
            void shutdown(0);
        }
    };

    const dispose = (): void => {
        if (installed) {
            installed = false;
            processTarget.off('SIGINT', onSigint);
            processTarget.off('SIGTERM', onSigterm);
            processTarget.off('SIGHUP', onSighup);
            processTarget.off('uncaughtException', onUncaughtException);
            processTarget.off('unhandledRejection', onUnhandledRejection);
            stdin.off('end', onStdinEnd);
            stdin.off('close', onStdinClose);
        }
        if (!cleanedUp) {
            cleanedUp = true;
            onCleanup?.();
        }
    };

    const isShuttingDown = (): boolean => shutdownPromise !== undefined;

    const shutdown = (exitCode: number): Promise<void> => {
        if (shutdownPromise !== undefined) {
            return shutdownPromise;
        }

        shutdownPromise = (async () => {
            const deadline = Date.now() + logoutTimeoutMs;
            const remainingMs = (): number => deadline - Date.now();
            try {
                const handle = getHandle?.();
                if (handle !== undefined) {
                    try {
                        await withTimeout(handle.close(), Math.max(0, remainingMs()), 'MCP server close timed out.');
                    } catch (error: unknown) {
                        onError('Failed to close MCP server.', error);
                    }
                }

                let resolvedClient = getClient?.() ?? client;
                if (resolvedClient === undefined && waitForClient !== undefined) {
                    const remaining = remainingMs();
                    if (remaining <= 0) {
                        onError(
                            'Failed to finish Mattermost client startup before shutdown.',
                            new Error('Mattermost client startup timed out.'),
                        );
                    } else {
                        try {
                            resolvedClient = await withTimeout(
                                waitForClient(),
                                remaining,
                                'Mattermost client startup timed out.',
                            );
                        } catch (error: unknown) {
                            onError('Failed to finish Mattermost client startup before shutdown.', error);
                        }
                    }
                }

                if (resolvedClient !== undefined) {
                    const remaining = remainingMs();
                    if (remaining <= 0) {
                        onError('Failed to log out from Mattermost.', new Error('Mattermost logout timed out.'));
                    } else {
                        try {
                            await withTimeout(
                                resolvedClient.logout(remaining),
                                remaining,
                                'Mattermost logout timed out.',
                            );
                        } catch (error: unknown) {
                            onError('Failed to log out from Mattermost.', error);
                        }
                    }
                }
            } finally {
                dispose();
                processTarget.exit(exitCode);
            }
        })();

        return shutdownPromise;
    };

    return {
        install,
        dispose,
        isShuttingDown,
        shutdown,
    };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timeoutId = setTimeout(() => {
                    reject(new Error(message));
                }, timeoutMs);
                timeoutId.unref?.();
            }),
        ]);
    } finally {
        if (timeoutId !== undefined) {
            clearTimeout(timeoutId);
        }
        promise.catch(() => undefined);
    }
}
