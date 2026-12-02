import type { TeamMembership } from '@mattermost/types/teams';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { idSchema, type PlainToolResult, paginationSchema, toolTextResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.object({ team_id: idSchema.describe('Team ID'), ...paginationSchema });
type GetTeamMembersInput = z.infer<typeof inputSchema>;

export class GetTeamMembersTool extends Tool<GetTeamMembersInput, unknown, PlainToolResult> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'get_team_members',
            description: 'List members of a Mattermost team.',
            inputSchema,
            handler: getTeamMembers,
        });
    }
}

async function getTeamMembers(
    client: MattermostClient,
    { team_id, page, per_page }: GetTeamMembersInput,
): Promise<PlainToolResult> {
    const members: TeamMembership[] = await client.api.getTeamMembers(team_id, page, per_page);
    return toolTextResult(
        members
            .map(member => `User ID: ${member.user_id}\nTeam ID: ${member.team_id}\nRoles: ${member.roles}`)
            .join('\n\n'),
    );
}
