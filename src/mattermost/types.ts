import type { Client4 } from '@mattermost/client';

export type {
    Channel,
    ChannelMembership,
    ServerChannel,
} from '@mattermost/types/channels';
export type { FileInfo } from '@mattermost/types/files';
export type { Post, PostList, PostSearchResults } from '@mattermost/types/posts';
export type { Team, TeamMembership } from '@mattermost/types/teams';
export type { UserProfile } from '@mattermost/types/users';

export type MattermostApi = Pick<
    Client4,
    | 'getMe'
    | 'getMyTeamMembers'
    | 'getMyChannels'
    | 'getChannel'
    | 'getChannelMembers'
    | 'getTeam'
    | 'getTeamByName'
    | 'getChannelByName'
    | 'getChannelByNameAndTeamName'
    | 'getUserByUsername'
    | 'getProfilesByUsernames'
    | 'getTeamMembers'
    | 'getTeamStats'
    | 'getPosts'
    | 'getPaginatedPostThread'
    | 'getProfilesByIds'
    | 'getFileRoute'
    | 'searchUsers'
    | 'searchPostsWithParams'
    | 'createChannel'
    | 'addToChannel'
    | 'createPost'
    | 'deletePost'
    | 'createDirectChannel'
    | 'createGroupChannel'
    | 'getUrl'
>;

export const DEFAULT_SESSION_IDLE_TIMEOUT_SECONDS = 60;
export const MAX_SESSION_IDLE_TIMEOUT_SECONDS = 2_147_483;

export interface MattermostClientOptions {
    url: string;
    auth: MattermostAuth;
    sessionIdleTimeoutSeconds?: number;
    logoutTimeoutMs?: number;
}

export type MattermostAuth = { token: string } | { username: string; password: string };

export interface TokenMattermostClientOptions {
    url: string;
    token: string;
}
