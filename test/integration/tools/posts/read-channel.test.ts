import { randomUUID } from 'node:crypto';
import type { Post, PostList } from '@mattermost/types/posts';
import type { Team } from '@mattermost/types/teams';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { MattermostClient } from '../../../../src/mattermost/client.js';
import { type ReadChannelOutput, ReadChannelTool } from '../../../../src/tools/posts/read-channel.js';
import { getAdminAccessToken, getMattermostUrl } from '../../testShared.js';
import { withNameFixture } from '../nameFixture.js';
import { expectToolResultIsError, toolTest } from '../toolstestlib.js';

interface ChannelFixture {
    adminClient: MattermostClient;
    channelId: string;
    teamId: string;
}

function postsOf(postList: PostList): Post[] {
    return postList.order.map(postId => postList.posts[postId]).filter((post): post is Post => post !== undefined);
}

function outputOf(toolResult: CallToolResult): ReadChannelOutput {
    return toolResult.structuredContent as ReadChannelOutput;
}

function textOf(toolResult: CallToolResult): string {
    return toolResult.content?.find(content => content.type === 'text')?.text ?? '';
}

async function createChannelWithPosts(postCount: number, userId: string): Promise<ChannelFixture> {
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
    const channel = await adminClient.api.createChannel({
        team_id: team.id,
        name: `integration-channel-${suffix}`,
        display_name: `Integration Channel ${suffix}`,
        type: 'O',
    });
    await adminClient.api.addToTeam(team.id, userId);
    await adminClient.api.addToChannel(userId, channel.id);
    for (let index = 0; index < postCount; index++) {
        await adminClient.api.createPost({ channel_id: channel.id, message: `Integration post ${suffix} ${index}` });
    }
    return { adminClient, channelId: channel.id, teamId: team.id };
}

describe(
    'read_channel tool',
    toolTest(
        client => new ReadChannelTool(client),
        context => {
            it('should return recent posts in a Mattermost channel', async () => {
                const fixture = await createChannelWithPosts(1, context.user.id);
                try {
                    const toolResult = await context.mcpClient.callTool({
                        name: 'read_channel',
                        arguments: { channel_id: fixture.channelId },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const expectedPosts = postsOf(await fixture.adminClient.api.getPosts(fixture.channelId)).map(
                        post => ({ postId: post.id, userId: post.user_id, message: post.message }),
                    );
                    const output = outputOf(toolResult);
                    expect(output).toEqual({ posts: expectedPosts });
                    expect(JSON.parse(textOf(toolResult))).toEqual(output);
                } finally {
                    await fixture.adminClient.api.deleteTeam(fixture.teamId);
                }
            });

            it('should include thread metadata when fetch_threads is true', async () => {
                const fixture = await createChannelWithPosts(0, context.user.id);
                try {
                    const root = await fixture.adminClient.api.createPost({
                        channel_id: fixture.channelId,
                        message: 'Integration thread root',
                    });
                    await fixture.adminClient.api.createPost({
                        channel_id: fixture.channelId,
                        root_id: root.id,
                        message: 'Integration thread reply',
                    });

                    const withThreads = await context.mcpClient.callTool({
                        name: 'read_channel',
                        arguments: { channel_id: fixture.channelId, fetch_threads: true },
                    });
                    const withoutThreads = await context.mcpClient.callTool({
                        name: 'read_channel',
                        arguments: { channel_id: fixture.channelId },
                    });

                    expectToolResultIsError(withThreads).toBeFalsy();
                    expectToolResultIsError(withoutThreads).toBeFalsy();

                    const threadedPosts = outputOf(withThreads).posts;
                    const threadedRoot = threadedPosts.find(post => post.postId === root.id);
                    expect(threadedRoot?.replyCount).toBe(1);
                    expect(threadedRoot?.lastReplyAt).toBeGreaterThan(0);
                    expect(threadedRoot?.participants?.length).toBeGreaterThan(0);
                    expect(threadedRoot?.isFollowing).toBeTypeOf('boolean');
                    expect(threadedPosts.map(post => post.message)).not.toContain('Integration thread reply');

                    const plainRoot = outputOf(withoutThreads).posts.find(post => post.postId === root.id);
                    expect(plainRoot).not.toHaveProperty('replyCount');
                    expect(plainRoot).not.toHaveProperty('lastReplyAt');
                    expect(plainRoot).not.toHaveProperty('participants');
                    expect(plainRoot).not.toHaveProperty('isFollowing');
                } finally {
                    await fixture.adminClient.api.deleteTeam(fixture.teamId);
                }
            });

            it('should page through channel posts with page and per_page', async () => {
                const fixture = await createChannelWithPosts(5, context.user.id);
                try {
                    const firstPage = await context.mcpClient.callTool({
                        name: 'read_channel',
                        arguments: { channel_id: fixture.channelId, page: 0, per_page: 2 },
                    });
                    const secondPage = await context.mcpClient.callTool({
                        name: 'read_channel',
                        arguments: { channel_id: fixture.channelId, page: 1, per_page: 2 },
                    });

                    expectToolResultIsError(firstPage).toBeFalsy();
                    expectToolResultIsError(secondPage).toBeFalsy();

                    const expectedFirstPage = postsOf(await fixture.adminClient.api.getPosts(fixture.channelId, 0, 2));
                    const expectedSecondPage = postsOf(await fixture.adminClient.api.getPosts(fixture.channelId, 1, 2));
                    const firstPageMessages = outputOf(firstPage).posts.map(post => post.message);
                    const secondPageMessages = outputOf(secondPage).posts.map(post => post.message);

                    expect(firstPageMessages).toEqual(expectedFirstPage.map(post => post.message));
                    expect(secondPageMessages).toEqual(expectedSecondPage.map(post => post.message));
                    expect(firstPageMessages).lengthOf(2);
                    expect(secondPageMessages).lengthOf(2);
                    expect(firstPageMessages).not.toEqual(secondPageMessages);
                } finally {
                    await fixture.adminClient.api.deleteTeam(fixture.teamId);
                }
            });

            it('should identify the channel by channel_name and team_name', () =>
                withNameFixture(context.user, async ({ team, channel, adminClient }) => {
                    const post = await adminClient.api.createPost({
                        channel_id: channel.id,
                        message: 'Integration post by name',
                    });
                    const toolResult = await context.mcpClient.callTool({
                        name: 'read_channel',
                        arguments: { channel_name: channel.name, team_name: team.name },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    expect(outputOf(toolResult).posts.map(p => p.postId)).toContain(post.id);
                }));
        },
    ),
);
