import type { Post, PostList } from '@mattermost/types/posts';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { idSchema, type PlainToolResult, paginationSchema, toolTextResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.object({
    channel_id: idSchema.describe('Channel ID'),
    ...paginationSchema,
    fetch_threads: z.boolean().optional().describe('Include thread metadata'),
});
type ReadChannelInput = z.infer<typeof inputSchema>;

export class ReadChannelTool extends Tool<ReadChannelInput, never, PlainToolResult> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'read_channel',
            description: 'Read recent posts in a Mattermost channel.',
            inputSchema,
            handler: readChannel,
        });
    }
}

async function readChannel(
    client: MattermostClient,
    { channel_id, page, per_page, fetch_threads }: ReadChannelInput,
): Promise<PlainToolResult> {
    const postList: PostList = await client.api.getPosts(channel_id, page, per_page, fetch_threads);
    const posts = postList.order
        .map(postId => postList.posts[postId])
        .filter((post): post is Post => post !== undefined);
    return toolTextResult(
        posts.map(post => `Post ID: ${post.id}\nUser ID: ${post.user_id}\nMessage: ${post.message}`).join('\n\n'),
    );
}
