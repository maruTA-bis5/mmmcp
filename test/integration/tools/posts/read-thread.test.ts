import { randomUUID } from 'node:crypto';
import type { Post } from '@mattermost/types/posts';
import type { Team } from '@mattermost/types/teams';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { MattermostClient } from '../../../../src/mattermost/client.js';
import { type ReadThreadOutput, type ReadThreadPost, ReadThreadTool } from '../../../../src/tools/posts/read-thread.js';
import { getAdminAccessToken, getMattermostUrl } from '../../testShared.js';
import { expectToolResultIsError, toolTest } from '../toolstestlib.js';

interface ThreadFixture {
    adminClient: MattermostClient;
    teamId: string;
    channelId: string;
    rootPost: Post;
    replyPost: Post;
}

function outputOf(toolResult: CallToolResult): ReadThreadOutput {
    return toolResult.structuredContent as ReadThreadOutput;
}

function textOf(toolResult: CallToolResult): string {
    return toolResult.content?.find(content => content.type === 'text')?.text ?? '';
}

function expectedPost(post: Post, username: string): ReadThreadPost {
    return {
        postId: post.id,
        username,
        message: post.message,
        createAt: post.create_at,
    };
}

describe(
    'read_thread tool',
    toolTest(
        client => new ReadThreadTool(client),
        context => {
            async function createThreadFixture(): Promise<ThreadFixture> {
                const adminClient = await MattermostClient.create({
                    url: getMattermostUrl(),
                    auth: { token: getAdminAccessToken() },
                });
                const suffix = randomUUID().replaceAll('-', '');
                const team = await adminClient.api.createTeam({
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
                    await adminClient.api.addToTeam(team.id, context.user.id);
                    const channel = await adminClient.api.createChannel({
                        team_id: team.id,
                        name: `integration-channel-${suffix}`,
                        display_name: `Integration Channel ${suffix}`,
                        type: 'O',
                    });
                    await adminClient.api.addToChannel(context.user.id, channel.id);
                    const rootPost = await context.mattermostClient.api.createPost({
                        channel_id: channel.id,
                        message: `Integration root ${suffix}`,
                    });
                    const replyPost = await context.mattermostClient.api.createPost({
                        channel_id: channel.id,
                        root_id: rootPost.id,
                        message: `Integration reply ${suffix}`,
                    });
                    return { adminClient, teamId: team.id, channelId: channel.id, rootPost, replyPost };
                } catch (error) {
                    await adminClient.api.deleteTeam(team.id);
                    throw error;
                }
            }

            it('should return the thread posts with usernames and creation times', async () => {
                const fixture = await createThreadFixture();
                try {
                    const toolResult = await context.mcpClient.callTool({
                        name: 'read_thread',
                        arguments: { post_id: fixture.rootPost.id },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const output = outputOf(toolResult);
                    expect(output).toEqual({
                        rootPostId: fixture.rootPost.id,
                        posts: [
                            expectedPost(fixture.rootPost, context.user.username),
                            expectedPost(fixture.replyPost, context.user.username),
                        ],
                    });
                    expect(JSON.parse(textOf(toolResult))).toEqual(output);
                } finally {
                    await fixture.adminClient.api.deleteTeam(fixture.teamId);
                }
            });

            it('should return the whole thread when a reply post ID is requested', async () => {
                const fixture = await createThreadFixture();
                try {
                    const toolResult = await context.mcpClient.callTool({
                        name: 'read_thread',
                        arguments: { post_id: fixture.replyPost.id },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const output = outputOf(toolResult);
                    expect(output.rootPostId).toBe(fixture.rootPost.id);
                    expect(output.posts.map(post => post.postId)).toEqual([fixture.rootPost.id, fixture.replyPost.id]);
                } finally {
                    await fixture.adminClient.api.deleteTeam(fixture.teamId);
                }
            });
            it('should return every post when the thread spans more than one page', async () => {
                const fixture = await createThreadFixture();
                try {
                    const extraReplyCount = 60;
                    for (let index = 0; index < extraReplyCount; index += 1) {
                        await context.mattermostClient.api.createPost({
                            channel_id: fixture.channelId,
                            root_id: fixture.rootPost.id,
                            message: `Integration bulk reply ${index}`,
                        });
                    }

                    const toolResult = await context.mcpClient.callTool({
                        name: 'read_thread',
                        arguments: { post_id: fixture.rootPost.id },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const output = outputOf(toolResult);
                    const expectedPostCount = 2 + extraReplyCount;
                    expect(output.posts).toHaveLength(expectedPostCount);
                    expect(new Set(output.posts.map(post => post.postId)).size).toBe(expectedPostCount);
                    expect(output.posts[0]?.postId).toBe(fixture.rootPost.id);
                } finally {
                    await fixture.adminClient.api.deleteTeam(fixture.teamId);
                }
            });
        },
    ),
);
