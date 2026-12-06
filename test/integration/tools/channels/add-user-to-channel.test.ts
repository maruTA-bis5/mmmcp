import type { Team } from '@mattermost/types/teams';
import { describe, expect, it } from 'vitest';
import { MattermostClient } from '../../../../src/mattermost/client.js';
import {
    type AddUserToChannelOutput,
    AddUserToChannelTool,
} from '../../../../src/tools/channels/add-user-to-channel.js';
import { getAdminAccessToken, getMattermostUrl } from '../../testShared.js';
import { withNameFixture } from '../nameFixture.js';
import { expectToolResultIsError, toolTest } from '../toolstestlib.js';

describe(
    'add_user_to_channel tool',
    toolTest(
        client => new AddUserToChannelTool(client),
        context => {
            it('should add a user to a Mattermost channel and return channel and user IDs', async () => {
                const client = await MattermostClient.create({
                    url: getMattermostUrl(),
                    auth: { token: getAdminAccessToken() },
                });
                const suffix = Date.now().toString(36);
                const team = await client.api.createTeam({
                    id: '',
                    create_at: 0,
                    update_at: 0,
                    delete_at: 0,
                    display_name: `Integration Team ${suffix}`,
                    name: `integration-team-${suffix}`,
                    description: '',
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
                    const user = await context.mattermostClient.api.getMe();
                    await client.api.addToTeam(team.id, user.id);
                    const channel = await client.api.createChannel({
                        team_id: team.id,
                        name: `integration-channel-${suffix}`,
                        display_name: `Integration Channel ${suffix}`,
                        type: 'O',
                    });
                    const toolResult = await context.mcpClient.callTool({
                        name: 'add_user_to_channel',
                        arguments: { channel_id: channel.id, user_id: user.id },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const members = await client.api.getChannelMembers(channel.id, 0, 100);
                    const membership = members.find(member => member.user_id === user.id);
                    expect(membership).toBeDefined();
                    if (!membership) {
                        throw new Error('The added user was not found in the channel membership list');
                    }
                    const expected: AddUserToChannelOutput = {
                        channelId: membership.channel_id,
                        userId: membership.user_id,
                    };
                    expect(toolResult.structuredContent).toEqual(expected);
                } finally {
                    await client.api.deleteTeam(team.id);
                }
            });

            it('should add a user identified by username to a channel identified by names', () =>
                withNameFixture(async ({ team, channel, admin, adminClient }) => {
                    await adminClient.api.addToTeam(team.id, admin.id);
                    const toolResult = await context.mcpClient.callTool({
                        name: 'add_user_to_channel',
                        arguments: { channel_name: channel.name, team_name: team.name, username: `@${admin.username}` },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    expect(toolResult.structuredContent).toEqual({ channelId: channel.id, userId: admin.id });
                    const members = await adminClient.api.getChannelMembers(channel.id, 0, 100);
                    expect(members.map(member => member.user_id)).toContain(admin.id);
                }));
        },
    ),
);
