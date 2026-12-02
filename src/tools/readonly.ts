import type { MattermostClient } from '../mattermost/client.js';

import { GetChannelInfoTool } from './channels/get-channel-info.js';
import { GetChannelMembersTool } from './channels/get-channel-members.js';
import { GetUserChannelsTool } from './channels/get-user-channels.js';
import { DownloadFileTool } from './files/download-file.js';
import { ReadFileInfoTool } from './files/read-file-info.js';
import { ReadChannelTool } from './posts/read-channel.js';
import { ReadThreadTool } from './posts/read-thread.js';
import { SearchPostsTool } from './posts/search-posts.js';
import { GetServerInfoTool } from './server/get-server-info.js';
import type { ToolServer } from './shared.js';
import { GetTeamInfoTool } from './teams/get-team-info.js';
import { GetTeamMembersTool } from './teams/get-team-members.js';
import { registerTool } from './tool.js';
import { GetUserTeamsTool } from './users/get-user-teams.js';
import { SearchUsersTool } from './users/search-users.js';
import { WhoamiTool } from './users/whoami.js';

export function registerReadonlyTools(server: ToolServer, client: MattermostClient): void {
    registerTool(server, new WhoamiTool(client));

    registerTool(server, new GetServerInfoTool(client));

    registerTool(server, new GetUserTeamsTool(client));
    registerTool(server, new GetUserChannelsTool(client));
    registerTool(server, new GetChannelInfoTool(client));
    registerTool(server, new GetChannelMembersTool(client));
    registerTool(server, new GetTeamInfoTool(client));
    registerTool(server, new GetTeamMembersTool(client));
    registerTool(server, new ReadChannelTool(client));
    registerTool(server, new ReadThreadTool(client));
    registerTool(server, new SearchUsersTool(client));
    registerTool(server, new SearchPostsTool(client));
    registerTool(server, new ReadFileInfoTool(client));
    registerTool(server, new DownloadFileTool(client));
}
