import { randomUUID } from 'node:crypto';
import type { Team } from '@mattermost/types/teams';
import { describe, expect, it } from 'vitest';
import { MattermostClient } from '../../../../src/mattermost/client.js';
import { type GetTeamMembersOutput, GetTeamMembersTool } from '../../../../src/tools/teams/get-team-members.js';
import { getAdminAccessToken, getMattermostUrl } from '../../testShared.js';
import { withNameFixture } from '../nameFixture.js';
import { expectToolResultIsError, toolTest } from '../toolstestlib.js';

describe(
    'get_team_members tool',
    toolTest(
        client => new GetTeamMembersTool(client),
        context => {
            it('should return structured members with usernames and pagination', async () => {
                const client = await MattermostClient.create({
                    url: getMattermostUrl(),
                    auth: { token: getAdminAccessToken() },
                });
                const suffix = randomUUID().replaceAll('-', '');
                const team = await client.api.createTeam({
                    id: '',
                    create_at: 0,
                    update_at: 0,
                    delete_at: 0,
                    display_name: `Integration Team ${suffix}`,
                    name: `integration-team-${suffix}`,
                    description: 'Integration test team',
                    email: '',
                    type: 'O',
                    company_name: '',
                    allowed_domains: '',
                    invite_id: '',
                    allow_open_invite: true,
                    scheme_id: '',
                    group_constrained: false,
                } satisfies Team);
                try {
                    const adminUser = await client.api.getMe();
                    const generalUser = await context.mattermostClient.api.getMe();
                    const existingUserIds = new Set(
                        (await client.api.getTeamMembers(team.id, 0, 60)).map(member => member.user_id),
                    );
                    for (const user of [adminUser, generalUser]) {
                        if (!existingUserIds.has(user.id)) {
                            await client.api.addToTeam(team.id, user.id);
                            existingUserIds.add(user.id);
                        }
                    }

                    const firstResult = await context.mcpClient.callTool({
                        name: 'get_team_members',
                        arguments: { team_id: team.id, per_page: 1 },
                    });

                    expectToolResultIsError(firstResult).toBeFalsy();
                    const firstPage = firstResult.structuredContent as GetTeamMembersOutput;
                    expect(firstPage).toMatchObject({
                        teamId: team.id,
                        page: 0,
                        perPage: 1,
                        hasNext: true,
                        nextPage: 1,
                    });
                    expect(firstPage.members).toHaveLength(1);
                    expect(firstPage.members[0]).toEqual({
                        userId: expect.any(String),
                        username: expect.any(String),
                        roles: expect.any(String),
                    });

                    const nextResult = await context.mcpClient.callTool({
                        name: 'get_team_members',
                        arguments: {
                            team_id: team.id,
                            page: firstPage.nextPage,
                            per_page: firstPage.perPage,
                        },
                    });

                    expectToolResultIsError(nextResult).toBeFalsy();
                    const nextPage = nextResult.structuredContent as GetTeamMembersOutput;
                    expect(nextPage).toMatchObject({
                        teamId: team.id,
                        page: 1,
                        perPage: 1,
                        hasNext: false,
                    });
                    expect(nextPage).not.toHaveProperty('nextPage');
                    expect(nextPage.members).toHaveLength(1);
                    expect(nextPage.members[0]?.userId).not.toBe(firstPage.members[0]?.userId);
                    expect([...firstPage.members, ...nextPage.members]).toContainEqual(
                        expect.objectContaining({
                            userId: generalUser.id,
                            username: generalUser.username,
                        }),
                    );
                } finally {
                    await client.api.deleteTeam(team.id);
                }
            });

            it('should identify the team by team_name', () =>
                withNameFixture(async ({ team, general }) => {
                    const toolResult = await context.mcpClient.callTool({
                        name: 'get_team_members',
                        arguments: { team_name: team.name },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const output = toolResult.structuredContent as { teamId: string; members: { userId: string }[] };
                    expect(output.teamId).toBe(team.id);
                    expect(output.members.map(member => member.userId)).toContain(general.id);
                }));
        },
    ),
);
