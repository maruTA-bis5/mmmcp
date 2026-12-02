import type { ChannelMembership } from '@mattermost/types/channels';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { idSchema, type PlainToolResult, paginationSchema, toolTextResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.object({ channel_id: idSchema.describe('Channel ID'), ...paginationSchema });
type GetChannelMembersInput = z.infer<typeof inputSchema>;

export class GetChannelMembersTool extends Tool<GetChannelMembersInput, never, PlainToolResult> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'get_channel_members',
            description: 'List members of a Mattermost channel.',
            inputSchema,
            handler: getChannelMembers,
        });
    }
}

async function getChannelMembers(
    client: MattermostClient,
    { channel_id, page, per_page }: GetChannelMembersInput,
): Promise<PlainToolResult> {
    const members: ChannelMembership[] = await client.api.getChannelMembers(channel_id, page, per_page);
    return toolTextResult(
        members
            .map(
                member =>
                    `User ID: ${member.user_id}\nChannel ID: ${member.channel_id}\nRoles: ${member.roles}\nChannel Admin: ${member.scheme_admin}\nChannel User: ${member.scheme_user}`,
            )
            .join('\n\n'),
    );
}
