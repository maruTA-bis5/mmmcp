import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { MattermostClient } from '../src/mattermost/client.js';
import { SendGroupMessageTool } from '../src/tools/direct-messages/send-group-message.js';
import { ValidationError } from '../src/utils/errors.js';

const ME = 'meidmeidmeidmeidmeidmeid12';
const ids = Array.from({ length: 9 }, (_, i) => `userid${i}`.padEnd(26, 'x'));

function fakeClient() {
    const api = {
        getMe: vi.fn(async () => ({ id: ME })),
        getProfilesByUsernames: vi.fn(async (names: string[]) =>
            names.filter(n => n !== 'ghost').map(n => ({ id: ids[Number(n.slice(-1))] ?? '', username: n })),
        ),
        createGroupChannel: vi.fn(async (_ids: string[]) => ({ id: 'channel' })),
        createPost: vi.fn(async () => ({ id: 'post' })),
    };
    return { client: { api } as unknown as MattermostClient, api };
}

async function run(client: MattermostClient, input: Record<string, unknown>) {
    const { definition } = new SendGroupMessageTool(client);
    const parsed = definition.inputSchema.parse({ message: 'hi', ...input });
    return definition.handler(client, parsed);
}

describe('send_group_message recipient validation', () => {
    it('accepts user_ids only', async () => {
        const { client, api } = fakeClient();
        await run(client, { user_ids: [ids[0], ids[1]] });
        expect(api.createGroupChannel).toHaveBeenCalledWith([ME, ids[0], ids[1]]);
    });

    it('accepts the union of user_ids and usernames and de-duplicates', async () => {
        const { client, api } = fakeClient();
        await run(client, { user_ids: [ids[0]], usernames: ['@user1', 'user0'] });
        expect(api.createGroupChannel).toHaveBeenCalledWith([ME, ids[0], ids[1]]);
    });

    it('does not count the authenticated user as a recipient', async () => {
        const { client, api } = fakeClient();
        await expect(run(client, { user_ids: [ME, ids[0]] })).rejects.toBeInstanceOf(ValidationError);
        expect(api.createGroupChannel).not.toHaveBeenCalled();
    });

    it('rejects fewer than two distinct recipients', async () => {
        const { client } = fakeClient();
        await expect(run(client, { user_ids: [ids[0], ids[0]] })).rejects.toThrow(/2 to 7/);
        await expect(run(client, { usernames: ['user0'] })).rejects.toThrow(/2 to 7/);
    });

    it('applies the 2 to 7 limit after de-duplication', async () => {
        const { client, api } = fakeClient();
        const names = ['user0', 'user1', 'user2', 'user3', 'user4', 'user5', 'user6'];
        await run(client, { usernames: [...names, '@user0'] });
        expect(api.createGroupChannel).toHaveBeenCalledTimes(1);
        await expect(run(client, { usernames: [...names, 'user7'] })).rejects.toThrow(/2 to 7/);
    });

    it('accepts duplicate user_ids beyond seven entries when distinct recipients are within the limit', async () => {
        const { client, api } = fakeClient();
        await run(client, { user_ids: [...ids.slice(0, 7), ids[0]] });
        expect(api.createGroupChannel).toHaveBeenCalledTimes(1);
    });

    it('rejects more than 50 entries per array at the schema level', async () => {
        const { client, api } = fakeClient();
        const many = Array.from({ length: 51 }, () => ids[0]);
        await expect(run(client, { user_ids: many })).rejects.toBeInstanceOf(z.ZodError);
        await expect(run(client, { usernames: many.map(() => 'user0') })).rejects.toBeInstanceOf(z.ZodError);
        expect(api.createGroupChannel).not.toHaveBeenCalled();
    });

    it('accepts exactly 50 entries per array', async () => {
        const { client, api } = fakeClient();
        const fifty = Array.from({ length: 50 }, (_, i) => ids[i % 2]);
        await run(client, { user_ids: fifty });
        await run(client, { usernames: fifty.map((_, i) => `user${i % 2}`) });
        expect(api.createGroupChannel).toHaveBeenCalledTimes(2);
    });

    it('rejects more than seven distinct recipients', async () => {
        const { client } = fakeClient();
        await expect(run(client, { user_ids: ids.slice(0, 6), usernames: ['user6', 'user7'] })).rejects.toThrow(
            /2 to 7/,
        );
    });

    it('accepts exactly seven recipients', async () => {
        const { client, api } = fakeClient();
        await run(client, { user_ids: ids.slice(0, 7) });
        expect(api.createGroupChannel).toHaveBeenCalledTimes(1);
    });

    it('rejects when no recipients are given', async () => {
        const { client } = fakeClient();
        await expect(run(client, {})).rejects.toBeInstanceOf(ValidationError);
    });

    it('fails entirely when a username is unknown', async () => {
        const { client, api } = fakeClient();
        await expect(run(client, { user_ids: [ids[0]], usernames: ['user1', 'ghost'] })).rejects.toThrow(/"ghost"/);
        expect(api.createGroupChannel).not.toHaveBeenCalled();
    });
});
