import type { ChannelMembership } from '@mattermost/types/channels';
import type { UserProfile } from '@mattermost/types/users';
import { describe, expect, it, vi } from 'vitest';

import type { MattermostClient } from '../src/mattermost/client.js';
import { type GetChannelMembersOutput, GetChannelMembersTool } from '../src/tools/channels/get-channel-members.js';

interface FakeClientOptions {
    memberPages?: Record<string, ChannelMembership[]>;
    memberLookupErrors?: Record<string, Error>;
    profiles?: UserProfile[];
    profileLookupError?: Error;
}

interface ToolInput {
    channel_id: string;
    page?: number;
    per_page?: number;
}

function fakeClient({
    memberPages = {},
    memberLookupErrors = {},
    profiles = [],
    profileLookupError,
}: FakeClientOptions = {}) {
    const api = {
        getChannelMembers: vi.fn(async (channelId: string, page: number, perPage: number) => {
            const requestKey = memberRequestKey(channelId, page, perPage);
            if (memberLookupErrors[requestKey]) {
                throw memberLookupErrors[requestKey];
            }
            return memberPages[requestKey] ?? [];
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

function memberRequestKey(channelId: string, page: number, perPage: number): string {
    return `${channelId}:${page}:${perPage}`;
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
        const { client } = fakeClient();
        const { inputSchema } = new GetChannelMembersTool(client).definition;

        expect(inputSchema.safeParse({ channel_id: 'channel-id', page: -1 }).success).toBe(false);
        expect(inputSchema.safeParse({ channel_id: 'channel-id', per_page: 201 }).success).toBe(false);
        expect(inputSchema.safeParse({ channel_id: 'channel-id', unexpected: true }).success).toBe(false);
    });

    it('returns structured members, resolves usernames, and deduplicates profile lookups', async () => {
        const { client, api } = fakeClient({
            memberPages: {
                [memberRequestKey('channel-id', 0, 3)]: [
                    channelMembership('user-1'),
                    channelMembership('user-2'),
                    channelMembership('user-1'),
                ],
            },
            profiles: [userProfile('user-1', 'alice')],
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
        expect(api.getChannelMembers).toHaveBeenNthCalledWith(1, 'channel-id', 0, 3);
        expect(api.getChannelMembers).toHaveBeenNthCalledWith(2, 'channel-id', 1, 3);
        expect(api.getProfilesByIds).toHaveBeenCalledTimes(1);
        expect(api.getProfilesByIds).toHaveBeenCalledWith(['user-1', 'user-2']);
    });

    it('returns the next page when a subsequent membership page is non-empty', async () => {
        const { client, api } = fakeClient({
            memberPages: {
                [memberRequestKey('channel-id', 0, 2)]: [channelMembership('user-1'), channelMembership('user-2')],
                [memberRequestKey('channel-id', 1, 2)]: [channelMembership('user-3')],
            },
        });

        const result = await runTool(client, { channel_id: 'channel-id', page: 0, per_page: 2 });

        expect(result.structuredContent).toMatchObject({
            channelId: 'channel-id',
            page: 0,
            perPage: 2,
            hasNext: true,
            nextPage: 1,
        });
        expect(api.getChannelMembers).toHaveBeenNthCalledWith(2, 'channel-id', 1, 2);
    });

    it('omits nextPage on the last page', async () => {
        const { client, api } = fakeClient({
            memberPages: {
                [memberRequestKey('channel-id', 1, 2)]: [channelMembership('user-1'), channelMembership('user-2')],
            },
        });

        const result = await runTool(client, { channel_id: 'channel-id', page: 1, per_page: 2 });

        expect(result.structuredContent).toMatchObject({
            channelId: 'channel-id',
            page: 1,
            perPage: 2,
            hasNext: false,
        });
        expect(result.structuredContent).not.toHaveProperty('nextPage');
        expect(api.getChannelMembers).toHaveBeenNthCalledWith(2, 'channel-id', 2, 2);
    });

    it('does not return a next page when the returned page is short', async () => {
        const { client, api } = fakeClient({
            memberPages: {
                [memberRequestKey('channel-id', 0, 2)]: [channelMembership('user-1')],
                [memberRequestKey('channel-id', 1, 2)]: [channelMembership('user-2')],
            },
        });

        const result = await runTool(client, { channel_id: 'channel-id', page: 0, per_page: 2 });

        expect(result.structuredContent).toMatchObject({
            channelId: 'channel-id',
            page: 0,
            perPage: 2,
            hasNext: false,
        });
        expect(result.structuredContent).not.toHaveProperty('nextPage');
        expect(api.getChannelMembers).toHaveBeenCalledTimes(1);
    });

    it('uses the default pagination values and skips profile lookup for an empty channel', async () => {
        const { client, api } = fakeClient();

        const result = await runTool(client, { channel_id: 'channel-id' });

        expect(api.getChannelMembers).toHaveBeenCalledWith('channel-id', 0, 60);
        expect(api.getChannelMembers).toHaveBeenCalledTimes(1);
        expect(api.getProfilesByIds).not.toHaveBeenCalled();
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
            memberPages: {
                [memberRequestKey('channel-id', 0, 60)]: [channelMembership('user-1')],
            },
            profileLookupError: new Error('profile lookup failed'),
        });

        const result = await runTool(client, { channel_id: 'channel-id' });

        expect(result.structuredContent.members).toEqual([
            { userId: 'user-1', username: 'user-1', roles: 'channel_user' },
        ]);
    });

    it('continues when look-ahead fails for a full page', async () => {
        const { client, api } = fakeClient({
            memberPages: {
                [memberRequestKey('channel-id', 0, 2)]: [channelMembership('user-1'), channelMembership('user-2')],
            },
            memberLookupErrors: {
                [memberRequestKey('channel-id', 1, 2)]: new Error('member lookup failed'),
            },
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
        expect(api.getChannelMembers).toHaveBeenNthCalledWith(2, 'channel-id', 1, 2);
    });

    it('includes a deactivated member from the next membership page', async () => {
        const deactivatedUserId = 'deactivated-user';
        const { client, api } = fakeClient({
            memberPages: {
                [memberRequestKey('channel-id', 0, 2)]: [channelMembership('user-1'), channelMembership('user-2')],
                [memberRequestKey('channel-id', 1, 2)]: [channelMembership(deactivatedUserId)],
            },
            profiles: [userProfile('user-1', 'alice'), userProfile('user-2', 'bob')],
        });

        const firstPage = await runTool(client, { channel_id: 'channel-id', page: 0, per_page: 2 });

        expect(firstPage.structuredContent).toMatchObject({
            channelId: 'channel-id',
            page: 0,
            perPage: 2,
            hasNext: true,
            nextPage: 1,
        });
        expect(api.getChannelMembers).toHaveBeenNthCalledWith(2, 'channel-id', 1, 2);

        const secondPage = await runTool(client, {
            channel_id: 'channel-id',
            page: firstPage.structuredContent.nextPage,
            per_page: firstPage.structuredContent.perPage,
        });

        expect(secondPage.structuredContent).toEqual({
            channelId: 'channel-id',
            members: [{ userId: deactivatedUserId, username: deactivatedUserId, roles: 'channel_user' }],
            page: 1,
            perPage: 2,
            hasNext: false,
        });
        expect(api.getChannelMembers).toHaveBeenNthCalledWith(3, 'channel-id', 1, 2);
    });
});
