#!/usr/bin/env node

import { type StdioServerHandle, serveStdio } from '@modelcontextprotocol/server/stdio';

import { parseConfig } from './config.js';
import { MattermostClient } from './mattermost/client.js';
import { createServer } from './server.js';
import { createShutdownController } from './shutdown.js';

const config = parseConfig();
const client = await MattermostClient.create({
    ...config.mattermost,
    sessionIdleTimeoutSeconds: config.sessionIdleTimeoutSeconds,
});

let handle: StdioServerHandle | undefined;
const shutdownController = createShutdownController({
    client,
    getHandle: () => handle,
});
shutdownController.install();

handle = serveStdio(() => createServer(client, config), {
    onerror: error => {
        console.error('MCP stdio server error.', error);
    },
});
