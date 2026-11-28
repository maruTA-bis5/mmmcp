import { describe, expect, it } from 'vitest';
import { type SearchUsersOutput, SearchUsersTool } from '../../../../src/tools/users/search-users.js';
import { expectToolResultIsError, toolTest } from '../toolstestlib.js';

describe(
    'search_users tool',
    toolTest(
        c => new SearchUsersTool(c),
        context => {
            it('should return a matching user with profile fields', async () => {
                const toolResult = await context.mcpClient.callTool({
                    name: 'search_users',
                    arguments: { term: 'general' },
                });

                expectToolResultIsError(toolResult).toBeFalsy();
                const output = toolResult.structuredContent as SearchUsersOutput;
                const general = output.users.find(user => user.username === 'general');

                expect(general).toEqual({
                    userId: expect.any(String),
                    username: 'general',
                    nickname: 'general-nickname',
                    firstName: 'general-first',
                    lastName: 'general-last',
                    email: 'general@example.com',
                });
            });

            it('should return an empty user list when no user matches', async () => {
                const toolResult = await context.mcpClient.callTool({
                    name: 'search_users',
                    arguments: { term: 'no-such-mattermost-user' },
                });

                expectToolResultIsError(toolResult).toBeFalsy();
                expect(toolResult.structuredContent).toEqual({ users: [] });
            });
        },
    ),
);
