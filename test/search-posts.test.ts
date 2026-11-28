import type { Post, PostSearchResults } from '@mattermost/types/posts';
import type { UserProfile } from '@mattermost/types/users';
import { describe, expect, it } from 'vitest';

import type { MattermostClient } from '../src/mattermost/client.js';
import { type SearchPostsOutput, SearchPostsTool } from '../src/tools/posts/search-posts.js';
import type { ToolResult } from '../src/tools/shared.js';

interface RecordedSearch {
    teamId: string;
    params: Record<string, unknown>;
}

function fakeClient(searches: RecordedSearch[], results: Partial<PostSearchResults> = {}): MattermostClient {
    return {
        api: {
            searchPostsWithParams: async (teamId: string, params: Record<string, unknown>) => {
                searches.push({ teamId, params });
                return { order: [], posts: {}, matches: {}, ...results };
            },
            getProfilesByIds: async (): Promise<UserProfile[]> => [],
        },
    } as unknown as MattermostClient;
}

async function runTool(client: MattermostClient, input: Record<string, unknown>): Promise<ToolResult> {
    const tool = new SearchPostsTool(client);
    return tool.definition.handler(client, input as never);
}

describe('search_posts tool request building', () => {
    it('should convert structured filters into Mattermost search modifiers', async () => {
        const searches: RecordedSearch[] = [];

        await runTool(fakeClient(searches), {
            team_id: 'team-id',
            terms: 'needle',
            filters: {
                from: ['general', 'user-id'],
                in: ['town-square'],
                not: ['draft', 'two words'],
                on: '2024-01-31',
                before: 'today',
                after: '2023-12-01',
            },
        });

        expect(searches).toEqual([
            {
                teamId: 'team-id',
                params: {
                    terms: 'needle from:general from:user-id in:town-square -draft -"two words" on:2024-01-31 before:today after:2023-12-01',
                },
            },
        ]);
    });

    it('should send only terms when no optional parameter is supplied', async () => {
        const searches: RecordedSearch[] = [];

        await runTool(fakeClient(searches), { team_id: 'team-id', terms: 'needle' });

        expect(searches[0]?.params).toEqual({ terms: 'needle' });
    });

    it('should forward the search parameters that Mattermost accepts', async () => {
        const searches: RecordedSearch[] = [];

        await runTool(fakeClient(searches), {
            team_id: 'team-id',
            terms: 'needle',
            is_or_search: true,
            include_deleted_channels: true,
            time_zone_offset: -540,
            page: 2,
            per_page: 50,
        });

        expect(searches[0]?.params).toEqual({
            terms: 'needle',
            is_or_search: true,
            include_deleted_channels: true,
            time_zone_offset: -540,
            page: 2,
            per_page: 50,
        });
    });

    it('should return an empty post list when the search has no result', async () => {
        const result = await runTool(fakeClient([]), { team_id: 'team-id', terms: 'needle' });

        expect(result.structuredContent).toEqual({ posts: [] });
    });

    it('should return search posts in result order with usernames and creation times', async () => {
        const firstPost = fakePost({
            id: 'post-1',
            channel_id: 'channel-1',
            user_id: 'user-1',
            message: 'first',
            create_at: 1,
        });
        const secondPost = fakePost({
            id: 'post-2',
            channel_id: 'channel-2',
            user_id: 'user-2',
            message: 'second',
            create_at: 2,
        });
        const client = {
            api: {
                searchPostsWithParams: async () => ({
                    order: ['post-2', 'post-1'],
                    posts: { 'post-1': firstPost, 'post-2': secondPost },
                    matches: {},
                }),
                getProfilesByIds: async (): Promise<UserProfile[]> => [
                    fakeUserProfile({ id: 'user-1', username: 'general' }),
                ],
            },
        } as unknown as MattermostClient;

        const result = await runTool(client, { team_id: 'team-id', terms: 'needle' });

        const expected: SearchPostsOutput = {
            posts: [
                { postId: 'post-2', channelId: 'channel-2', username: 'user-2', message: 'second', createAt: 2 },
                { postId: 'post-1', channelId: 'channel-1', username: 'general', message: 'first', createAt: 1 },
            ],
        };
        expect(result.structuredContent).toEqual(expected);
    });
});

function fakePost(overrides: Partial<Post>): Post {
    return {
        id: 'post-id',
        create_at: 1,
        update_at: 1,
        delete_at: 0,
        edit_at: 0,
        user_id: 'user-id',
        channel_id: 'channel-id',
        root_id: '',
        original_id: '',
        message: '',
        type: '',
        props: {},
        hashtags: '',
        pending_post_id: '',
        reply_count: 0,
        metadata: {},
        ...overrides,
    } as Post;
}

function fakeUserProfile(overrides: Partial<UserProfile>): UserProfile {
    return { id: 'user-id', username: 'username', ...overrides } as UserProfile;
}
