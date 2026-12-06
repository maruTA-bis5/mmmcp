import { ClientError } from '@mattermost/client';
import { describe, expect, it, vi } from 'vitest';

import type { MattermostClient } from '../src/mattermost/client.js';
import { resolveChannel, resolveTeam, resolveUser, resolveUsers } from '../src/tools/resolve.js';
import { ValidationError } from '../src/utils/errors.js';

const TEAM_ID = 'teamidteamidteamidteamid12';
const OTHER_TEAM_ID = 'otherteamidotherteamid1234';
const CHANNEL_ID = 'channelidchannelidchannel1';
const USER_ID = 'useriduseriduseriduserid12';
const USER_ID_2 = 'userid2userid2userid2abcde';

function clientError(status: number): ClientError {
    return new ClientError('http://localhost', { message: `status ${status}`, status_code: status, url: '/x' });
}

function fakeClient(overrides: Record<string, unknown> = {}) {
    const api = {
        getTeamByName: vi.fn(async (name: string) => ({ id: TEAM_ID, name })),
        getChannel: vi.fn(async (id: string) => ({ id, team_id: TEAM_ID })),
        getChannelByName: vi.fn(async (_teamId: string, name: string) => ({
            id: CHANNEL_ID,
            team_id: TEAM_ID,
            name,
        })),
        getChannelByNameAndTeamName: vi.fn(async (_team: string, name: string) => ({
            id: CHANNEL_ID,
            team_id: TEAM_ID,
            name,
        })),
        getUserByUsername: vi.fn(async (username: string) => ({ id: USER_ID, username })),
        getProfilesByUsernames: vi.fn(async (names: string[]) =>
            names
                .filter(n => n === 'alice' || n === 'bob')
                .map(n => ({ id: n === 'alice' ? USER_ID : USER_ID_2, username: n })),
        ),
        ...overrides,
    };
    return { client: { api } as unknown as MattermostClient, api };
}

describe('resolveTeam', () => {
    it('returns a trimmed team_id without calling the API', async () => {
        const { client, api } = fakeClient();
        await expect(resolveTeam(client, { team_id: ` ${TEAM_ID} ` })).resolves.toBe(TEAM_ID);
        expect(api.getTeamByName).not.toHaveBeenCalled();
    });

    it('normalizes team_name (trim and lowercase)', async () => {
        const { client, api } = fakeClient();
        await expect(resolveTeam(client, { team_name: '  My-Team ' })).resolves.toBe(TEAM_ID);
        expect(api.getTeamByName).toHaveBeenCalledWith('my-team');
    });

    it('prefers team_id over team_name without looking the name up', async () => {
        const { client, api } = fakeClient();
        await expect(resolveTeam(client, { team_id: OTHER_TEAM_ID, team_name: 'whatever' })).resolves.toBe(
            OTHER_TEAM_ID,
        );
        expect(api.getTeamByName).not.toHaveBeenCalled();
    });

    it('rejects an ID that is not ID-shaped with a hint, without calling the API', async () => {
        const { client, api } = fakeClient();
        const promise = resolveTeam(client, { team_id: 'my-team' });
        await expect(promise).rejects.toBeInstanceOf(ValidationError);
        await expect(promise).rejects.toThrow(/team_id "my-team" is not a Mattermost ID.*use team_name/);
        expect(api.getTeamByName).not.toHaveBeenCalled();
    });

    it('rejects when no reference is given', async () => {
        const { client } = fakeClient();
        await expect(resolveTeam(client, {})).rejects.toThrow('Specify either team_id or team_name.');
    });

    it('rejects an empty team_name after normalization', async () => {
        const { client } = fakeClient();
        await expect(resolveTeam(client, { team_name: '   ' })).rejects.toBeInstanceOf(ValidationError);
    });

    it('uses custom field names in messages', async () => {
        const { client } = fakeClient();
        const fields = { idField: 'not_in_team_id', nameField: 'not_in_team_name' };
        await expect(resolveTeam(client, {}, fields)).rejects.toThrow(
            'Specify either not_in_team_id or not_in_team_name.',
        );
        await expect(resolveTeam(client, { team_id: 'x' }, fields)).rejects.toThrow(
            /not_in_team_id "x".*not_in_team_name/,
        );
    });

    it('turns a 404 into a ValidationError with a slug hint', async () => {
        const { client } = fakeClient({
            getTeamByName: vi.fn(async () => {
                throw clientError(404);
            }),
        });
        const promise = resolveTeam(client, { team_name: 'Display Name' });
        await expect(promise).rejects.toBeInstanceOf(ValidationError);
        await expect(promise).rejects.toThrow(/URL name \(slug\), not its display name/);
    });

    it('passes through non-404 client errors', async () => {
        const error = clientError(400);
        const { client } = fakeClient({
            getTeamByName: vi.fn(async () => {
                throw error;
            }),
        });
        await expect(resolveTeam(client, { team_name: 'x' })).rejects.toBe(error);
    });
});

