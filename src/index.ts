#!/usr/bin/env node

import { type StdioServerHandle, StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';

import { parseConfig } from './config.js';
import { MattermostClient } from './mattermost/client.js';
import { createServer } from './server.js';
import { createBufferedStdin, createShutdownController } from './shutdown.js';

const config = parseConfig();
let client: MattermostClient | undefined;
let handle: StdioServerHandle | undefined;

const bufferedStdin = createBufferedStdin(process.stdin);

const startupClientPromise = MattermostClient.create({
    ...config.mattermost,
    sessionIdleTimeoutSeconds: config.sessionIdleTimeoutSeconds,
});

const shutdownController = createShutdownController({
    getClient: () => client,
    waitForClient: () => startupClientPromise,
    getHandle: () => handle,
    onCleanup: () => bufferedStdin.dispose(),
});
shutdownController.install();

try {
    client = await startupClientPromise;
} catch (error: unknown) {
    if (shutdownController.isShuttingDown()) {
        await shutdownController.shutdown(1);
    } else {
        shutdownController.dispose();
        throw error;
    }
}

const resolvedClient = client;
if (resolvedClient !== undefined && !shutdownController.isShuttingDown()) {
    handle = serveStdio(() => createServer(resolvedClient, config), {
        transport: new StdioServerTransport(bufferedStdin.stream, process.stdout),
        onerror: error => {
            console.error('MCP stdio server error.', error);
        },
    });
} else if (shutdownController.isShuttingDown()) {
    await shutdownController.shutdown(0);
}
