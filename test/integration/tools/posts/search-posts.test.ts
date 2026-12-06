import { randomUUID } from 'node:crypto';
import type { Post } from '@mattermost/types/posts';
import type { Team } from '@mattermost/types/teams';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { MattermostClient } from '../../../../src/mattermost/client.js';
import { type SearchPostsOutput, SearchPostsTool } from '../../../../src/tools/posts/search-posts.js';
import { getAdminAccessToken, getMattermostUrl } from '../../testShared.js';
import { withNameFixture } from '../nameFixture.js';
import { expectToolResultIsError, toolTest } from '../toolstestlib.js';

interface SearchFixture {
    adminClient: MattermostClient;
    teamId: string;
    firstChannelName: string;
    posts: Post[];
}

function outputOf(toolResult: CallToolResult): SearchPostsOutput {
    return toolResult.structuredContent as SearchPostsOutput;
}

function textOf(toolResult: CallToolResult): string {
    return toolResult.content?.find(content => content.type === 'text')?.text ?? '';
}

describe(
    'search_posts tool',
    toolTest(
        client => new SearchPostsTool(client),
        context => {
            async function createSearchFixture(searchTerm: string): Promise<SearchFixture> {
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
                    const user = await adminClient.api.getUserByUsername('general');
                    await adminClient.api.addToTeam(team.id, user.id);
                    const firstChannel = await adminClient.api.createChannel({
                        team_id: team.id,
                        name: `integration-search-a-${suffix}`,
                        display_name: `Integration Search A ${suffix}`,
                        type: 'O',
                    });
                    const secondChannel = await adminClient.api.createChannel({
                        team_id: team.id,
                        name: `integration-search-b-${suffix}`,
                        display_name: `Integration Search B ${suffix}`,
                        type: 'O',
                    });
                    await adminClient.api.addToChannel(user.id, firstChannel.id);
                    await adminClient.api.addToChannel(user.id, secondChannel.id);
                    const posts = [
                        await context.mattermostClient.api.createPost({
                            channel_id: firstChannel.id,
                            message: `${searchTerm} alpha`,
                        }),
                        await context.mattermostClient.api.createPost({
                            channel_id: firstChannel.id,
                            message: `${searchTerm} beta`,
                        }),
                        await context.mattermostClient.api.createPost({
                            channel_id: secondChannel.id,
                            message: `${searchTerm} alpha`,
                        }),
                    ];
                    return { adminClient, teamId: team.id, firstChannelName: firstChannel.name, posts };
                } catch (error) {
                    await adminClient.api.deleteTeam(team.id);
                    throw error;
                }
            }

            it('should return the matching posts with usernames and creation times', async () => {
                const searchTerm = `searchable-post-${Date.now().toString(36)}`;
                const fixture = await createSearchFixture(searchTerm);
                try {
                    const toolResult = await context.mcpClient.callTool({
                        name: 'search_posts',
                        arguments: { team_id: fixture.teamId, terms: searchTerm },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    const output = outputOf(toolResult);
                    expect(output.posts.map(post => post.postId).sort()).toEqual(
                        fixture.posts.map(post => post.id).sort(),
                    );
                    for (const post of fixture.posts) {
                        expect(output.posts.find(result => result.postId === post.id)).toEqual({
                            postId: post.id,
                            channelId: post.channel_id,
                            username: 'general',
                            message: post.message,
                            createAt: post.create_at,
                        });
                    }
                    expect(JSON.parse(textOf(toolResult))).toEqual(output);
                } finally {
                    await fixture.adminClient.api.deleteTeam(fixture.teamId);
                }
            });

            it('should accept pagination parameters', async () => {
                const searchTerm = `searchable-post-page-${Date.now().toString(36)}`;
                const fixture = await createSearchFixture(searchTerm);
                try {
                    const firstPage = await context.mcpClient.callTool({
                        name: 'search_posts',
                        arguments: { team_id: fixture.teamId, terms: searchTerm, page: 0, per_page: 2 },
                    });
                    const secondPage = await context.mcpClient.callTool({
                        name: 'search_posts',
                        arguments: { team_id: fixture.teamId, terms: searchTerm, page: 1, per_page: 2 },
                    });

                    expectToolResultIsError(firstPage).toBeFalsy();
                    expectToolResultIsError(secondPage).toBeFalsy();
                    // Mattermost only honours paging when Elasticsearch is configured.
                    // Without it, page 0 returns every match and later pages return none,
                    // so only paging-agnostic invariants are asserted here.
                    const firstPagePostIds = outputOf(firstPage).posts.map(post => post.postId);
                    const secondPagePostIds = outputOf(secondPage).posts.map(post => post.postId);
                    const matchedPostIds = fixture.posts.map(post => post.id);
                    for (const postId of [...firstPagePostIds, ...secondPagePostIds]) {
                        expect(matchedPostIds).toContain(postId);
                    }
                    expect(firstPagePostIds.filter(postId => secondPagePostIds.includes(postId))).toHaveLength(0);
                } finally {
                    await fixture.adminClient.api.deleteTeam(fixture.teamId);
                }
            });

            it('should narrow the results with channel and exclusion filters', async () => {
                const searchTerm = `searchable-post-filter-${Date.now().toString(36)}`;
                const fixture = await createSearchFixture(searchTerm);
                try {
                    const inChannel = await context.mcpClient.callTool({
                        name: 'search_posts',
                        arguments: {
                            team_id: fixture.teamId,
                            terms: searchTerm,
                            filters: { in: [fixture.firstChannelName] },
                        },
                    });
                    const excluded = await context.mcpClient.callTool({
                        name: 'search_posts',
                        arguments: {
                            team_id: fixture.teamId,
                            terms: searchTerm,
                            filters: { not: ['beta'] },
                        },
                    });

                    expectToolResultIsError(inChannel).toBeFalsy();
                    expectToolResultIsError(excluded).toBeFalsy();
                    expect(
                        outputOf(inChannel)
                            .posts.map(post => post.message)
                            .sort(),
                    ).toEqual([`${searchTerm} alpha`, `${searchTerm} beta`]);
                    expect(
                        outputOf(excluded)
                            .posts.map(post => post.message)
                            .sort(),
                    ).toEqual([`${searchTerm} alpha`, `${searchTerm} alpha`]);
                } finally {
                    await fixture.adminClient.api.deleteTeam(fixture.teamId);
                }
            });

            it('should resolve relative dates into absolute ones', async () => {
                const searchTerm = `searchable-post-date-${Date.now().toString(36)}`;
                const fixture = await createSearchFixture(searchTerm);
                try {
                    const afterYesterday = await context.mcpClient.callTool({
                        name: 'search_posts',
                        arguments: {
                            team_id: fixture.teamId,
                            terms: searchTerm,
                            time_zone_offset: 0,
                            filters: { after: 'yesterday' },
                        },
                    });
                    const beforeYesterday = await context.mcpClient.callTool({
                        name: 'search_posts',
                        arguments: {
                            team_id: fixture.teamId,
                            terms: searchTerm,
                            time_zone_offset: 0,
                            filters: { before: 'yesterday' },
                        },
                    });

                    expectToolResultIsError(afterYesterday).toBeFalsy();
                    expectToolResultIsError(beforeYesterday).toBeFalsy();
                    expect(
                        outputOf(afterYesterday)
                            .posts.map(post => post.postId)
                            .sort(),
                    ).toEqual(fixture.posts.map(post => post.id).sort());
                    expect(outputOf(beforeYesterday).posts).toEqual([]);
                } finally {
                    await fixture.adminClient.api.deleteTeam(fixture.teamId);
                }
            });

            it('should return an empty post list when nothing matches', async () => {
                const searchTerm = `searchable-post-none-${Date.now().toString(36)}`;
                const fixture = await createSearchFixture(searchTerm);
                try {
                    const toolResult = await context.mcpClient.callTool({
                        name: 'search_posts',
                        arguments: { team_id: fixture.teamId, terms: `${searchTerm}-unmatched` },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    expect(toolResult.structuredContent).toEqual({ posts: [] });
                } finally {
                    await fixture.adminClient.api.deleteTeam(fixture.teamId);
                }
            });

            it('should identify the team by team_name', () =>
                withNameFixture(async ({ team, channel, adminClient }) => {
                    const term = `byname${Date.now().toString(36)}`;
                    const post = await adminClient.api.createPost({ channel_id: channel.id, message: term });
                    const toolResult = await context.mcpClient.callTool({
                        name: 'search_posts',
                        arguments: { team_name: team.name, terms: term },
                    });

                    expectToolResultIsError(toolResult).toBeFalsy();
                    expect(outputOf(toolResult).posts.map(p => p.postId)).toContain(post.id);
                }));
        },
    ),
);
