import { randomUUID } from 'node:crypto';
import type { Team } from '@mattermost/types/teams';
import { describe, expect, it } from 'vitest';
import { MattermostClient } from '../../../../src/mattermost/client.js';
import { type CreatePostOutput, CreatePostTool } from '../../../../src/tools/posts/create-post.js';
import { getAdminAccessToken, getMattermostUrl } from '../../testShared.js';
import { withNameFixture } from '../nameFixture.js';
import { expectToolResultIsError, toolTest } from '../toolstestlib.js';

describe(
    'create_post tool',
    toolTest(
        client => new CreatePostTool(client),
        context => {
            it('should create a Mattermost post and return only the post id', async () => {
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
                    const user = await client.api.getUserByUsername('general');
                    await client.api.addToTeam(team.id, user.id);
                    const channel = await client.api.createChannel({
                        team_id: team.id,
                        name: `integration-channel-${suffix}`,
                        display_name: `Integration Channel ${suffix}`,
                        type: 'O',
                    });
                    const input = {
                        channel_id: channel.id,
                        message: `Integration post ${suffix}`,
                    };

                    const toolResult = await context.mcpClient.callTool({
                        name: 'create_post',
                        arguments: input,
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const posts = await client.api.getPosts(channel.id, 0, 100);
                    const post = Object.values(posts.posts).find(item => item.message === input.message);
                    expect(post).toBeDefined();
                    const expected: CreatePostOutput = { postId: post?.id ?? '' };
                    expect(toolResult.structuredContent).toEqual(expected);
                } finally {
                    await client.api.deleteTeam(team.id);
                }
            });

            it('should identify the channel by channel_name and team_name', () =>
                withNameFixture(async ({ team, channel, adminClient }) => {
                    const message = `Integration post by name ${Date.now().toString(36)}`;
                    const toolResult = await context.mcpClient.callTool({
                        name: 'create_post',
                        arguments: { channel_name: channel.name, team_name: team.name, message },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const posts = await adminClient.api.getPosts(channel.id, 0, 100);
                    const post = Object.values(posts.posts).find(item => item.message === message);
                    expect(post).toBeDefined();
                    expect(toolResult.structuredContent).toEqual({ postId: post?.id ?? '' });
                }));
        },
    ),
);
