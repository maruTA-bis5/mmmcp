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
                    arguments: { term: context.user.username },
                });

                expectToolResultIsError(toolResult).toBeFalsy();
                const output = toolResult.structuredContent as SearchUsersOutput;
                const matched = output.users.find(user => user.username === context.user.username);

                expect(matched).toEqual({
                    userId: context.user.id,
                    username: context.user.username,
                    nickname: context.user.nickname,
                    firstName: context.user.first_name,
                    lastName: context.user.last_name,
                    email: context.user.email,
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
                withNameFixture(context.user, async ({ team, channel, user }) => {
                    const inTeam = await context.mcpClient.callTool({
                        name: 'search_users',
                        arguments: { term: user.username, team_name: team.name },
                    });
                    expectToolResultIsError(inTeam).toBeFalsy();
                    expect((inTeam.structuredContent as SearchUsersOutput).users.map(u => u.userId)).toContain(user.id);

                    const inChannel = await context.mcpClient.callTool({
                        name: 'search_users',
                        arguments: { term: user.username, team_name: team.name, in_channel_name: channel.name },
                    });
                    expectToolResultIsError(inChannel).toBeFalsy();
                    expect((inChannel.structuredContent as SearchUsersOutput).users.map(u => u.userId)).toContain(
                        user.id,
                    );
                }));

            it('should exclude members of not_in_team_name', () =>
                withNameFixture(context.user, async ({ team, user }) => {
                    const toolResult = await context.mcpClient.callTool({
                        name: 'search_users',
                        arguments: { term: user.username, not_in_team_name: team.name },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const users = (toolResult.structuredContent as SearchUsersOutput).users;
                    expect(users.map(u => u.username)).not.toContain(user.username);
                }));

            it('should require a team reference with in_channel_name', async () => {
                const toolResult = await context.mcpClient.callTool({
                    name: 'search_users',
                    arguments: { term: context.user.username, in_channel_name: 'town-square' },
                });

                expectToolResultIsError(toolResult).toBe(true);
                expect(errorTextOf(toolResult)).toContain('VALIDATION_ERROR');
            });
        },
    ),
);
