import type { Post, PostList } from '@mattermost/types/posts';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { idSchema, type PlainToolResult, paginationSchema, toolTextResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.object({
    channel_id: idSchema.describe('Channel ID'),
    ...paginationSchema,
    fetch_threads: z
        .boolean()
        .optional()
        .describe('Include thread metadata; replies are aggregated under their root post'),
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
    const withThreads = fetch_threads === true;
    // Thread metadata is only populated by the server when collapsed threads are requested.
    const postList: PostList = await client.api.getPosts(
        channel_id,
        page,
        per_page,
        withThreads,
        withThreads,
        withThreads,
    );
    const posts = postList.order
        .map(postId => postList.posts[postId])
        .filter((post): post is Post => post !== undefined);
    return toolTextResult(posts.map(post => formatPost(post, withThreads)).join('\n\n'));
}

function formatPost(post: Post, fetchThreads: boolean): string {
    const lines = [`Post ID: ${post.id}`, `User ID: ${post.user_id}`, `Message: ${post.message}`];
    if (fetchThreads) {
        lines.push(
            `Reply Count: ${post.reply_count}`,
            `Last Reply At: ${post.last_reply_at ?? 0}`,
            `Participants: ${formatParticipants(post.participants)}`,
            `Is Following: ${post.is_following ?? false}`,
        );
    }
    return lines.join('\n');
}

function formatParticipants(participants: unknown): string {
    if (Array.isArray(participants)) {
        return participants.map(participantName).join(', ');
    }
    if (participants && typeof participants === 'object') {
        return Object.keys(participants).join(', ');
    }
    return '';
}

function participantName(participant: unknown): string {
    if (participant && typeof participant === 'object') {
        const user = participant as { username?: unknown; id?: unknown };
        if (typeof user.username === 'string' && user.username !== '') {
            return user.username;
        }
        if (typeof user.id === 'string') {
            return user.id;
        }
    }
    return String(participant);
}
