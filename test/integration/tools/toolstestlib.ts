import { randomUUID } from 'node:crypto';
import { Client4 } from '@mattermost/client';
import type { UserProfile } from '@mattermost/types/users';
import { type CallToolResult, Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import * as vitest from 'vitest';
import { MattermostClient } from '../../../src/mattermost/client.js';
import type { ToolServer } from '../../../src/tools/shared.js';
import { registerTool, type Tool } from '../../../src/tools/tool.js';
import { getAdminAccessToken, getMattermostUrl } from '../testShared.js';
import { newUserProfile } from '../userProfile.js';

function createMcpServer(
    registerTools: (server: ToolServer, client: MattermostClient) => void,
    client: MattermostClient,
): McpServer {
    const server = new McpServer({ name: 'integration-testserver', version: '1.0.0' });
    registerTools(server as unknown as ToolServer, client);
    return server;
}

export interface ToolTestContext {
    mcpClient: Client;
    mattermostClient: MattermostClient;
    user: UserProfile;
}

export function toolTest<I, T, O>(
    createToolFn: (mattermostClient: MattermostClient) => Tool<I, T, O>,
    testFn: (context: ToolTestContext) => void,
) {
    return registeredToolTest((server, client) => registerTool(server, createToolFn(client)), testFn);
}

export function registeredToolTest(
    registerTools: (server: ToolServer, client: MattermostClient) => void,
    testFn: (context: ToolTestContext) => void,
) {
    return () => {
        const context = {} as ToolTestContext;
        let transport: StreamableHTTPClientTransport | undefined;
        let adminClient: Client4 | undefined;
        let user: UserProfile | undefined;

        vitest.beforeAll(async () => {
            const url = getMattermostUrl();
            adminClient = new Client4();
            adminClient.setUrl(url);
            adminClient.setToken(getAdminAccessToken());

            const username = `testuser-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
            const createdUser = await adminClient.createUser(
                newUserProfile(username, `${username}@example.com`),
                '',
                '',
            );
            user = createdUser;

            let mcpClient: Client | undefined;
            try {
                await adminClient.updateUserRoles(
                    createdUser.id,
                    'system_user system_user_access_token system_post_all',
                );
                const userToken = await adminClient.createUserAccessToken(createdUser.id, `${username}-access-token`);
                if (!userToken.token) {
                    throw new Error(`Mattermost did not return an access token for test user ${username}`);
                }
                context.mattermostClient = await MattermostClient.create({
                    url,
                    auth: { token: userToken.token },
                });
                context.user = createdUser;

                const handler = createMcpHandler(() => createMcpServer(registerTools, context.mattermostClient));
                transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
                    fetch: (requestUrl, init) => handler.fetch(new Request(requestUrl, init)),
                });
                mcpClient = new Client(
                    { name: 'integration-testclient', version: '1.0.0' },
                    { versionNegotiation: { mode: 'auto' } },
                );
                await mcpClient.connect(transport);
                context.mcpClient = mcpClient;
            } catch (error) {
                if (mcpClient) {
                    await mcpClient.close().catch((closeError: unknown) => {
                        console.error('Failed to close MCP client during beforeAll cleanup:', closeError);
                    });
                }
                if (transport) {
                    const activeTransport = transport;
                    transport = undefined;
                    await activeTransport.close().catch((closeError: unknown) => {
                        console.error('Failed to close MCP transport during beforeAll cleanup:', closeError);
                    });
                }
                user = undefined;
                await adminClient.updateUserActive(createdUser.id, false).catch((deactivateError: unknown) => {
                    console.error(`Failed to deactivate test user ${createdUser.id}:`, deactivateError);
                });
                throw error;
            }
        });

        vitest.afterAll(async () => {
            try {
                try {
                    if (context.mcpClient) {
                        await context.mcpClient.close();
                    }
                } finally {
                    await transport?.close();
                }
            } finally {
                if (adminClient && user) {
                    const userId = user.id;
                    user = undefined;
                    await adminClient.updateUserActive(userId, false).catch((error: unknown) => {
                        console.error(`Failed to deactivate test user ${userId}:`, error);
                    });
                }
            }
        });

        testFn(context);
    };
}

export function expectToolResultIsError(toolResult: CallToolResult): vitest.Assertion<boolean | undefined> {
    const c = toolResult.content?.find(c => c.type === 'text');
    if (c) {
        return vitest.expect(toolResult.isError, `Tool error: ${c.text}`);
    }
    return vitest.expect(toolResult.isError);
}
