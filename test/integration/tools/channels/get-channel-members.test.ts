import { randomUUID } from 'node:crypto';
import type { Team } from '@mattermost/types/teams';
import { describe, expect, it } from 'vitest';
import { MattermostClient } from '../../../../src/mattermost/client.js';
import {
    type GetChannelMembersOutput,
    GetChannelMembersTool,
} from '../../../../src/tools/channels/get-channel-members.js';
import { getAdminAccessToken, getMattermostUrl } from '../../testShared.js';
import { withNameFixture } from '../nameFixture.js';
import { expectToolResultIsError, toolTest } from '../toolstestlib.js';

describe(
    'get_channel_members tool',
    toolTest(
        client => new GetChannelMembersTool(client),
        context => {
            it('returns structured members with usernames and pagination', async () => {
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
                    const existingTeamUserIds = new Set(
                        (await client.api.getTeamMembers(team.id, 0, 60)).map(member => member.user_id),
                    );
                    for (const user of [adminUser, generalUser]) {
                        if (!existingTeamUserIds.has(user.id)) {
                            await client.api.addToTeam(team.id, user.id);
                            existingTeamUserIds.add(user.id);
                        }
                    }

                    const channel = await client.api.createChannel({
                        team_id: team.id,
                        name: `integration-channel-${suffix}`,
                        display_name: `Integration Channel ${suffix}`,
                        type: 'O',
                    });
                    const existingChannelUserIds = new Set(
                        (await client.api.getChannelMembers(channel.id, 0, 60)).map(member => member.user_id),
                    );
                    for (const user of [adminUser, generalUser]) {
                        if (!existingChannelUserIds.has(user.id)) {
                            await client.api.addToChannel(user.id, channel.id);
                            existingChannelUserIds.add(user.id);
                        }
                    }

                    const firstResult = await context.mcpClient.callTool({
                        name: 'get_channel_members',
                        arguments: { channel_id: channel.id, per_page: 1 },
                    });

                    expectToolResultIsError(firstResult).toBeFalsy();
                    const firstPage = firstResult.structuredContent as GetChannelMembersOutput;
                    expect(firstPage).toMatchObject({
                        channelId: channel.id,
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
                    expect(firstPage.members[0]).not.toHaveProperty('channelId');

                    const nextResult = await context.mcpClient.callTool({
                        name: 'get_channel_members',
                        arguments: {
                            channel_id: channel.id,
                            page: firstPage.nextPage,
                            per_page: firstPage.perPage,
                        },
                    });

                    expectToolResultIsError(nextResult).toBeFalsy();
                    const nextPage = nextResult.structuredContent as GetChannelMembersOutput;
                    expect(nextPage).toMatchObject({
                        channelId: channel.id,
                        page: 1,
                        perPage: 1,
                        hasNext: false,
                    });
                    expect(nextPage).not.toHaveProperty('nextPage');
                    expect(nextPage.members).toHaveLength(1);
                    expect(nextPage.members[0]).toEqual({
                        userId: expect.any(String),
                        username: expect.any(String),
                        roles: expect.any(String),
                    });
                    expect(nextPage.members[0]).not.toHaveProperty('channelId');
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

            it('should identify the channel by channel_name and team_name', () =>
                withNameFixture(async ({ team, channel, general }) => {
                    const toolResult = await context.mcpClient.callTool({
                        name: 'get_channel_members',
                        arguments: { channel_name: channel.name, team_name: team.name },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const output = toolResult.structuredContent as { channelId: string; members: { userId: string }[] };
                    expect(output.channelId).toBe(channel.id);
                    expect(output.members.map(member => member.userId)).toContain(general.id);
                }));
        },
    ),
);
