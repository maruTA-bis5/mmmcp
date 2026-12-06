import { ClientError } from '@mattermost/client';
import { z } from 'zod';

import type { MattermostClient } from '../mattermost/client.js';
import { ValidationError } from '../utils/errors.js';
import { idSchema } from './shared.js';

const MATTERMOST_ID_PATTERN = /^[a-z0-9]{26}$/;

const teamIdSchema = idSchema.optional().describe('Team ID. Takes precedence over team_name.');
const teamNameSchema = z
    .string()
    .min(1)
    .optional()
    .describe('Team URL name (slug), not the display name. Ignored when team_id is given.');

/** Input fields to identify a team by ID or URL name. */
export const teamRefFields = { team_id: teamIdSchema, team_name: teamNameSchema };

/** Input fields to identify a channel by ID, or by URL name together with a team. */
export const channelRefFields = {
    channel_id: idSchema.optional().describe('Channel ID. Takes precedence over channel_name.'),
    channel_name: z
        .string()
        .min(1)
        .optional()
        .describe(
            'Channel URL name (slug), not the display name. Requires team_id or team_name. Ignored when channel_id is given.',
        ),
    team_id: idSchema
        .optional()
        .describe(
            "Team ID that contains the channel. Required (or team_name) with channel_name; if given with channel_id it must match the channel's team. Takes precedence over team_name.",
        ),
    team_name: z
        .string()
        .min(1)
        .optional()
        .describe(
            "Team URL name (slug), not the display name, of the team that contains the channel. Required (or team_id) with channel_name; if given with channel_id it must match the channel's team. Ignored when team_id is given.",
        ),
};

/** Input fields to identify a user by ID or username. */
export const userRefFields = {
    user_id: idSchema.optional().describe('User ID. Takes precedence over username.'),
    username: z
        .string()
        .min(1)
        .optional()
        .describe(
            'Username (login name, with or without a leading "@"), not the display name. Ignored when user_id is given.',
        ),
};

export interface TeamRefInput {
    team_id?: string | undefined;
    team_name?: string | undefined;
}

export interface ChannelRefInput extends TeamRefInput {
    channel_id?: string | undefined;
    channel_name?: string | undefined;
}

export interface UserRefInput {
    user_id?: string | undefined;
    username?: string | undefined;
}

export interface UserRefsInput {
    user_ids?: readonly string[] | undefined;
    usernames?: readonly string[] | undefined;
}

export interface TeamFieldNames {
    /** Name of the ID field as shown in error messages. Defaults to `team_id`. */
    idField?: string;
    /** Name of the URL name (slug) field as shown in error messages. Defaults to `team_name`. */
    nameField?: string;
}

export interface ChannelFieldNames {
    channelIdField?: string;
    channelNameField?: string;
    teamIdField?: string;
    teamNameField?: string;
}

export interface ResolvedChannel {
    channel_id: string;
    /** Set when the channel was looked up or cross-checked, so the owning team is known. */
    team_id?: string;
}

export function hasTeamRef({ team_id, team_name }: TeamRefInput): boolean {
    return team_id !== undefined || team_name !== undefined;
}

export async function resolveTeam(
    client: MattermostClient,
    { team_id, team_name }: TeamRefInput,
    { idField = 'team_id', nameField = 'team_name' }: TeamFieldNames = {},
): Promise<string> {
    if (team_id !== undefined) {
        return requireId(team_id, idField, nameField, 'team', 'URL name (slug)');
    }
    if (team_name !== undefined) {
        const name = normalizeName(team_name, nameField);
        const team = await lookup(
            () => client.api.getTeamByName(encodeURIComponent(name)),
            `Team "${name}" was not found. ${nameField} must be the team's URL name (slug), not its display name.`,
        );
        return team.id;
    }
    throw new ValidationError(`Specify either ${idField} or ${nameField}.`);
}

