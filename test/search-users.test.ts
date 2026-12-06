import { ClientError } from '@mattermost/client';
import { describe, expect, it, vi } from 'vitest';

import type { MattermostClient } from '../src/mattermost/client.js';
import { SearchUsersTool } from '../src/tools/users/search-users.js';
import { ValidationError } from '../src/utils/errors.js';

const TEAM_ID = 'teamidteamidteamidteamid12';
const OTHER_TEAM_ID = 'otherteamidotherteamid1234';
const CHANNEL_ID = 'channelidchannelidchannel1';

function fakeClient(channelTeamId = TEAM_ID) {
    const api = {
        searchUsers: vi.fn(async (_term: string, _options: unknown) => []),
        getTeamByName: vi.fn(async (name: string) =>
            name === 'other'
                ? { id: OTHER_TEAM_ID }
                : name === 'missing'
                  ? Promise.reject(notFound())
                  : { id: TEAM_ID },
        ),
        getChannel: vi.fn(async (id: string) => ({ id, team_id: channelTeamId })),
        getChannelByName: vi.fn(async () => ({ id: CHANNEL_ID, team_id: TEAM_ID })),
        getChannelByNameAndTeamName: vi.fn(async () => ({ id: CHANNEL_ID, team_id: TEAM_ID })),
    };
    return { client: { api } as unknown as MattermostClient, api };
}

function notFound() {
    return new ClientError('http://localhost', { message: 'nf', status_code: 404, url: '/x' });
}

function run(client: MattermostClient, input: Record<string, unknown>) {
    return new SearchUsersTool(client).definition.handler(client, { term: 'a', ...input } as never);
}

describe('search_users reference resolution', () => {
    it('makes no lookups and passes no ids when no references are given', async () => {
        const { client, api } = fakeClient();
        await run(client, { limit: 5 });
        expect(api.getTeamByName).not.toHaveBeenCalled();
        expect(api.getChannel).not.toHaveBeenCalled();
        expect(api.getChannelByName).not.toHaveBeenCalled();
        expect(api.getChannelByNameAndTeamName).not.toHaveBeenCalled();
        expect(api.searchUsers).toHaveBeenCalledWith('a', { limit: 5 });
    });

    it('resolves team_name once and reuses it for in_channel_name', async () => {
        const { client, api } = fakeClient();
        await run(client, { team_name: 'my-team', in_channel_name: 'town-square' });
        expect(api.getTeamByName).toHaveBeenCalledTimes(1);
        expect(api.getChannelByName).toHaveBeenCalledWith(TEAM_ID, 'town-square', true);
        expect(api.getChannelByNameAndTeamName).not.toHaveBeenCalled();
        expect(api.searchUsers).toHaveBeenCalledWith('a', { team_id: TEAM_ID, in_channel_id: CHANNEL_ID });
    });

    it('requires a team reference for in_channel_name', async () => {
        const { client } = fakeClient();
        await expect(run(client, { in_channel_name: 'town-square' })).rejects.toThrow(
            /in_channel_name is unique only within a team; also specify team_id or team_name/,
        );
    });

    it('cross-checks in_channel_id against the team reference', async () => {
        const { client, api } = fakeClient();
        await run(client, { team_id: TEAM_ID, in_channel_id: CHANNEL_ID });
        expect(api.searchUsers).toHaveBeenCalledWith('a', { team_id: TEAM_ID, in_channel_id: CHANNEL_ID });
        await expect(run(client, { team_name: 'other', in_channel_id: CHANNEL_ID })).rejects.toBeInstanceOf(
            ValidationError,
        );
    });

    it('resolves not_in_team_name independently of team_name', async () => {
        const { client, api } = fakeClient();
        await run(client, { team_name: 'other', not_in_team_name: 'my-team' });
        expect(api.searchUsers).toHaveBeenCalledWith('a', { team_id: OTHER_TEAM_ID, not_in_team_id: TEAM_ID });
    });

    it('uses not_in_team_* field names in error messages', async () => {
        const { client } = fakeClient();
        await expect(run(client, { not_in_team_id: 'bad' })).rejects.toThrow(/not_in_team_id "bad".*not_in_team_name/);
        await expect(run(client, { not_in_team_name: 'missing' })).rejects.toThrow(/not_in_team_name must be/);
    });
});
