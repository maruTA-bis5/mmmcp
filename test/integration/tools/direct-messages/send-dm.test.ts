import { describe, expect, it } from 'vitest';
import { MattermostClient } from '../../../../src/mattermost/client.js';
import { type SendDmOutput, SendDmTool } from '../../../../src/tools/direct-messages/send-dm.js';
import { getAdminAccessToken, getMattermostUrl } from '../../testShared.js';
import { expectToolResultIsError, toolTest } from '../toolstestlib.js';

describe(
    'send_dm tool',
    toolTest(
        client => new SendDmTool(client),
        context => {
            it('should send a direct message and return only the post id', async () => {
                const adminClient = await MattermostClient.create({
                    url: getMattermostUrl(),
                    auth: { token: getAdminAccessToken() },
                });
                const recipient = await adminClient.api.getMe();
                const client = context.mattermostClient;
                const me = await client.api.getMe();
                const channel = await client.api.createDirectChannel([me.id, recipient.id]);
                const message = `Integration direct message ${Date.now().toString(36)}`;
                const input = {
                    user_id: recipient.id,
                    message,
                };

                try {
                    const toolResult = await context.mcpClient.callTool({
                        name: 'send_dm',
                        arguments: input,
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const posts = await client.api.getPosts(channel.id, 0, 100);
                    const post = Object.values(posts.posts).find(item => item.message === input.message);
                    expect(post).toBeDefined();
                    const expected: SendDmOutput = { postId: post?.id ?? '' };
                    expect(toolResult.structuredContent).toEqual(expected);
                } finally {
                    const posts = await client.api.getPosts(channel.id, 0, 100);
                    const post = Object.values(posts.posts).find(item => item.message === message);
                    if (post) {
                        await client.api.deletePost(post.id);
                    }
                }
            });
        },
    ),
);
