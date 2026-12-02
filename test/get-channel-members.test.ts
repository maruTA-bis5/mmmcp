import type { ChannelMembership } from '@mattermost/types/channels';
import type { UserProfile } from '@mattermost/types/users';
import { describe, expect, it, vi } from 'vitest';

import type { MattermostClient } from '../src/mattermost/client.js';
import { type GetChannelMembersOutput, GetChannelMembersTool } from '../src/tools/channels/get-channel-members.js';

interface FakeClientOptions {
    members: ChannelMembership[];
    profiles?: UserProfile[];
    memberCount?: number;
    profileLookupError?: Error;
    statsError?: Error;
}

interface ToolInput {
    channel_id: string;
    page?: number;
    per_page?: number;
}

function fakeClient({
    members,
    profiles = [],
    memberCount = members.length,
    profileLookupError,
    statsError,
}: FakeClientOptions) {
    const api = {
        getChannelMembers: vi.fn(async (_channelId: string, _page: number, _perPage: number) => members),
        getChannelStats: vi.fn(async (_channelId: string) => {
            if (statsError) {
                throw statsError;
            }
            return { member_count: memberCount };
        }),
        getProfilesByIds: vi.fn(async (_userIds: string[]) => {
            if (profileLookupError) {
                throw profileLookupError;
            }
            return profiles;
        }),
    };

    return { client: { api } as unknown as MattermostClient, api };
}

function channelMembership(userId: string): ChannelMembership {
    return { channel_id: 'channel-id', user_id: userId, roles: 'channel_user' } as ChannelMembership;
}

function userProfile(id: string, username: string): UserProfile {
    return { id, username } as UserProfile;
}

function runTool(client: MattermostClient, input: ToolInput) {
    const tool = new GetChannelMembersTool(client);
    return tool.definition.handler(client, input as never);
}

describe('get_channel_members tool', () => {
    it('rejects invalid pagination values and unknown inputs', () => {
        const { client } = fakeClient({ members: [] });
        const { inputSchema } = new GetChannelMembersTool(client).definition;

        expect(inputSchema.safeParse({ channel_id: 'channel-id', page: -1 }).success).toBe(false);
        expect(inputSchema.safeParse({ channel_id: 'channel-id', per_page: 201 }).success).toBe(false);
        expect(inputSchema.safeParse({ channel_id: 'channel-id', unexpected: true }).success).toBe(false);
    });

    it('returns structured members, resolves usernames, and deduplicates profile lookups', async () => {
        const { client, api } = fakeClient({
            members: [channelMembership('user-1'), channelMembership('user-2'), channelMembership('user-1')],
            profiles: [userProfile('user-1', 'alice')],
            memberCount: 3,
        });

        const result = await runTool(client, { channel_id: 'channel-id', per_page: 3 });

        const expected: GetChannelMembersOutput = {
            channelId: 'channel-id',
            members: [
                { userId: 'user-1', username: 'alice', roles: 'channel_user' },
                { userId: 'user-2', username: 'user-2', roles: 'channel_user' },
                { userId: 'user-1', username: 'alice', roles: 'channel_user' },
            ],
            page: 0,
            perPage: 3,
            hasNext: false,
        };
        expect(result.structuredContent).toEqual(expected);
        expect(api.getChannelMembers).toHaveBeenCalledWith('channel-id', 0, 3);
        expect(api.getProfilesByIds).toHaveBeenCalledTimes(1);
        expect(api.getProfilesByIds).toHaveBeenCalledWith(['user-1', 'user-2']);
        expect(api.getChannelStats).toHaveBeenCalledWith('channel-id');
    });

    it('returns the next page based on the channel member count', async () => {
        const { client, api } = fakeClient({
            members: [channelMembership('user-1'), channelMembership('user-2')],
            memberCount: 3,
        });

        const result = await runTool(client, { channel_id: 'channel-id', page: 0, per_page: 2 });

        expect(result.structuredContent).toMatchObject({
            channelId: 'channel-id',
            page: 0,
            perPage: 2,
            hasNext: true,
            nextPage: 1,
        });
        expect(api.getChannelStats).toHaveBeenCalledWith('channel-id');
    });

    it('omits nextPage on the last page', async () => {
        const { client } = fakeClient({
            members: [channelMembership('user-1'), channelMembership('user-2')],
            memberCount: 4,
        });

        const result = await runTool(client, { channel_id: 'channel-id', page: 1, per_page: 2 });

        expect(result.structuredContent).toMatchObject({
            channelId: 'channel-id',
            page: 1,
            perPage: 2,
            hasNext: false,
        });
        expect(result.structuredContent).not.toHaveProperty('nextPage');
    });

    it('does not return a next page when the returned page is short', async () => {
        const { client, api } = fakeClient({
            members: [channelMembership('user-1')],
            memberCount: 100,
        });

        const result = await runTool(client, { channel_id: 'channel-id', page: 0, per_page: 2 });

        expect(result.structuredContent).toMatchObject({
            channelId: 'channel-id',
            page: 0,
            perPage: 2,
            hasNext: false,
        });
        expect(result.structuredContent).not.toHaveProperty('nextPage');
        expect(api.getChannelStats).toHaveBeenCalledWith('channel-id');
    });

    it('uses the default pagination values and skips profile and stats lookups for an empty channel', async () => {
        const { client, api } = fakeClient({ members: [], memberCount: 10 });

        const result = await runTool(client, { channel_id: 'channel-id' });

        expect(api.getChannelMembers).toHaveBeenCalledWith('channel-id', 0, 60);
        expect(api.getProfilesByIds).not.toHaveBeenCalled();
        expect(api.getChannelStats).not.toHaveBeenCalled();
        expect(result.structuredContent).toEqual({
            channelId: 'channel-id',
            members: [],
            page: 0,
            perPage: 60,
            hasNext: false,
        });
    });

    it('falls back to the user ID when the profile lookup fails', async () => {
        const { client } = fakeClient({
            members: [channelMembership('user-1')],
            profileLookupError: new Error('profile lookup failed'),
        });

        const result = await runTool(client, { channel_id: 'channel-id' });

        expect(result.structuredContent.members).toEqual([
            { userId: 'user-1', username: 'user-1', roles: 'channel_user' },
        ]);
    });

    it('falls back to a full-page continuation when channel stats cannot be loaded', async () => {
        const { client } = fakeClient({
            members: [channelMembership('user-1'), channelMembership('user-2')],
            statsError: new Error('channel stats unavailable'),
        });

        const result = await runTool(client, { channel_id: 'channel-id', per_page: 2 });

        expect(result.structuredContent).toMatchObject({
            channelId: 'channel-id',
            page: 0,
            perPage: 2,
            hasNext: true,
            nextPage: 1,
        });
        expect(result.structuredContent.members).toHaveLength(2);
    });
});
