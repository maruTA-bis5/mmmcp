import { Client4 } from '@mattermost/client';
import { describe, expect, it } from 'vitest';
import {
    type SendGroupMessageOutput,
    SendGroupMessageTool,
} from '../../../../src/tools/direct-messages/send-group-message.js';
import { getAdminAccessToken, getMattermostUrl } from '../../testShared.js';
import { newUserProfile } from '../../userProfile.js';
import { expectToolResultIsError, toolTest } from '../toolstestlib.js';

describe(
    'send_group_message tool',
    toolTest(
        client => new SendGroupMessageTool(client),
        context => {
            it('should send a group direct message and return only the post id', async () => {
                const adminApi = new Client4();
                adminApi.setUrl(getMattermostUrl());
                adminApi.setToken(getAdminAccessToken());
                const admin = await adminApi.getMe();
                const suffix = Date.now().toString(36);
                const username = `group-${suffix}`;
                const groupUser = await adminApi.createUser(
                    newUserProfile(username, `${username}@example.com`),
                    '',
                    '',
                );
                const client = context.mattermostClient;
                const me = await client.api.getMe();
                const userIds = [admin.id, groupUser.id];
                const channel = await client.api.createGroupChannel([me.id, ...userIds]);
                const message = `Integration group message ${suffix}`;
                const input = {
                    user_ids: userIds,
                    message,
                };

                try {
                    const toolResult = await context.mcpClient.callTool({
                        name: 'send_group_message',
                        arguments: input,
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const posts = await client.api.getPosts(channel.id, 0, 100);
                    const post = Object.values(posts.posts).find(item => item.message === input.message);
                    expect(post).toBeDefined();
                    const expected: SendGroupMessageOutput = { postId: post?.id ?? '' };
                    expect(toolResult.structuredContent).toEqual(expected);
                    const members = await client.api.getChannelMembers(channel.id, 0, 100);
                    expect(members.map(member => member.user_id)).toEqual(expect.arrayContaining([me.id, ...userIds]));
                } finally {
                    const posts = await client.api.getPosts(channel.id, 0, 100);
                    const post = Object.values(posts.posts).find(item => item.message === message);
                    if (post) {
                        await client.api.deletePost(post.id);
                    }
                    await adminApi.updateUserActive(groupUser.id, false);
                }
            });
        },
    ),
);