export async function resolveChannel(
    client: MattermostClient,
    { channel_id, channel_name, team_id, team_name }: ChannelRefInput,
    {
        channelIdField = 'channel_id',
        channelNameField = 'channel_name',
        teamIdField = 'team_id',
        teamNameField = 'team_name',
    }: ChannelFieldNames = {},
): Promise<ResolvedChannel> {
    if (channel_id !== undefined) {
        const channelId = requireId(channel_id, channelIdField, channelNameField, 'channel', 'URL name (slug)');
        if (!hasTeamRef({ team_id, team_name })) {
            return { channel_id: channelId };
        }
        const teamId = await resolveTeam(
            client,
            { team_id, team_name },
            { idField: teamIdField, nameField: teamNameField },
        );
        const channel = await client.api.getChannel(channelId);
        if (channel.team_id === '') {
            throw new ValidationError(
                `Channel ${channelId} is a direct/group message channel and does not belong to a team; omit ${teamIdField}/${teamNameField}.`,
            );
        }
        if (channel.team_id !== teamId) {
            throw new ValidationError(
                `Channel ${channelId} belongs to team ${channel.team_id}, not the specified team ${teamId}.`,
            );
        }
        return { channel_id: channel.id, team_id: channel.team_id };
    }
    if (channel_name !== undefined) {
        const name = normalizeName(channel_name, channelNameField);
        const hint = `Channel "${name}" was not found. ${channelNameField} must be the channel's URL name (slug), not its display name, and the team must be correct.`;
        if (team_id !== undefined) {
            const teamId = requireId(team_id, teamIdField, teamNameField, 'team', 'URL name (slug)');
            const channel = await lookup(
                () => client.api.getChannelByName(teamId, encodeURIComponent(name), true),
                hint,
            );
            return { channel_id: channel.id, team_id: channel.team_id };
        }
        if (team_name !== undefined) {
            const teamName = normalizeName(team_name, teamNameField);
            const channel = await lookup(
                () =>
                    client.api.getChannelByNameAndTeamName(
                        encodeURIComponent(teamName),
                        encodeURIComponent(name),
                        true,
                    ),
                hint,
            );
            return { channel_id: channel.id, team_id: channel.team_id };
        }
        throw new ValidationError(
            `${channelNameField} is unique only within a team; also specify ${teamIdField} or ${teamNameField}.`,
        );
    }
    throw new ValidationError(`Specify either ${channelIdField} or ${channelNameField}.`);
}

export async function resolveUser(
    client: MattermostClient,
    { user_id, username }: UserRefInput,
    { idField = 'user_id', nameField = 'username' }: { idField?: string; nameField?: string } = {},
): Promise<string> {
    if (user_id !== undefined) {
        return requireId(user_id, idField, nameField, 'user', 'login name without "@"');
    }
    if (username !== undefined) {
        const name = normalizeUsername(username, nameField);
        const user = await lookup(
            () => client.api.getUserByUsername(encodeURIComponent(name)),
            `User "${name}" was not found. ${nameField} must be the login name without "@", not the display name.`,
        );
        return user.id;
    }
    throw new ValidationError(`Specify either ${idField} or ${nameField}.`);
}

/** Resolves the union of `user_ids` and `usernames` into de-duplicated user IDs. */
export async function resolveUsers(
    client: MattermostClient,
    { user_ids, usernames }: UserRefsInput,
    { idField = 'user_ids', nameField = 'usernames' }: { idField?: string; nameField?: string } = {},
): Promise<string[]> {
    const ids = (user_ids ?? []).map(id => requireId(id, idField, nameField, 'user', 'login name without "@"'));
    const names = [...new Set((usernames ?? []).map(name => normalizeUsername(name, nameField)))];
    const resolved: string[] = [];
    if (names.length > 0) {
        const profiles = await client.api.getProfilesByUsernames(names);
        const byName = new Map(profiles.map(profile => [profile.username.toLowerCase(), profile.id]));
        const missing = names.filter(name => !byName.has(name));
        if (missing.length > 0) {
            throw new ValidationError(
                `Users not found: ${missing.map(name => `"${name}"`).join(', ')}. ${nameField} must be login names without "@", not display names.`,
            );
        }
        for (const name of names) {
            const id = byName.get(name);
            if (id !== undefined) {
                resolved.push(id);
            }
        }
    }
    return [...new Set([...ids, ...resolved])];
}

function requireId(value: string, idField: string, nameField: string, kind: string, nameKind: string): string {
    const id = value.trim();
    if (!MATTERMOST_ID_PATTERN.test(id)) {
        throw new ValidationError(
            `${idField} "${value}" is not a Mattermost ID (26 lowercase alphanumeric chars). To specify a ${kind} by its ${nameKind}, use ${nameField}.`,
        );
    }
    return id;
}

function normalizeName(value: string, field: string): string {
    const name = value.trim().toLowerCase();
    return checkName(name, field);
}

function normalizeUsername(value: string, field: string): string {
    const name = value.trim().toLowerCase().replace(/^@/, '');
    return checkName(name, field);
}

function checkName(name: string, field: string): string {
    if (name === '') {
        throw new ValidationError(`${field} must not be empty.`);
    }
    if (/^\.+$/.test(name)) {
        throw new ValidationError(`${field} "${name}" is not a valid name.`);
    }
    return name;
}

async function lookup<T extends { id: string }>(operation: () => Promise<T>, notFoundMessage: string): Promise<T> {
    try {
        const result: unknown = await operation();
        // Guards against dot-segment style inputs that make the URL path collapse into a list endpoint.
        if (typeof result !== 'object' || result === null || Array.isArray(result)) {
            throw new ValidationError(notFoundMessage);
        }
        const id = (result as { id?: unknown }).id;
        if (typeof id !== 'string' || id === '') {
            throw new ValidationError(notFoundMessage);
        }
        return result as T;
    } catch (error) {
        if (error instanceof ClientError && error.status_code === 404) {
            throw new ValidationError(notFoundMessage);
        }
        throw error;
    }
}
