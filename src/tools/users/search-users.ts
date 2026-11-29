import type { UserProfile } from '@mattermost/types/users';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { idSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.strictObject({
    term: z.string().min(1).describe('User search text'),
    team_id: idSchema.optional().describe('Restrict results to a team'),
    not_in_team_id: idSchema.optional().describe('Exclude users already in a team'),
    in_channel_id: idSchema.optional().describe('Restrict results to a channel'),
    group_constrained: z.boolean().optional().describe('Apply group constraints'),
    allow_inactive: z.boolean().optional().describe('Include inactive users'),
    limit: z.number().int().min(1).max(200).optional().describe('Maximum results'),
});
type SearchUsersInput = z.infer<typeof inputSchema>;

export const SearchUserSchema = z.strictObject({
    userId: idSchema.describe('The user ID'),
    username: z.string().min(1).describe('The username'),
    nickname: z.string().optional().describe('The nickname'),
    firstName: z.string().optional().describe('The first name'),
    lastName: z.string().optional().describe('The last name'),
    email: z.string().describe('The email address'),
});
export type SearchUser = z.infer<typeof SearchUserSchema>;

export const SearchUsersOutputSchema = z.strictObject({
    users: z.array(SearchUserSchema).describe('Matching users. Empty when no user matched the search term.'),
});
export type SearchUsersOutput = z.infer<typeof SearchUsersOutputSchema>;

export class SearchUsersTool extends Tool<
    SearchUsersInput,
    SearchUsersOutput,
    StructuredToolResult<SearchUsersOutput>
> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'search_users',
            description: 'Search Mattermost users by name, username, nickname, or email.',
            inputSchema,
            outputSchema: SearchUsersOutputSchema,
            handler: searchUsers,
        });
    }
}

async function searchUsers(
    client: MattermostClient,
    { term, ...options }: SearchUsersInput,
): Promise<StructuredToolResult<SearchUsersOutput>> {
    const users: UserProfile[] = await client.api.searchUsers(term, options);
    const output: SearchUsersOutput = {
        users: users.map(user => ({
            userId: user.id,
            username: user.username,
            ...(user.nickname === undefined ? {} : { nickname: user.nickname }),
            ...(user.first_name === undefined ? {} : { firstName: user.first_name }),
            ...(user.last_name === undefined ? {} : { lastName: user.last_name }),
            email: user.email,
        })),
    };
    return toolStructuredResult(output);
}