describe('resolveChannel', () => {
    it('returns channel_id without calling the API when no team is given', async () => {
        const { client, api } = fakeClient();
        await expect(resolveChannel(client, { channel_id: CHANNEL_ID })).resolves.toEqual({ channel_id: CHANNEL_ID });
        expect(api.getChannel).not.toHaveBeenCalled();
    });

    it('prefers channel_id over channel_name', async () => {
        const { client, api } = fakeClient();
        await expect(
            resolveChannel(client, { channel_id: CHANNEL_ID, channel_name: 'x', team_name: 'y' }),
        ).resolves.toEqual({ channel_id: CHANNEL_ID, team_id: TEAM_ID });
        expect(api.getChannelByNameAndTeamName).not.toHaveBeenCalled();
        expect(api.getChannelByName).not.toHaveBeenCalled();
    });

    it('rejects a team reference with a direct/group message channel', async () => {
        const { client } = fakeClient({ getChannel: vi.fn(async (id: string) => ({ id, team_id: '' })) });
        const promise = resolveChannel(client, { channel_id: CHANNEL_ID, team_id: TEAM_ID });
        await expect(promise).rejects.toBeInstanceOf(ValidationError);
        await expect(promise).rejects.toThrow(/direct\/group message channel.*omit team_id\/team_name/);
    });

    it('looks up channel names including archived channels', async () => {
        const { client, api } = fakeClient();
        await resolveChannel(client, { channel_name: 'c', team_id: TEAM_ID });
        await resolveChannel(client, { channel_name: 'c', team_name: 't' });
        expect(api.getChannelByName).toHaveBeenCalledWith(TEAM_ID, 'c', true);
        expect(api.getChannelByNameAndTeamName).toHaveBeenCalledWith('t', 'c', true);
    });

    it('rejects a non-ID channel_id with a hint', async () => {
        const { client } = fakeClient();
        await expect(resolveChannel(client, { channel_id: 'town-square' })).rejects.toThrow(
            /channel_id "town-square" is not a Mattermost ID.*use channel_name/,
        );
    });

    it('rejects when no channel reference is given', async () => {
        const { client } = fakeClient();
        await expect(resolveChannel(client, { team_id: TEAM_ID })).rejects.toThrow(
            'Specify either channel_id or channel_name.',
        );
    });

    it('requires a team for channel_name', async () => {
        const { client } = fakeClient();
        const promise = resolveChannel(client, { channel_name: 'town-square' });
        await expect(promise).rejects.toBeInstanceOf(ValidationError);
        await expect(promise).rejects.toThrow(/unique only within a team; also specify team_id or team_name/);
    });

    it('resolves channel_name with team_name in a single call', async () => {
        const { client, api } = fakeClient();
        await expect(resolveChannel(client, { channel_name: ' Town-Square ', team_name: 'My-Team' })).resolves.toEqual({
            channel_id: CHANNEL_ID,
            team_id: TEAM_ID,
        });
        expect(api.getChannelByNameAndTeamName).toHaveBeenCalledWith('my-team', 'town-square', true);
        expect(api.getTeamByName).not.toHaveBeenCalled();
    });

    it('resolves channel_name with team_id', async () => {
        const { client, api } = fakeClient();
        await expect(resolveChannel(client, { channel_name: 'town-square', team_id: TEAM_ID })).resolves.toEqual({
            channel_id: CHANNEL_ID,
            team_id: TEAM_ID,
        });
        expect(api.getChannelByName).toHaveBeenCalledWith(TEAM_ID, 'town-square', true);
    });

    it('prefers team_id over team_name for channel_name lookup', async () => {
        const { client, api } = fakeClient();
        await resolveChannel(client, { channel_name: 'c', team_id: TEAM_ID, team_name: 'ignored' });
        expect(api.getChannelByName).toHaveBeenCalledWith(TEAM_ID, 'c', true);
        expect(api.getChannelByNameAndTeamName).not.toHaveBeenCalled();
    });

    it('turns a 404 into a ValidationError with a slug hint', async () => {
        const { client } = fakeClient({
            getChannelByNameAndTeamName: vi.fn(async () => {
                throw clientError(404);
            }),
        });
        const promise = resolveChannel(client, { channel_name: 'Display', team_name: 't' });
        await expect(promise).rejects.toBeInstanceOf(ValidationError);
        await expect(promise).rejects.toThrow(/URL name \(slug\), not its display name/);
    });

    it('passes through 400 errors', async () => {
        const error = clientError(400);
        const { client } = fakeClient({
            getChannelByName: vi.fn(async () => {
                throw error;
            }),
        });
        await expect(resolveChannel(client, { channel_name: 'c', team_id: TEAM_ID })).rejects.toBe(error);
    });

    it('accepts channel_id together with a matching team_id or team_name', async () => {
        const { client } = fakeClient();
        await expect(resolveChannel(client, { channel_id: CHANNEL_ID, team_id: TEAM_ID })).resolves.toEqual({
            channel_id: CHANNEL_ID,
            team_id: TEAM_ID,
        });
        await expect(resolveChannel(client, { channel_id: CHANNEL_ID, team_name: 'my-team' })).resolves.toEqual({
            channel_id: CHANNEL_ID,
            team_id: TEAM_ID,
        });
    });

    it('rejects channel_id that belongs to a different team', async () => {
        const { client } = fakeClient();
        const promise = resolveChannel(client, { channel_id: CHANNEL_ID, team_id: OTHER_TEAM_ID });
        await expect(promise).rejects.toBeInstanceOf(ValidationError);
        await expect(promise).rejects.toThrow(new RegExp(`${CHANNEL_ID}.*${TEAM_ID}.*${OTHER_TEAM_ID}`));
    });

    it('rejects channel_id that belongs to a different team than team_name', async () => {
        const { client } = fakeClient({ getTeamByName: vi.fn(async () => ({ id: OTHER_TEAM_ID })) });
        await expect(resolveChannel(client, { channel_id: CHANNEL_ID, team_name: 'other' })).rejects.toThrow(
            /belongs to team/,
        );
    });
});

