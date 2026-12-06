import type { UserProfile } from '@mattermost/types/users';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { hasTeamRef, resolveChannel, resolveTeam, teamRefFields } from '../resolve.js';
import { idSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.strictObject({
    term: z.string().min(1).describe('User search text'),
    team_id: teamRefFields.team_id.describe('Restrict results to a team, by ID. Takes precedence over team_name.'),
    team_name: teamRefFields.team_name.describe(
        'Restrict results to a team, by URL name (slug) rather than display name. Ignored when team_id is given.',
    ),
    not_in_team_id: idSchema.optional().describe('Exclude users already in a team, by team ID'),
    not_in_team_name: z
        .string()
        .min(1)
        .optional()
        .describe('Exclude users already in a team, by URL name (slug). Ignored when not_in_team_id is given.'),
    in_channel_id: idSchema
        .optional()
        .describe('Restrict results to a channel, by ID. May be combined with team_id or team_name to cross-check.'),
    in_channel_name: z
        .string()
        .min(1)
        .optional()
        .describe(
            'Restrict results to a channel, by URL name (slug) rather than display name. Requires team_id or team_name. Ignored when in_channel_id is given.',
        ),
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
            description:
                'Search Mattermost users by name, username, nickname, or email. Teams and channels can be given by ID or by URL name (slug); in_channel_name requires team_id or team_name.',
            inputSchema,
            outputSchema: SearchUsersOutputSchema,
            handler: searchUsers,
        });
    }
}

async function searchUsers(
    client: MattermostClient,
    {
        term,
        team_id,
        team_name,
        not_in_team_id,
        not_in_team_name,
        in_channel_id,
        in_channel_name,
        group_constrained,
        allow_inactive,
        limit,
    }: SearchUsersInput,
): Promise<StructuredToolResult<SearchUsersOutput>> {
    const teamId = hasTeamRef({ team_id, team_name }) ? await resolveTeam(client, { team_id, team_name }) : undefined;
    const notInTeamId =
        not_in_team_id === undefined && not_in_team_name === undefined
            ? undefined
            : await resolveTeam(
                  client,
                  { team_id: not_in_team_id, team_name: not_in_team_name },
                  { idField: 'not_in_team_id', nameField: 'not_in_team_name' },
              );
    const inChannelId =
        in_channel_id === undefined && in_channel_name === undefined
            ? undefined
            : (
                  await resolveChannel(
                      client,
                      {
                          channel_id: in_channel_id,
                          channel_name: in_channel_name,
                          team_id: teamId,
                      },
                      { channelIdField: 'in_channel_id', channelNameField: 'in_channel_name' },
                  )
              ).channel_id;
    const options = {
        ...(teamId === undefined ? {} : { team_id: teamId }),
        ...(notInTeamId === undefined ? {} : { not_in_team_id: notInTeamId }),
        ...(inChannelId === undefined ? {} : { in_channel_id: inChannelId }),
        ...(group_constrained === undefined ? {} : { group_constrained }),
        ...(allow_inactive === undefined ? {} : { allow_inactive }),
        ...(limit === undefined ? {} : { limit }),
    };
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
