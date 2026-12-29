import {
    DEFAULT_SESSION_IDLE_TIMEOUT_SECONDS,
    MAX_SESSION_IDLE_TIMEOUT_SECONDS,
    type MattermostAuth,
} from './mattermost/types.js';

export { DEFAULT_SESSION_IDLE_TIMEOUT_SECONDS, MAX_SESSION_IDLE_TIMEOUT_SECONDS };

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Config {
    mattermost: {
        url: string;
        auth: MattermostAuth;
    };
    readonly: boolean;
    logLevel: LogLevel;
    sessionIdleTimeoutSeconds: number;
}

const LOG_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error']);
const NON_NEGATIVE_INTEGER_PATTERN = /^\d+$/;

export function parseConfig(
    args: readonly string[] = process.argv.slice(2),
    environment: NodeJS.ProcessEnv = process.env,
): Config {
    let url: string | undefined;
    let readonly = false;
    let logLevel: LogLevel = 'info';
    let sessionIdleTimeoutSeconds = DEFAULT_SESSION_IDLE_TIMEOUT_SECONDS;

    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];

        if (argument === '--readonly') {
            readonly = true;
            continue;
        }

        if (argument === '--url' || argument === '--log-level' || argument === '--session-idle-timeout') {
            const value = args[index + 1];
            if (value === undefined || value.startsWith('--')) {
                throw new ConfigurationError(`Option ${argument} requires a value.`);
            }
            index += 1;

            if (argument === '--url') {
                url = value;
            } else if (argument === '--log-level') {
                if (LOG_LEVELS.has(value as LogLevel)) {
                    logLevel = value as LogLevel;
                } else {
                    throw new ConfigurationError(`Invalid log level "${value}". Use debug, info, warn, or error.`);
                }
            } else {
                sessionIdleTimeoutSeconds = parseSessionIdleTimeoutSeconds(value);
            }
            continue;
        }

        throw new ConfigurationError(`Unknown option "${argument}".`);
    }

    const mattermostUrl = url ?? environment.MATTERMOST_URL;
    const token = environment.MATTERMOST_TOKEN;
    const username = environment.MATTERMOST_USERNAME;
    const password = environment.MATTERMOST_PASSWORD;

    if (mattermostUrl === undefined || mattermostUrl.trim() === '') {
        throw new ConfigurationError('Mattermost URL is required. Provide --url or MATTERMOST_URL.');
    }
    const hasToken = token !== undefined && token.trim() !== '';
    const hasUsername = username !== undefined && username.trim() !== '';
    const hasPassword = password !== undefined && password.trim() !== '';
    if (!hasToken && (!hasUsername || !hasPassword)) {
        throw new ConfigurationError('Set MATTERMOST_TOKEN or both MATTERMOST_USERNAME and MATTERMOST_PASSWORD.');
    }

    let normalizedUrl: string;
    try {
        const parsedUrl = new URL(mattermostUrl);
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
            throw new ConfigurationError('Mattermost URL must use HTTP or HTTPS.');
        }
        normalizedUrl = `${parsedUrl.origin}${parsedUrl.pathname}`.replace(/\/+$/, '') || parsedUrl.origin;
    } catch {
        throw new ConfigurationError('Mattermost URL must be an absolute HTTP(S) URL.');
    }

    return {
        mattermost: {
            url: normalizedUrl,
            auth: hasToken
                ? { token: token as string }
                : { username: username as string, password: password as string },
        },
        readonly,
        logLevel,
        sessionIdleTimeoutSeconds,
    };
}

function parseSessionIdleTimeoutSeconds(value: string): number {
    if (!NON_NEGATIVE_INTEGER_PATTERN.test(value)) {
        throw new ConfigurationError(
            `Invalid session idle timeout "${value}". Use an integer between 0 and ${MAX_SESSION_IDLE_TIMEOUT_SECONDS}.`,
        );
    }

    const parsed = Number.parseInt(value, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_SESSION_IDLE_TIMEOUT_SECONDS) {
        throw new ConfigurationError(
            `Invalid session idle timeout "${value}". Use an integer between 0 and ${MAX_SESSION_IDLE_TIMEOUT_SECONDS}.`,
        );
    }

    return parsed;
}

export class ConfigurationError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'ConfigurationError';
    }
}
