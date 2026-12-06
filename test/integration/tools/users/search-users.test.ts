import { describe, expect, it } from 'vitest';
import { type SearchUsersOutput, SearchUsersTool } from '../../../../src/tools/users/search-users.js';
import { errorTextOf, withNameFixture } from '../nameFixture.js';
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

            it('should filter by team_name and in_channel_name', () =>
                withNameFixture(async ({ team, channel, general }) => {
                    const inTeam = await context.mcpClient.callTool({
                        name: 'search_users',
                        arguments: { term: 'general', team_name: team.name },
                    });
                    expectToolResultIsError(inTeam).toBeFalsy();
                    expect((inTeam.structuredContent as SearchUsersOutput).users.map(u => u.userId)).toContain(
                        general.id,
                    );

                    const inChannel = await context.mcpClient.callTool({
                        name: 'search_users',
                        arguments: { term: 'general', team_name: team.name, in_channel_name: channel.name },
                    });
                    expectToolResultIsError(inChannel).toBeFalsy();
                    expect((inChannel.structuredContent as SearchUsersOutput).users.map(u => u.userId)).toContain(
                        general.id,
                    );
                }));

            it('should exclude members of not_in_team_name', () =>
                withNameFixture(async ({ team }) => {
                    const toolResult = await context.mcpClient.callTool({
                        name: 'search_users',
                        arguments: { term: 'general', not_in_team_name: team.name },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const users = (toolResult.structuredContent as SearchUsersOutput).users;
                    expect(users.map(u => u.username)).not.toContain('general');
                }));

            it('should require a team reference with in_channel_name', async () => {
                const toolResult = await context.mcpClient.callTool({
                    name: 'search_users',
                    arguments: { term: 'general', in_channel_name: 'town-square' },
                });

                expectToolResultIsError(toolResult).toBe(true);
                expect(errorTextOf(toolResult)).toContain('VALIDATION_ERROR');
            });
        },
    ),
);