describe('URL path encoding of names', () => {
    it('encodes names passed to path-based lookups but keeps messages unencoded', async () => {
        const { client, api } = fakeClient();
        await resolveUser(client, { username: 'alice#typo' });
        expect(api.getUserByUsername).toHaveBeenCalledWith('alice%23typo');
        await resolveTeam(client, { team_name: 'a/b?c' });
        expect(api.getTeamByName).toHaveBeenCalledWith('a%2Fb%3Fc');
        await resolveChannel(client, { channel_name: 'town-square#typo', team_id: TEAM_ID });
        expect(api.getChannelByName).toHaveBeenCalledWith(TEAM_ID, 'town-square%23typo', true);
        await resolveChannel(client, { channel_name: 'a/b', team_name: 'x?y' });
        expect(api.getChannelByNameAndTeamName).toHaveBeenCalledWith('x%3Fy', 'a%2Fb', true);
    });

    it('shows the unencoded normalized name in not-found hints', async () => {
        const { client } = fakeClient({
            getUserByUsername: vi.fn(async () => {
                throw clientError(404);
            }),
        });
        await expect(resolveUser(client, { username: 'Alice#Typo' })).rejects.toThrow(
            'User "alice#typo" was not found',
        );
    });

    it('does not encode usernames sent in the body of getProfilesByUsernames', async () => {
        const { client, api } = fakeClient();
        await resolveUsers(client, { usernames: ['alice'] });
        expect(api.getProfilesByUsernames).toHaveBeenCalledWith(['alice']);
    });
});

describe('dot-segment names and malformed responses', () => {
    it('rejects names made only of dots without calling the API', async () => {
        const { client, api } = fakeClient();
        await expect(resolveUser(client, { username: '..' })).rejects.toThrow(/not a valid name/);
        await expect(resolveUser(client, { username: '@.' })).rejects.toThrow(/not a valid name/);
        await expect(resolveTeam(client, { team_name: '..' })).rejects.toThrow(/not a valid name/);
        await expect(resolveChannel(client, { channel_name: '...', team_id: TEAM_ID })).rejects.toBeInstanceOf(
            ValidationError,
        );
        expect(api.getUserByUsername).not.toHaveBeenCalled();
        expect(api.getTeamByName).not.toHaveBeenCalled();
        expect(api.getChannelByName).not.toHaveBeenCalled();
    });

    it('treats a non-object or id-less response as not found', async () => {
        const bad = [[], [{ id: USER_ID }], {}, { id: '' }, null];
        for (const response of bad) {
            const { client } = fakeClient({
                getUserByUsername: vi.fn(async () => response),
                getTeamByName: vi.fn(async () => response),
                getChannelByName: vi.fn(async () => response),
            });
            await expect(resolveUser(client, { username: 'alice' })).rejects.toThrow(/was not found/);
            await expect(resolveTeam(client, { team_name: 'x' })).rejects.toThrow(/was not found/);
            await expect(resolveChannel(client, { channel_name: 'c', team_id: TEAM_ID })).rejects.toThrow(
                /was not found/,
            );
        }
    });
});

