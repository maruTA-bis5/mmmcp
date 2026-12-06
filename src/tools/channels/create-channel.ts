import type { ServerChannel } from '@mattermost/types/channels';
import { z } from 'zod';

import type { MattermostClient } from '../../mattermost/client.js';

import { resolveTeam, teamRefFields } from '../resolve.js';
import { idSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.strictObject({
    ...teamRefFields,
    name: z
        .string()
        .min(1)
        .max(64)
        .regex(/^[a-z0-9][a-z0-9-_]*$/, 'Must use lowercase letters, numbers, hyphens, and underscores')
        .describe('URL-safe channel name'),
    display_name: z.string().min(1).max(64).describe('Human-readable channel name'),
    type: z.enum(['O', 'P']).describe('O for public; P for private'),
    header: z.string().max(1024).optional().describe('Optional channel header'),
    purpose: z.string().max(250).optional().describe('Optional channel purpose'),
});
type CreateChannelInput = z.infer<typeof inputSchema>;

export const CreateChannelOutputSchema = z.strictObject({
    channelId: idSchema.describe('The created channel ID'),
});
export type CreateChannelOutput = z.infer<typeof CreateChannelOutputSchema>;

export class CreateChannelTool extends Tool<
    CreateChannelInput,
    CreateChannelOutput,
    StructuredToolResult<CreateChannelOutput>
> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'create_channel',
            description:
                'Create a public or private Mattermost channel. Identify the team by team_id or team_name (URL name / slug).',
            inputSchema,
            outputSchema: CreateChannelOutputSchema,
            handler: createChannel,
        });
    }
}

async function createChannel(
    client: MattermostClient,
    { name, display_name, type, header, purpose, ...teamRef }: CreateChannelInput,
): Promise<StructuredToolResult<CreateChannelOutput>> {
    const team_id = await resolveTeam(client, teamRef);
    const channel: ServerChannel = await client.api.createChannel({
        team_id,
        name,
        display_name,
        type,
        ...(header === undefined ? {} : { header }),
        ...(purpose === undefined ? {} : { purpose }),
    });
    return toolStructuredResult({ channelId: channel.id });
}
