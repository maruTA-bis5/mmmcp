import type { Post } from '@mattermost/types/posts';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';
import { ValidationError } from '../../utils/errors.js';

import { resolveUsers } from '../resolve.js';
import { idSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const MIN_RECIPIENTS = 2;
const MAX_RECIPIENTS = 7;

const inputSchema = z.strictObject({
    user_ids: z
        .array(idSchema)
        .max(50)
        .optional()
        .describe(
            'Recipient user IDs. Combined with usernames; at least two distinct recipients (2 to 7) are required in total. The authenticated user is included automatically.',
        ),
    usernames: z
        .array(z.string().min(1))
        .max(50)
        .optional()
        .describe(
            'Recipient usernames (login names, with or without a leading "@"), not display names. Combined with user_ids; duplicates are ignored.',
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
            description:
                'Send a group direct message. The authenticated user is included automatically. Identify recipients by user_ids and/or usernames (login names); 2 to 7 distinct recipients are required in total.',
            inputSchema,
            outputSchema: SendGroupMessageOutputSchema,
            handler: sendGroupMessage,
        });
    }
}

async function sendGroupMessage(
    client: MattermostClient,
    { user_ids, usernames, message, root_id }: SendGroupMessageInput,
): Promise<StructuredToolResult<SendGroupMessageOutput>> {
    if ((user_ids ?? []).length === 0 && (usernames ?? []).length === 0) {
        throw new ValidationError('Specify recipients with user_ids and/or usernames.');
    }
    const resolved = await resolveUsers(client, { user_ids, usernames });
    const me = await client.api.getMe();
    const recipients = resolved.filter(id => id !== me.id);
    if (recipients.length < MIN_RECIPIENTS || recipients.length > MAX_RECIPIENTS) {
        throw new ValidationError(
            `A group message requires ${MIN_RECIPIENTS} to ${MAX_RECIPIENTS} distinct recipients other than the authenticated user, but ${recipients.length} were given.`,
        );
    }
    const channel = await client.api.createGroupChannel(uniqueUserIds([me.id, ...recipients]));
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
