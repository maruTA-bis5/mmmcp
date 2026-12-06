import { randomUUID } from 'node:crypto';
import type { ServerChannel } from '@mattermost/types/channels';
import type { Team } from '@mattermost/types/teams';
import type { UserProfile } from '@mattermost/types/users';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { MattermostClient } from '../../../src/mattermost/client.js';
import { getAdminAccessToken, getMattermostUrl } from '../testShared.js';

export interface NameFixture {
    adminClient: MattermostClient;
    team: Team;
    channel: ServerChannel;
    /** The user the MCP tools act as. */
    general: UserProfile;
    admin: UserProfile;
}

/**
 * Creates a fresh team and public channel that the `general` user belongs to, runs `fn`, and deletes the team.
 * The `admin` user creates both, so it is also a member of the team and the channel.
 */
export async function withNameFixture<T>(fn: (fixture: NameFixture) => Promise<T>): Promise<T> {
    const adminClient = await MattermostClient.create({
        url: getMattermostUrl(),
        auth: { token: getAdminAccessToken() },
    });
    const suffix = randomUUID().replaceAll('-', '');
    const team = await adminClient.api.createTeam({
        id: '',
        create_at: 0,
        update_at: 0,
        delete_at: 0,
        display_name: `Integration Team ${suffix}`,
        name: `integration-team-${suffix}`,
        description: '',
        email: '',
        type: 'O',
        company_name: '',
        allowed_domains: '',
        invite_id: '',
        allow_open_invite: true,
        scheme_id: '',
        group_constrained: false,
    } satisfies Team);
    let result: T;
    try {
        const general = await adminClient.api.getUserByUsername('general');
        const admin = await adminClient.api.getMe();
        await adminClient.api.addToTeam(team.id, general.id);
        const channel = await adminClient.api.createChannel({
            team_id: team.id,
            name: `integration-channel-${suffix}`,
            display_name: `Integration Channel ${suffix}`,
            type: 'O',
        });
        await adminClient.api.addToChannel(general.id, channel.id);
        result = await fn({ adminClient, team, channel, general, admin });
    } finally {
        await adminClient.api.deleteTeam(team.id).catch((error: unknown) => {
            console.error(`Failed to delete integration team ${team.id}:`, error);
        });
    }
    return result;
}

export function errorTextOf(toolResult: CallToolResult): string {
    return toolResult.content?.find(content => content.type === 'text')?.text ?? '';
}
