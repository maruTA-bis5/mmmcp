import type { TeamMembership } from '@mattermost/types/teams';
import type { UserProfile } from '@mattermost/types/users';
import { describe, expect, it, vi } from 'vitest';

import type { MattermostClient } from '../src/mattermost/client.js';
import { type GetTeamMembersOutput, GetTeamMembersTool } from '../src/tools/teams/get-team-members.js';

const TEAM_ID = 'teamidteamidteamidteamid12';

interface FakeClientOptions {
    members: TeamMembership[];
    profiles?: UserProfile[];
    totalMemberCount?: number;
    activeMemberCount?: number;
    profileLookupError?: Error;
    statsError?: Error;
}

interface ToolInput {
    team_id: string;
    page?: number;
    per_page?: number;
}

function fakeClient({
    members,
    profiles = [],
    totalMemberCount = members.length,
    activeMemberCount = totalMemberCount,
    profileLookupError,
    statsError,
}: FakeClientOptions) {
    const api = {
        getTeamMembers: vi.fn(async (_teamId: string, _page: number, _perPage: number) => members),
        getTeamStats: vi.fn(async (_teamId: string) => {
            if (statsError) {
                throw statsError;
            }
            return { total_member_count: totalMemberCount, active_member_count: activeMemberCount };
        }),
        getProfilesByIds: vi.fn(async (_userIds: string[]) => {
            if (profileLookupError) {
                throw profileLookupError;
            }
            return profiles;
        }),
    };

    return { client: { api } as unknown as MattermostClient, api };
}

function teamMembership(userId: string): TeamMembership {
    return { team_id: TEAM_ID, user_id: userId, roles: 'team_user' } as TeamMembership;
}

function userProfile(id: string, username: string): UserProfile {
    return { id, username } as UserProfile;
}

function runTool(client: MattermostClient, input: ToolInput) {
    const tool = new GetTeamMembersTool(client);
    return tool.definition.handler(client, input as never);
}

describe('get_team_members tool', () => {
    it('rejects invalid pagination values', () => {
        const { client } = fakeClient({ members: [] });
        const { inputSchema } = new GetTeamMembersTool(client).definition;

        expect(inputSchema.safeParse({ team_id: TEAM_ID, page: -1 }).success).toBe(false);
        expect(inputSchema.safeParse({ team_id: TEAM_ID, per_page: 201 }).success).toBe(false);
    });

    it('returns structured members and resolves usernames with a deduplicated profile lookup', async () => {
        const { client, api } = fakeClient({
            members: [teamMembership('user-1'), teamMembership('user-2'), teamMembership('user-1')],
            profiles: [userProfile('user-1', 'alice')],
            totalMemberCount: 3,
        });

        const result = await runTool(client, { team_id: TEAM_ID, per_page: 3 });

        const expected: GetTeamMembersOutput = {
            teamId: TEAM_ID,
            members: [
                { userId: 'user-1', username: 'alice', roles: 'team_user' },
                { userId: 'user-2', username: 'user-2', roles: 'team_user' },
                { userId: 'user-1', username: 'alice', roles: 'team_user' },
            ],
            page: 0,
            perPage: 3,
            hasNext: false,
        };
        expect(result.structuredContent).toEqual(expected);
        expect(api.getProfilesByIds).toHaveBeenCalledTimes(1);
        expect(api.getProfilesByIds).toHaveBeenCalledWith(['user-1', 'user-2']);
    });

    it('returns the next page based on the total member count', async () => {
        const { client, api } = fakeClient({
            members: [teamMembership('user-1'), teamMembership('user-2')],
            totalMemberCount: 3,
            activeMemberCount: 2,
        });

        const result = await runTool(client, { team_id: TEAM_ID, page: 0, per_page: 2 });

        expect(result.structuredContent).toMatchObject({
            teamId: TEAM_ID,
            page: 0,
            perPage: 2,
            hasNext: true,
            nextPage: 1,
        });
        expect(api.getTeamStats).toHaveBeenCalledWith(TEAM_ID);
    });

    it('omits nextPage on the last page', async () => {
        const { client } = fakeClient({
            members: [teamMembership('user-1'), teamMembership('user-2')],
            totalMemberCount: 4,
        });

        const result = await runTool(client, { team_id: TEAM_ID, page: 1, per_page: 2 });

        expect(result.structuredContent).toMatchObject({
            teamId: TEAM_ID,
            page: 1,
            perPage: 2,
            hasNext: false,
        });
        expect(result.structuredContent).not.toHaveProperty('nextPage');
    });

    it('does not return a next page when the returned page is short', async () => {
        const { client, api } = fakeClient({
            members: [teamMembership('user-1')],
            totalMemberCount: 100,
        });

        const result = await runTool(client, { team_id: TEAM_ID, page: 0, per_page: 2 });

        expect(result.structuredContent).toMatchObject({
            teamId: TEAM_ID,
            page: 0,
            perPage: 2,
            hasNext: false,
        });
        expect(result.structuredContent).not.toHaveProperty('nextPage');
        expect(api.getTeamStats).toHaveBeenCalledWith(TEAM_ID);
    });

    it('uses the default pagination values and returns no next page for an empty team', async () => {
        const { client, api } = fakeClient({ members: [], totalMemberCount: 10 });

        const result = await runTool(client, { team_id: TEAM_ID });

        expect(api.getTeamMembers).toHaveBeenCalledWith(TEAM_ID, 0, 60);
        expect(api.getProfilesByIds).not.toHaveBeenCalled();
        expect(api.getTeamStats).not.toHaveBeenCalled();
        expect(result.structuredContent).toEqual({
            teamId: TEAM_ID,
            members: [],
            page: 0,
            perPage: 60,
            hasNext: false,
        });
    });

    it('falls back to the user ID when the profile lookup fails', async () => {
        const { client } = fakeClient({
            members: [teamMembership('user-1')],
            totalMemberCount: 1,
            profileLookupError: new Error('profile lookup failed'),
        });

        const result = await runTool(client, { team_id: TEAM_ID });

        expect(result.structuredContent).toBeDefined();
        expect(result.structuredContent.members).toEqual([
            { userId: 'user-1', username: 'user-1', roles: 'team_user' },
        ]);
    });

    it('falls back to a full-page continuation when team stats cannot be loaded', async () => {
        const { client } = fakeClient({
            members: [teamMembership('user-1'), teamMembership('user-2')],
            statsError: new Error('team stats unavailable'),
        });

        const result = await runTool(client, { team_id: TEAM_ID, per_page: 2 });

        expect(result.structuredContent).toBeDefined();
        expect(result.structuredContent).toMatchObject({
            teamId: TEAM_ID,
            page: 0,
            perPage: 2,
            hasNext: true,
            nextPage: 1,
        });
        expect(result.structuredContent.members).toHaveLength(2);
    });
});
