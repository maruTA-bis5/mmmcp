export const DEFAULT_LOGOUT_TIMEOUT_MS = 5000;

export interface ShutdownClient {
    logout(): Promise<void>;
}

export interface ClosableServerHandle {
    close(): Promise<void>;
}

export interface ShutdownStdinTarget {
    once(event: 'end' | 'close', listener: () => void): unknown;
    off(event: 'end' | 'close', listener: () => void): unknown;
}

export interface ShutdownProcessTarget {
    once(event: 'SIGINT' | 'SIGTERM' | 'SIGHUP', listener: () => void): unknown;
    once(event: 'uncaughtException', listener: (error: Error) => void): unknown;
    once(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
    off(event: 'SIGINT' | 'SIGTERM' | 'SIGHUP', listener: () => void): unknown;
    off(event: 'uncaughtException', listener: (error: Error) => void): unknown;
    off(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
    exit(code: number): unknown;
}

export interface ShutdownOptions {
    client: ShutdownClient;
    getHandle?: () => ClosableServerHandle | undefined;
    logoutTimeoutMs?: number;
    stdin?: ShutdownStdinTarget;
    processTarget?: ShutdownProcessTarget;
    onError?: (message: string, error: unknown) => void;
}

export interface ShutdownController {
    install(): void;
    dispose(): void;
    shutdown(exitCode: number): Promise<void>;
}

export function createShutdownController(options: ShutdownOptions): ShutdownController {
    const {
        client,
        getHandle,
        logoutTimeoutMs = DEFAULT_LOGOUT_TIMEOUT_MS,
        onError = (message: string, error: unknown) => {
            console.error(message, error);
        },
    } = options;
    const stdin: ShutdownStdinTarget = options.stdin ?? process.stdin;
    const processTarget: ShutdownProcessTarget = options.processTarget ?? process;

    let installed = false;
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
        processTarget.once('SIGINT', onSigint);
        processTarget.once('SIGTERM', onSigterm);
        processTarget.once('SIGHUP', onSighup);
        processTarget.once('uncaughtException', onUncaughtException);
        processTarget.once('unhandledRejection', onUnhandledRejection);
        stdin.once('end', onStdinEnd);
        stdin.once('close', onStdinClose);
    };

    const dispose = (): void => {
        if (!installed) {
            return;
        }
        installed = false;
        processTarget.off('SIGINT', onSigint);
        processTarget.off('SIGTERM', onSigterm);
        processTarget.off('SIGHUP', onSighup);
        processTarget.off('uncaughtException', onUncaughtException);
        processTarget.off('unhandledRejection', onUnhandledRejection);
        stdin.off('end', onStdinEnd);
        stdin.off('close', onStdinClose);
    };

    const shutdown = (exitCode: number): Promise<void> => {
        if (shutdownPromise !== undefined) {
            return shutdownPromise;
        }

        shutdownPromise = (async () => {
            dispose();

            const handle = getHandle?.();
            if (handle !== undefined) {
                try {
                    await withTimeout(handle.close(), logoutTimeoutMs, 'MCP server close timed out.');
                } catch (error: unknown) {
                    onError('Failed to close MCP server.', error);
                }
            }

            try {
                await withTimeout(client.logout(), logoutTimeoutMs, 'Mattermost logout timed out.');
            } catch (error: unknown) {
                onError('Failed to log out from Mattermost.', error);
            } finally {
                processTarget.exit(exitCode);
            }
        })();

        return shutdownPromise;
    };

    return {
        install,
        dispose,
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
    }
}
