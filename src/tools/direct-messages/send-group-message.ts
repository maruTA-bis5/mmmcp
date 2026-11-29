import type { Post } from '@mattermost/types/posts';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { idSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.strictObject({
    user_ids: z
        .array(idSchema)
        .min(2)
        .max(7)
        .describe(
            'Recipient user IDs; provide at least two recipients. The authenticated user is included automatically. Do not duplicate IDs.',
        ),
    message: z.string().min(1).describe('Message in Mattermost Markdown'),
    root_id: idSchema.optional().describe('Optional root post ID for a reply'),
});
type SendGroupMessageInput = z.infer<typeof inputSchema>;

export const SendGroupMessageOutputSchema = z.strictObject({
    postId: idSchema.describe('The created post ID'),
});
export type SendGroupMessageOutput = z.infer<typeof SendGroupMessageOutputSchema>;

export class SendGroupMessageTool extends Tool<
    SendGroupMessageInput,
    SendGroupMessageOutput,
    StructuredToolResult<SendGroupMessageOutput>
> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'send_group_message',
            description: 'Send a group direct message. The authenticated user is included automatically.',
            inputSchema,
            outputSchema: SendGroupMessageOutputSchema,
            handler: sendGroupMessage,
        });
    }
}

async function sendGroupMessage(
    client: MattermostClient,
    { user_ids, message, root_id }: SendGroupMessageInput,
): Promise<StructuredToolResult<SendGroupMessageOutput>> {
    const me = await client.api.getMe();
    const channel = await client.api.createGroupChannel(uniqueUserIds([me.id, ...user_ids]));
    const post: Post = await client.api.createPost({
        channel_id: channel.id,
        message,
        ...(root_id === undefined ? {} : { root_id }),
    });
    return toolStructuredResult({ postId: post.id });
}

function uniqueUserIds(userIds: string[]): string[] {
    return [...new Set(userIds)];
}
