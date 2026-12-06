import type { Post, PostList } from '@mattermost/types/posts';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { channelRefFields, resolveChannel } from '../resolve.js';
import { idSchema, paginationSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.object({
    ...channelRefFields,
    ...paginationSchema,
    fetch_threads: z
        .boolean()
        .optional()
        .describe('Include thread metadata; replies are aggregated under their root post'),
});
type ReadChannelInput = z.infer<typeof inputSchema>;

const readChannelPostSchema = z.strictObject({
    postId: idSchema.describe('The post ID'),
    userId: idSchema.describe('The ID of the user who wrote the post'),
    message: z.string().describe('The post message'),
    replyCount: z.number().int().optional().describe('The number of replies in the thread'),
    lastReplyAt: z.number().int().optional().describe('The creation time of the last reply, in milliseconds'),
    participants: z.array(z.string()).optional().describe('Names of the users participating in the thread'),
    isFollowing: z.boolean().optional().describe('Whether the calling user follows the thread'),
});
export type ReadChannelPost = z.infer<typeof readChannelPostSchema>;

export const ReadChannelOutputSchema = z.strictObject({
    posts: z.array(readChannelPostSchema).describe('The posts in the requested page'),
});
export type ReadChannelOutput = z.infer<typeof ReadChannelOutputSchema>;

export class ReadChannelTool extends Tool<
    ReadChannelInput,
    ReadChannelOutput,
    StructuredToolResult<ReadChannelOutput>
> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'read_channel',
            description:
                'Read recent posts in a Mattermost channel. Identify the channel by channel_id, or by channel_name (URL name / slug) together with team_id or team_name.',
            inputSchema,
            outputSchema: ReadChannelOutputSchema,
            handler: readChannel,
        });
    }
}

async function readChannel(
    client: MattermostClient,
    { page, per_page, fetch_threads, ...channelRef }: ReadChannelInput,
): Promise<StructuredToolResult<ReadChannelOutput>> {
    const { channel_id } = await resolveChannel(client, channelRef);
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
        .filter((post): post is Post => post !== undefined)
        .map(post => toOutputPost(post, withThreads));
    return toolStructuredResult({ posts });
}

function toOutputPost(post: Post, withThreads: boolean): ReadChannelPost {
    const outputPost: ReadChannelPost = {
        postId: post.id,
        userId: post.user_id,
        message: post.message,
    };
    if (withThreads) {
        outputPost.replyCount = post.reply_count;
        outputPost.lastReplyAt = post.last_reply_at;
        outputPost.participants = participantNames(post.participants);
        outputPost.isFollowing = post.is_following ?? false;
    }
    return outputPost;
}

function participantNames(participants: unknown): string[] {
    if (Array.isArray(participants)) {
        return participants.map(participantName);
    }
    if (participants && typeof participants === 'object') {
        return Object.keys(participants);
    }
    return [];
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
