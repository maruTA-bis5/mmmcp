import type { ChannelMembership } from '@mattermost/types/channels';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { idSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.strictObject({
    channel_id: idSchema.describe('Channel ID'),
    user_id: idSchema.describe('User ID'),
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
            description: 'Add a user to a Mattermost channel.',
            inputSchema,
            outputSchema: AddUserToChannelOutputSchema,
            handler: addUserToChannel,
        });
    }
}

async function addUserToChannel(
    client: MattermostClient,
    { channel_id, user_id, post_root_id }: AddUserToChannelInput,
): Promise<StructuredToolResult<AddUserToChannelOutput>> {
    const membership: ChannelMembership = await client.api.addToChannel(user_id, channel_id, post_root_id);
    return toolStructuredResult({ channelId: membership.channel_id, userId: membership.user_id });
}
