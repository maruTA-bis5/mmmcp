import type { TeamMembership } from '@mattermost/types/teams';
import type { UserProfile } from '@mattermost/types/users';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { resolveTeam, teamRefFields } from '../resolve.js';
import { idSchema, paginationSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.strictObject({
    ...teamRefFields,
    page: paginationSchema.page.default(0).describe('Zero-based page number. Defaults to 0.'),
    per_page: paginationSchema.per_page
        .default(60)
        .describe('Number of members per page. Defaults to 60. Reuse this value when requesting the next page.'),
});
type GetTeamMembersInput = z.infer<typeof inputSchema>;

export const GetTeamMemberSchema = z.strictObject({
    userId: idSchema.describe('The user ID'),
    username: z.string().min(1).describe('The username, or the user ID if the profile is unavailable'),
    roles: z
        .string()
        .describe(
            'The team membership roles; may be empty for other members if the authenticated user cannot view team roles',
        ),
});
export type GetTeamMember = z.infer<typeof GetTeamMemberSchema>;

export const GetTeamMembersOutputSchema = z.strictObject({
    teamId: idSchema.describe('The team ID'),
    members: z.array(GetTeamMemberSchema).describe('Members on this page'),
    page: z.number().int().min(0).describe('Zero-based page number used for this result'),
    perPage: z.number().int().min(1).describe('Number of members requested per page'),
    hasNext: z
        .boolean()
        .describe('Whether another page is available. If true, request get_team_members with page: nextPage.'),
    nextPage: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('When present, pass this as page to get_team_members and reuse the same per_page value.'),
});
export type GetTeamMembersOutput = z.infer<typeof GetTeamMembersOutputSchema>;

export class GetTeamMembersTool extends Tool<
    GetTeamMembersInput,
    GetTeamMembersOutput,
    StructuredToolResult<GetTeamMembersOutput>
> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'get_team_members',
            description:
                'List members of a Mattermost team. Identify the team by team_id or team_name (URL name / slug).',
            inputSchema,
            outputSchema: GetTeamMembersOutputSchema,
            handler: getTeamMembers,
        });
    }
}

async function getTeamMembers(
    client: MattermostClient,
    { page, per_page, ...teamRef }: GetTeamMembersInput,
): Promise<StructuredToolResult<GetTeamMembersOutput>> {
    const team_id = await resolveTeam(client, teamRef);
    const currentPage = page ?? 0;
    const perPage = per_page ?? 60;
    const members: TeamMembership[] = await client.api.getTeamMembers(team_id, currentPage, perPage);
    const [usernames, hasNext] = await Promise.all([
        usernamesById(client, members),
        hasNextPage(client, team_id, currentPage, perPage, members),
    ]);

    return toolStructuredResult({
        teamId: team_id,
        members: members.map(member => ({
            userId: member.user_id,
            username: usernames.get(member.user_id) ?? member.user_id,
            roles: member.roles,
        })),
        page: currentPage,
        perPage,
        hasNext,
        ...(hasNext ? { nextPage: currentPage + 1 } : {}),
    });
}

async function hasNextPage(
    client: MattermostClient,
    teamId: string,
    page: number,
    perPage: number,
    members: TeamMembership[],
): Promise<boolean> {
    if (members.length === 0) {
        return false;
    }

    try {
        const stats = await client.api.getTeamStats(teamId);
        return members.length === perPage && (page + 1) * perPage < stats.total_member_count;
    } catch {
        return members.length === perPage;
    }
}

async function usernamesById(client: MattermostClient, members: TeamMembership[]): Promise<Map<string, string>> {
    const userIds = [...new Set(members.map(member => member.user_id))];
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
