import type { Post } from '@mattermost/types/posts';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { resolveUser, userRefFields } from '../resolve.js';
import { idSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.strictObject({
    ...userRefFields,
    message: z.string().min(1).describe('Message in Mattermost Markdown'),
    root_id: idSchema.optional().describe('Optional root post ID for a reply'),
});
type SendDmInput = z.infer<typeof inputSchema>;

export const SendDmOutputSchema = z.strictObject({
    postId: idSchema.describe('The created post ID'),
});
export type SendDmOutput = z.infer<typeof SendDmOutputSchema>;

export class SendDmTool extends Tool<SendDmInput, SendDmOutput, StructuredToolResult<SendDmOutput>> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'send_dm',
            description:
                'Send a direct message to one Mattermost user. Identify the recipient by user_id or username (login name).',
            inputSchema,
            outputSchema: SendDmOutputSchema,
            handler: sendDm,
        });
    }
}

async function sendDm(
    client: MattermostClient,
    { message, root_id, ...userRef }: SendDmInput,
): Promise<StructuredToolResult<SendDmOutput>> {
    const user_id = await resolveUser(client, userRef);
    const me = await client.api.getMe();
    const channel = await client.api.createDirectChannel([me.id, user_id]);
    const post: Post = await client.api.createPost({
        channel_id: channel.id,
        message,
        ...(root_id === undefined ? {} : { root_id }),
    });
    return toolStructuredResult({ postId: post.id });
}
