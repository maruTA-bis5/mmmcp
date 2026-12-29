import { randomUUID } from 'node:crypto';
import { Client4 } from '@mattermost/client';
import type { ServerError } from '@mattermost/types/errors';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MattermostClient } from '../../src/mattermost/client.js';
import { getAdminAccessToken, getMattermostUrl } from './testShared.js';
import { newUserProfile } from './userProfile.js';

describe('mattermost authentication', async () => {
    it('should throw an error when the access token is invalid', async () => {
        await expect(MattermostClient.create({ url: getMattermostUrl(), auth: { token: 'invalid' } })).rejects.toThrow(
            'Invalid Mattermost personal access token',
        );
    });
    it('should throw an error when the username is invalid', async () => {
        await expect(
            MattermostClient.create({ url: getMattermostUrl(), auth: { username: 'invalid', password: 'invalid' } }),
        ).rejects.toSatisfy(e => assertServerErrorId(e, 'api.user.login.invalid_credentials_email_username'));
    });
    it('should throw an error when the password is invalid', async () => {
        await expect(
            MattermostClient.create({ url: getMattermostUrl(), auth: { username: 'admin', password: 'invalid' } }),
        ).rejects.toSatisfy(e => assertServerErrorId(e, 'api.user.login.invalid_credentials_email_username'));
    });
});

describe('username/password session lifecycle', () => {
    let admin: Client4;
    let userId: string;
    let username: string;
    let password: string;

    beforeAll(async () => {
        admin = new Client4();
        admin.setUrl(getMattermostUrl());
        admin.setToken(getAdminAccessToken());

        username = `sessionuser-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
        password = `${username}-password`;
        const created = await admin.createUser(newUserProfile(username, `${username}@example.com`), '', '');
        userId = created.id;
    });

    afterAll(async () => {
        if (admin && userId) {
            await admin.updateUserActive(userId, false).catch((error: unknown) => {
                console.error(`Failed to deactivate test user ${userId}:`, error);
            });
        }
    });

    it('logs out immediately after startup verification while preserving serverVersion', async () => {
        const beforeIds = await getSessionIds(admin, userId);

        const client = await MattermostClient.create({
            url: getMattermostUrl(),
            auth: { username, password },
            sessionIdleTimeoutSeconds: 60,
        });

        try {
            expect(client.getServerVersion()).not.toBe('');
            const afterIds = await getSessionIds(admin, userId);
            const newSessions = [...afterIds].filter(id => !beforeIds.has(id));
            expect(newSessions).toEqual([]);
        } finally {
            await client.logout();
        }
    });

    it('logs in on demand and leaves no active session after completion when timeout is 0', async () => {
        const beforeIds = await getSessionIds(admin, userId);

        const client = await MattermostClient.create({
            url: getMattermostUrl(),
            auth: { username, password },
            sessionIdleTimeoutSeconds: 0,
        });

        try {
            const me = await client.withSession(async () => {
                const activeDuringCall = [...(await getSessionIds(admin, userId))].filter(id => !beforeIds.has(id));
                expect(activeDuringCall).toHaveLength(1);
                return client.api.getMe();
            });
            expect(me.username).toBe(username);

            const afterCall = [...(await getSessionIds(admin, userId))].filter(id => !beforeIds.has(id));
            expect(afterCall).toEqual([]);
        } finally {
            await client.logout();
        }
    });

    it('re-logs in once and succeeds when the active session is revoked server-side', async () => {
        const beforeIds = await getSessionIds(admin, userId);

        const client = await MattermostClient.create({
            url: getMattermostUrl(),
            auth: { username, password },
            sessionIdleTimeoutSeconds: 60,
        });

        try {
            await client.withSession(async () => {
                const firstMe = await client.api.getMe();
                expect(firstMe.username).toBe(username);

                const initialSessions = [...(await getSessionIds(admin, userId))].filter(id => !beforeIds.has(id));
                expect(initialSessions).toHaveLength(1);
                const revokedSessionId = initialSessions[0];
                if (!revokedSessionId) {
                    throw new Error('Expected an active session to revoke.');
                }

                await admin.revokeSession(userId, revokedSessionId);

                const recoveredMe = await client.api.getMe();
                expect(recoveredMe.username).toBe(username);

                const recoveredSessions = [...(await getSessionIds(admin, userId))].filter(id => !beforeIds.has(id));
                expect(recoveredSessions).toHaveLength(1);
                expect(recoveredSessions[0]).not.toBe(revokedSessionId);
            });
        } finally {
            await client.logout();
        }

        const afterLogout = [...(await getSessionIds(admin, userId))].filter(id => !beforeIds.has(id));
        expect(afterLogout).toEqual([]);
    });
});

async function getSessionIds(admin: Client4, userId: string): Promise<Set<string>> {
    const sessions = await admin.getSessions(userId);
    return new Set(sessions.map(session => session.id));
}

function assertServerErrorId(err: ServerError, expectedServerErrorId: string): boolean {
    expect(err.server_error_id).toEqual(expectedServerErrorId);
    return true;
}
