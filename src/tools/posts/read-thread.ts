import type { PaginatedPostList, Post } from '@mattermost/types/posts';
import type { UserProfile } from '@mattermost/types/users';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { idSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.object({
    post_id: idSchema.describe('Root or reply post ID'),
    fetch_threads: z.boolean().optional().describe('Include thread metadata'),
});
type ReadThreadInput = z.infer<typeof inputSchema>;

export const ReadThreadPostSchema = z.strictObject({
    postId: idSchema.describe('The post ID'),
    username: z
        .string()
        .min(1)
        .describe('The username of the user who wrote the post, or the user ID if the profile is unavailable'),
    message: z.string().describe('The post message'),
    createAt: z.number().int().describe('The creation time of the post, in milliseconds since the Unix epoch'),
});
export type ReadThreadPost = z.infer<typeof ReadThreadPostSchema>;

export const ReadThreadOutputSchema = z.strictObject({
    rootPostId: idSchema.describe('The root post ID of the thread'),
    posts: z.array(ReadThreadPostSchema).describe('The posts in the thread, starting with the root post'),
});
export type ReadThreadOutput = z.infer<typeof ReadThreadOutputSchema>;

export class ReadThreadTool extends Tool<ReadThreadInput, ReadThreadOutput, StructuredToolResult<ReadThreadOutput>> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'read_thread',
            description: 'Read the thread containing a Mattermost post.',
            inputSchema,
            outputSchema: ReadThreadOutputSchema,
            handler: readThread,
        });
    }
}

async function readThread(
    client: MattermostClient,
    { post_id, fetch_threads }: ReadThreadInput,
): Promise<StructuredToolResult<ReadThreadOutput>> {
    const thread: PaginatedPostList = await client.api.getPaginatedPostThread(post_id, {
        fetchThreads: fetch_threads ?? true,
        fetchAll: true,
    });
    if (thread.first_inaccessible_post_time !== 0) {
        throw new Error(
            'The thread is unavailable because its history is inaccessible, for example due to a cloud plan limit.',
        );
    }
    const posts = thread.order
        .map(threadPostId => thread.posts[threadPostId])
        .filter((post): post is Post => post !== undefined);
    const usernames = await usernamesById(client, posts);
    const rootPostId = rootPostIdOf(posts, post_id);
    const output: ReadThreadOutput = {
        rootPostId,
        posts: [...posts]
            .sort((left, right) => compareThreadOrder(left, right, rootPostId))
            .map(post => ({
                postId: post.id,
                username: usernames.get(post.user_id) ?? post.user_id,
                message: post.message,
                createAt: post.create_at,
            })),
    };
    return toolStructuredResult(output);
}

async function usernamesById(client: MattermostClient, posts: Post[]): Promise<Map<string, string>> {
    const userIds = [...new Set(posts.map(post => post.user_id))];
    if (userIds.length === 0) {
        return new Map();
    }
    try {
        const profiles: UserProfile[] = await client.api.getProfilesByIds(userIds);
        return new Map(profiles.map(profile => [profile.id, profile.username]));
    } catch {
        return new Map();
    }
}

function rootPostIdOf(posts: Post[], requestedPostId: string): string {
    const requestedPost = posts.find(post => post.id === requestedPostId);
    if (requestedPost !== undefined && requestedPost.root_id !== '') {
        return requestedPost.root_id;
    }
    return posts.find(post => post.root_id === '')?.id ?? requestedPostId;
}

function compareThreadOrder(left: Post, right: Post, rootPostId: string): number {
    if (left.id === rootPostId) {
        return right.id === rootPostId ? 0 : -1;
    }
    if (right.id === rootPostId) {
        return 1;
    }
    return left.create_at - right.create_at || left.id.localeCompare(right.id);
}
