import type { ChannelMembership } from '@mattermost/types/channels';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { execute, idSchema, type ToolResult, toolTextResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.object({
    channel_id: idSchema.describe('Channel ID'),
    user_id: idSchema.describe('User ID'),
    post_root_id: idSchema.optional().describe('Optional thread root post ID'),
});
type AddUserToChannelInput = z.infer<typeof inputSchema>;

export class AddUserToChannelTool extends Tool<AddUserToChannelInput, unknown, ToolResult> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'add_user_to_channel',
            description: 'Add a user to a Mattermost channel.',
            inputSchema,
            handler: addUserToChannel,
        });
    }
}

async function addUserToChannel(
    client: MattermostClient,
    { channel_id, user_id, post_root_id }: AddUserToChannelInput,
): Promise<ToolResult> {
    return execute(async () => {
        const membership: ChannelMembership = await client.api.addToChannel(user_id, channel_id, post_root_id);
        return toolTextResult(`Channel ID: ${membership.channel_id}
User ID: ${membership.user_id}
Roles: ${membership.roles}`);
    });
}