describe('resolveUser', () => {
    it('returns user_id as is and prefers it over username', async () => {
        const { client, api } = fakeClient();
        await expect(resolveUser(client, { user_id: USER_ID, username: 'alice' })).resolves.toBe(USER_ID);
        expect(api.getUserByUsername).not.toHaveBeenCalled();
    });

    it('normalizes username (trim, lowercase, leading @)', async () => {
        const { client, api } = fakeClient();
        await expect(resolveUser(client, { username: ' @Alice ' })).resolves.toBe(USER_ID);
        expect(api.getUserByUsername).toHaveBeenCalledWith('alice');
    });

    it('strips only one leading @', async () => {
        const { client, api } = fakeClient();
        await resolveUser(client, { username: '@@alice' });
        expect(api.getUserByUsername).toHaveBeenCalledWith('%40alice');
    });

    it('rejects an empty username after normalization', async () => {
        const { client } = fakeClient();
        await expect(resolveUser(client, { username: ' @ ' })).rejects.toBeInstanceOf(ValidationError);
    });

    it('rejects a non-ID user_id with a hint', async () => {
        const { client } = fakeClient();
        await expect(resolveUser(client, { user_id: 'alice' })).rejects.toThrow(/user_id "alice".*use username/);
    });

    it('rejects when no reference is given', async () => {
        const { client } = fakeClient();
        await expect(resolveUser(client, {})).rejects.toThrow('Specify either user_id or username.');
    });

    it('turns a 404 into a ValidationError with a login-name hint', async () => {
        const { client } = fakeClient({
            getUserByUsername: vi.fn(async () => {
                throw clientError(404);
            }),
        });
        const promise = resolveUser(client, { username: 'Alice Smith' });
        await expect(promise).rejects.toBeInstanceOf(ValidationError);
        await expect(promise).rejects.toThrow(/login name without "@", not the display name/);
    });

    it('passes through 403 errors', async () => {
        const error = clientError(403);
        const { client } = fakeClient({
            getUserByUsername: vi.fn(async () => {
                throw error;
            }),
        });
        await expect(resolveUser(client, { username: 'alice' })).rejects.toBe(error);
    });
});

describe('resolveUsers', () => {
    it('returns the de-duplicated union of user_ids and usernames', async () => {
        const { client, api } = fakeClient();
        const ids = await resolveUsers(client, {
            user_ids: [USER_ID_2, USER_ID],
            usernames: ['@Alice', 'bob', 'alice'],
        });
        expect(ids).toEqual([USER_ID_2, USER_ID]);
        expect(api.getProfilesByUsernames).toHaveBeenCalledWith(['alice', 'bob']);
    });

    it('does not call the API when only ids are given', async () => {
        const { client, api } = fakeClient();
        await expect(resolveUsers(client, { user_ids: [USER_ID] })).resolves.toEqual([USER_ID]);
        expect(api.getProfilesByUsernames).not.toHaveBeenCalled();
    });

    it('returns an empty list when nothing is given', async () => {
        const { client } = fakeClient();
        await expect(resolveUsers(client, {})).resolves.toEqual([]);
    });

    it('fails as a whole and lists unknown usernames', async () => {
        const { client } = fakeClient();
        const promise = resolveUsers(client, { usernames: ['alice', 'Nobody', 'ghost'] });
        await expect(promise).rejects.toBeInstanceOf(ValidationError);
        await expect(promise).rejects.toThrow(/"nobody", "ghost"/);
    });

    it('rejects ids that are not ID-shaped', async () => {
        const { client } = fakeClient();
        await expect(resolveUsers(client, { user_ids: ['alice'] })).rejects.toThrow(/user_ids "alice".*usernames/);
    });
});
