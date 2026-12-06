import type { Post, PostSearchResults } from '@mattermost/types/posts';
import type { UserProfile } from '@mattermost/types/users';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { resolveTeam, teamRefFields } from '../resolve.js';
import { idSchema, paginationSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const DAY_MILLIS = 24 * 60 * 60 * 1000;
const SEARCH_MODIFIER_PATTERN = /^-?(from|channel|in|before|after|on|ext):/i;

const searchFilterTargetSchema = z
    .string()
    .min(1)
    .regex(/^[^\s"]+$/, 'Must not contain whitespace or double quotes');
const searchFilterDateSchema = z
    .string()
    .regex(/^(\d{4}-\d{2}-\d{2}|today|yesterday)$/, 'Must be a date (YYYY-MM-DD), "today", or "yesterday"');

const searchFiltersSchema = z.strictObject({
    from: z
        .array(searchFilterTargetSchema)
        .min(1)
        .optional()
        .describe(
            'Only match posts written by these users, as usernames or user IDs. Email addresses are not supported by Mattermost.',
        ),
    in: z
        .array(searchFilterTargetSchema)
        .min(1)
        .optional()
        .describe('Only match posts in these channels, as channel names or @username for direct messages'),
    not: z
        .array(
            z
                .string()
                .min(1)
                .regex(/^[^"]+$/, 'Must not contain double quotes'),
        )
        .min(1)
        .optional()
        .describe(
            'Exclude posts containing these terms. Terms containing whitespace are matched as phrases. Double quotes are not supported.',
        ),
    on: searchFilterDateSchema.optional().describe('Only match posts created on this date'),
    before: searchFilterDateSchema.optional().describe('Only match posts created before this date'),
    after: searchFilterDateSchema.optional().describe('Only match posts created after this date'),
});
type SearchFilters = z.infer<typeof searchFiltersSchema>;

const inputSchema = z.strictObject({
    ...teamRefFields,
    terms: z.string().min(1).describe('Mattermost post search terms'),
    is_or_search: z.boolean().optional().describe('Match any term instead of all terms'),
    include_deleted_channels: z.boolean().optional().describe('Include posts from archived channels'),
    time_zone_offset: z
        .number()
        .int()
        .optional()
        .describe(
            'Seconds east of UTC, used to resolve relative dates such as "today" and to compute day boundaries for the date filters',
        ),
    filters: searchFiltersSchema.optional().describe('Structured filters converted into Mattermost search modifiers'),
    page: paginationSchema.page.describe(
        'Zero-based page number. Mattermost only applies paging when it is configured to use Elasticsearch.',
    ),
    per_page: paginationSchema.per_page.describe(
        'Results per page. Mattermost only applies paging when it is configured to use Elasticsearch.',
    ),
});
type SearchPostsInput = z.infer<typeof inputSchema>;

const searchPostsPostSchema = z.strictObject({
    postId: idSchema.describe('The post ID'),
    channelId: idSchema.describe('The channel the post belongs to'),
    username: z
        .string()
        .min(1)
        .describe('The username of the user who wrote the post, or the user ID if the profile is unavailable'),
    message: z.string().describe('The post message'),
    createAt: z.number().int().describe('The creation time of the post, in milliseconds since the Unix epoch'),
});

export const SearchPostsOutputSchema = z.strictObject({
    posts: z
        .array(searchPostsPostSchema)
        .describe('Matching posts in search result order. Empty when nothing matched.'),
});
export type SearchPostsOutput = z.infer<typeof SearchPostsOutputSchema>;

export class SearchPostsTool extends Tool<
    SearchPostsInput,
    SearchPostsOutput,
    StructuredToolResult<SearchPostsOutput>
> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'search_posts',
            description:
                'Search posts in a Mattermost team. Identify the team by team_id or team_name (URL name / slug). Query terms use Mattermost search syntax, and structured filters are converted into Mattermost search modifiers before the request is sent.',
            inputSchema,
            outputSchema: SearchPostsOutputSchema,
            handler: searchPosts,
        });
    }
}

async function searchPosts(
    client: MattermostClient,
    {
        terms,
        filters,
        is_or_search,
        include_deleted_channels,
        time_zone_offset,
        page,
        per_page,
        ...teamRef
    }: SearchPostsInput,
): Promise<StructuredToolResult<SearchPostsOutput>> {
    const team_id = await resolveTeam(client, teamRef);
    const searchResults: PostSearchResults = await client.api.searchPostsWithParams(team_id, {
        terms: buildSearchTerms(terms, filters, time_zone_offset),
        ...(is_or_search === undefined ? {} : { is_or_search }),
        ...(include_deleted_channels === undefined ? {} : { include_deleted_channels }),
        ...(time_zone_offset === undefined ? {} : { time_zone_offset }),
        ...(page === undefined ? {} : { page }),
        ...(per_page === undefined ? {} : { per_page }),
    });
    const posts = searchResults.order
        .map(postId => searchResults.posts[postId])
        .filter((post): post is Post => post !== undefined);
    const usernames = await usernamesById(client, posts);
    const output: SearchPostsOutput = {
        posts: posts.map(post => ({
            postId: post.id,
            channelId: post.channel_id,
            username: usernames.get(post.user_id) ?? post.user_id,
            message: post.message,
            createAt: post.create_at,
        })),
    };
    return toolStructuredResult(output);
}

function buildSearchTerms(
    terms: string,
    filters: SearchFilters | undefined,
    timeZoneOffset: number | undefined,
): string {
    if (filters === undefined) {
        return terms;
    }
    return [terms, ...searchModifiers(filters, timeZoneOffset)].join(' ');
}

function searchModifiers(filters: SearchFilters, timeZoneOffset: number | undefined): string[] {
    const modifiers: string[] = [];
    for (const author of filters.from ?? []) {
        modifiers.push(`from:${author}`);
    }
    for (const channel of filters.in ?? []) {
        modifiers.push(`in:${channel}`);
    }
    for (const excluded of filters.not ?? []) {
        modifiers.push(`-${quoteIfNeeded(excluded)}`);
    }
    if (filters.on !== undefined) {
        modifiers.push(`on:${resolveDate(filters.on, timeZoneOffset)}`);
    }
    if (filters.before !== undefined) {
        modifiers.push(`before:${resolveDate(filters.before, timeZoneOffset)}`);
    }
    if (filters.after !== undefined) {
        modifiers.push(`after:${resolveDate(filters.after, timeZoneOffset)}`);
    }
    return modifiers;
}

/**
 * Mattermost only parses absolute `YYYY-MM-DD` dates, so relative days are resolved here using the same
 * time zone offset that Mattermost uses for the day boundaries.
 */
function resolveDate(date: string, timeZoneOffsetSeconds: number | undefined): string {
    if (date !== 'today' && date !== 'yesterday') {
        return date;
    }
    const shiftMillis = (timeZoneOffsetSeconds ?? 0) * 1000 - (date === 'yesterday' ? DAY_MILLIS : 0);
    return new Date(Date.now() + shiftMillis).toISOString().slice(0, 10);
}

/**
 * Mattermost parses `flag:value` words as search modifiers, so exclusion terms that look like a modifier or
 * contain whitespace are quoted to be treated as literal phrases.
 */
function quoteIfNeeded(term: string): string {
    return /\s/.test(term) || SEARCH_MODIFIER_PATTERN.test(term) ? `"${term}"` : term;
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
