import type { Post } from '@mattermost/types/posts';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { channelRefFields, resolveChannel } from '../resolve.js';
import { idSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.strictObject({
    ...channelRefFields,
    message: z.string().min(1).describe('Post message in Mattermost Markdown'),
    root_id: idSchema.optional().describe('Optional root post ID for a reply'),
});
type CreatePostInput = z.infer<typeof inputSchema>;

export const CreatePostOutputSchema = z.strictObject({
    postId: idSchema.describe('The created post ID'),
});
export type CreatePostOutput = z.infer<typeof CreatePostOutputSchema>;

export class CreatePostTool extends Tool<CreatePostInput, CreatePostOutput, StructuredToolResult<CreatePostOutput>> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'create_post',
            description:
                'Create a post in a Mattermost channel or thread. Identify the channel by channel_id, or by channel_name (URL name / slug) together with team_id or team_name.',
            inputSchema,
            outputSchema: CreatePostOutputSchema,
            handler: createPost,
        });
    }
}

async function createPost(
    client: MattermostClient,
    { message, root_id, ...channelRef }: CreatePostInput,
): Promise<StructuredToolResult<CreatePostOutput>> {
    const { channel_id } = await resolveChannel(client, channelRef);
    const post: Post = await client.api.createPost({
        channel_id,
        message,
        ...(root_id === undefined ? {} : { root_id }),
    });
    return toolStructuredResult({ postId: post.id });
}
