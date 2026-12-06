import type { ChannelMembership } from '@mattermost/types/channels';
import type { UserProfile } from '@mattermost/types/users';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { channelRefFields, resolveChannel } from '../resolve.js';
import { idSchema, paginationSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.strictObject({
    ...channelRefFields,
    page: paginationSchema.page.default(0).describe('Zero-based page number. Defaults to 0.'),
    per_page: paginationSchema.per_page
        .default(60)
        .describe('Number of members per page. Defaults to 60. Reuse this value when requesting the next page.'),
});
type GetChannelMembersInput = z.infer<typeof inputSchema>;

export const GetChannelMemberSchema = z.strictObject({
    userId: idSchema.describe('The user ID'),
    username: z.string().min(1).describe('The username, or the user ID if the profile is unavailable'),
    roles: z
        .string()
        .describe(
            'The channel membership roles; may be empty for other members if the authenticated user cannot view channel roles',
        ),
});
export type GetChannelMember = z.infer<typeof GetChannelMemberSchema>;

export const GetChannelMembersOutputSchema = z.strictObject({
    channelId: idSchema.describe('The channel ID'),
    members: z.array(GetChannelMemberSchema).describe('Members on this page'),
    page: z.number().int().min(0).describe('Zero-based page number used for this result'),
    perPage: z.number().int().min(1).describe('Number of members requested per page'),
    hasNext: z
        .boolean()
        .describe('Whether another page is available. If true, request get_channel_members with page: nextPage.'),
    nextPage: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('When present, pass this as page to get_channel_members and reuse the same per_page value.'),
});
export type GetChannelMembersOutput = z.infer<typeof GetChannelMembersOutputSchema>;

export class GetChannelMembersTool extends Tool<
    GetChannelMembersInput,
    GetChannelMembersOutput,
    StructuredToolResult<GetChannelMembersOutput>
> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'get_channel_members',
            description:
                'List members of a Mattermost channel. Identify the channel by channel_id, or by channel_name (URL name / slug) together with team_id or team_name.',
            inputSchema,
            outputSchema: GetChannelMembersOutputSchema,
            handler: getChannelMembers,
        });
    }
}

async function getChannelMembers(
    client: MattermostClient,
    { page, per_page, ...channelRef }: GetChannelMembersInput,
): Promise<StructuredToolResult<GetChannelMembersOutput>> {
    const { channel_id } = await resolveChannel(client, channelRef);
    const currentPage = page ?? 0;
    const perPage = per_page ?? 60;
    const members: ChannelMembership[] = await client.api.getChannelMembers(channel_id, currentPage, perPage);
    const [usernames, hasNext] = await Promise.all([
        usernamesById(client, members),
        hasNextPage(client, channel_id, currentPage, perPage, members),
    ]);

    return toolStructuredResult({
        channelId: channel_id,
        members: members.map(member => ({
            userId: member.user_id,
            username: usernames.get(member.user_id) ?? member.user_id,
            roles: member.roles,
        })),
        page: currentPage,
        perPage,
        hasNext,
        ...(hasNext ? { nextPage: currentPage + 1 } : {}),
    });
}

async function hasNextPage(
    client: MattermostClient,
    channelId: string,
    page: number,
    perPage: number,
    members: ChannelMembership[],
): Promise<boolean> {
    if (members.length < perPage) {
        return false;
    }

    try {
        const nextMembers = await client.api.getChannelMembers(channelId, page + 1, perPage);
        return nextMembers.length > 0;
    } catch {
        return members.length === perPage;
    }
}

async function usernamesById(client: MattermostClient, members: ChannelMembership[]): Promise<Map<string, string>> {
    const userIds = [...new Set(members.map(member => member.user_id))];
    if (userIds.length === 0) {
        return new Map();
    }

    try {
        const profiles: UserProfile[] = await client.api.getProfilesByIds(userIds);
        return new Map(profiles.map(profile => [profile.id, profile.username]));
    } catch {
        return new Map();
    }
}
