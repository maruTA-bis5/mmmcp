#!/usr/bin/env node

import { type StdioServerHandle, serveStdio } from '@modelcontextprotocol/server/stdio';

import { parseConfig } from './config.js';
import { MattermostClient } from './mattermost/client.js';
import { createServer } from './server.js';
import { createShutdownController } from './shutdown.js';

const config = parseConfig();
let client: MattermostClient | undefined;
let handle: StdioServerHandle | undefined;

const startupClientPromise = MattermostClient.create({
    ...config.mattermost,
    sessionIdleTimeoutSeconds: config.sessionIdleTimeoutSeconds,
});

const shutdownController = createShutdownController({
    getClient: () => client,
    waitForClient: () => startupClientPromise,
    getHandle: () => handle,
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
    shutdownController.onServerStarting();
    handle = serveStdio(() => createServer(resolvedClient, config), {
        onerror: error => {
            console.error('MCP stdio server error.', error);
        },
    });
} else if (shutdownController.isShuttingDown()) {
    await shutdownController.shutdown(0);
}
