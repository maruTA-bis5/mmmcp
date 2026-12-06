import type { ChannelMembership } from '@mattermost/types/channels';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { channelRefFields, resolveChannel, resolveUser, userRefFields } from '../resolve.js';
import { idSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.strictObject({
    ...channelRefFields,
    ...userRefFields,
    post_root_id: idSchema.optional().describe('Optional thread root post ID'),
});
type AddUserToChannelInput = z.infer<typeof inputSchema>;

export const AddUserToChannelOutputSchema = z.strictObject({
    channelId: idSchema.describe('The ID of the channel'),
    userId: idSchema.describe('The ID of the user added'),
});
export type AddUserToChannelOutput = z.infer<typeof AddUserToChannelOutputSchema>;

export class AddUserToChannelTool extends Tool<
    AddUserToChannelInput,
    AddUserToChannelOutput,
    StructuredToolResult<AddUserToChannelOutput>
> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'add_user_to_channel',
            description:
                'Add a user to a Mattermost channel. Identify the channel by channel_id, or by channel_name (URL name / slug) together with team_id or team_name. Identify the user by user_id or username (login name).',
            inputSchema,
            outputSchema: AddUserToChannelOutputSchema,
            handler: addUserToChannel,
        });
    }
}

async function addUserToChannel(
    client: MattermostClient,
    { post_root_id, user_id: userId, username, ...channelRef }: AddUserToChannelInput,
): Promise<StructuredToolResult<AddUserToChannelOutput>> {
    const { channel_id } = await resolveChannel(client, channelRef);
    const user_id = await resolveUser(client, { user_id: userId, username });
    const membership: ChannelMembership = await client.api.addToChannel(user_id, channel_id, post_root_id);
    return toolStructuredResult({ channelId: membership.channel_id, userId: membership.user_id });
}
