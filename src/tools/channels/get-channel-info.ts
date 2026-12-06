import type { Channel } from '@mattermost/types/channels';
import { z } from 'zod';
import type { MattermostClient } from '../../mattermost/client.js';
import { channelRefFields, resolveChannel } from '../resolve.js';
import { idSchema, type StructuredToolResult, toolStructuredResult } from '../shared.js';
import { Tool } from '../tool.js';

const inputSchema = z.strictObject({ ...channelRefFields });
type GetChannelInfoInput = z.infer<typeof inputSchema>;

export const GetChannelInfoOutputSchema = z.strictObject({
    channelId: idSchema.describe('The channel ID'),
    teamId: idSchema.describe('The team ID that owns the channel'),
    displayName: z.string().describe('The channel display name'),
    name: z.string().describe('The channel url-friendly name'),
    type: z.string().optional().describe('The channel type'),
    purpose: z.string().optional().describe('The channel purpose'),
    header: z.string().optional().describe('The channel header'),
});
export type GetChannelInfoOutput = z.infer<typeof GetChannelInfoOutputSchema>;

export class GetChannelInfoTool extends Tool<
    GetChannelInfoInput,
    GetChannelInfoOutput,
    StructuredToolResult<GetChannelInfoOutput>
> {
    constructor(client: MattermostClient) {
        super(client, {
            name: 'get_channel_info',
            description:
                'Get details for a Mattermost channel. Identify the channel by channel_id, or by channel_name (URL name / slug) together with team_id or team_name.',
            inputSchema,
            outputSchema: GetChannelInfoOutputSchema,
            handler: getChannelInfo,
        });
    }
}

async function getChannelInfo(
    client: MattermostClient,
    input: GetChannelInfoInput,
): Promise<StructuredToolResult<GetChannelInfoOutput>> {
    const { channel_id } = await resolveChannel(client, input);
    const channel: Channel = await client.api.getChannel(channel_id);
    const output: GetChannelInfoOutput = {
        channelId: channel.id,
        teamId: channel.team_id,
        displayName: channel.display_name,
        name: channel.name,
        type: channel.type,
        purpose: channel.purpose,
        header: channel.header,
    };
    return toolStructuredResult(output);
}
