import type { MattermostClient } from '../mattermost/client.js';

import { registerAddUserToChannelTool } from './channels/add-user-to-channel.js';
import { CreateChannelTool } from './channels/create-channel.js';
import { SendDmTool } from './direct-messages/send-dm.js';
import { SendGroupMessageTool } from './direct-messages/send-group-message.js';
import { CreatePostTool } from './posts/create-post.js';
import type { ToolServer } from './shared.js';
import { registerTool } from './tool.js';

export function registerWritableTools(server: ToolServer, client: MattermostClient): void {
    registerTool(server, new CreateChannelTool(client));
    registerAddUserToChannelTool(server, client);
    registerTool(server, new CreatePostTool(client));
    registerTool(server, new SendDmTool(client));
    registerTool(server, new SendGroupMessageTool(client));
}
