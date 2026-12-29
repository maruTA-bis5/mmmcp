import { describe, expect, it } from 'vitest';
import { type GetUserTeamsOutput, GetUserTeamsTool } from '../../../../src/tools/users/get-user-teams.js';
import { withNameFixture } from '../nameFixture.js';
import { expectToolResultIsError, toolTest } from '../toolstestlib.js';

describe(
    'get_user_teams tool',
    toolTest(
        client => new GetUserTeamsTool(client),
        context => {
            it('should return team memberships for the authenticated user', () =>
                withNameFixture(context.user, async ({ team }) => {
                    const memberships = await context.mattermostClient.api.getMyTeamMembers();
                    expect(memberships.map(membership => membership.team_id)).toContain(team.id);

                    const teamsById = new Map(
                        await Promise.all(
                            memberships.map(async membership => {
                                const memberTeam = await context.mattermostClient.api.getTeam(membership.team_id);
                                return [membership.team_id, memberTeam] as const;
                            }),
                        ),
                    );

                    const toolResult = await context.mcpClient.callTool({
                        name: 'get_user_teams',
                        arguments: {},
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const expected: GetUserTeamsOutput = {
                        teams: memberships.map(membership => {
                            const memberTeam = teamsById.get(membership.team_id);
                            return {
                                teamId: membership.team_id,
                                roles: membership.roles,
                                name: memberTeam?.name ?? '',
                                displayName: memberTeam?.display_name ?? '',
                            };
                        }),
                    };
                    const actual = toolResult.structuredContent as GetUserTeamsOutput;
                    expect(actual.teams).toHaveLength(expected.teams.length);
                    expect(actual.teams).toEqual(expect.arrayContaining(expected.teams));
                }));
        },
    ),
);
