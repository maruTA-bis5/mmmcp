import { describe, expect, it } from 'vitest';

import { ConfigurationError, parseConfig } from '../src/config.js';

const TOKEN = 'personal-access-token';
const USERNAME = 'mattermost-user';
const PASSWORD = 'mattermost-password';

describe('parseConfig', () => {
    it('uses command-line URL over the environment and accepts readonly mode', () => {
        const config = parseConfig(['--url', 'https://cli.example.test/path', '--readonly', '--log-level', 'debug'], {
            MATTERMOST_URL: 'https://environment.example.test',
            MATTERMOST_TOKEN: TOKEN,
        });

        expect(config).toEqual({
            mattermost: { url: 'https://cli.example.test/path', auth: { token: TOKEN } },
            readonly: true,
            logLevel: 'debug',
            sessionIdleTimeoutSeconds: 60,
        });
    });

    it('uses the environment URL when a command-line URL is absent', () => {
        const config = parseConfig([], {
            MATTERMOST_URL: 'https://mattermost.example.test',
            MATTERMOST_TOKEN: TOKEN,
        });

        expect(config.mattermost.url).toBe('https://mattermost.example.test');
    });

    it('uses username and password when a personal access token is absent', () => {
        const config = parseConfig([], {
            MATTERMOST_URL: 'https://mattermost.example.test',
            MATTERMOST_USERNAME: USERNAME,
            MATTERMOST_PASSWORD: PASSWORD,
        });

        expect(config.mattermost.auth).toEqual({ username: USERNAME, password: PASSWORD });
    });

    it('preserves a Mattermost reverse-proxy path', () => {
        const config = parseConfig(['--url', 'https://mattermost.example.test/chat/'], { MATTERMOST_TOKEN: TOKEN });

        expect(config.mattermost.url).toBe('https://mattermost.example.test/chat');
    });

    it('rejects missing credentials and invalid arguments', () => {
        expect(() => parseConfig([], {})).toThrow(ConfigurationError);
        expect(() =>
            parseConfig(['--log-level', 'verbose'], {
                MATTERMOST_URL: 'https://mattermost.example.test',
                MATTERMOST_TOKEN: TOKEN,
            }),
        ).toThrow('Invalid log level "verbose"');
        expect(() =>
            parseConfig(['--token', TOKEN], {
                MATTERMOST_URL: 'https://mattermost.example.test',
                MATTERMOST_TOKEN: TOKEN,
            }),
        ).toThrow('Unknown option "--token"');
        expect(() =>
            parseConfig([], {
                MATTERMOST_URL: 'https://mattermost.example.test',
                MATTERMOST_USERNAME: USERNAME,
            }),
        ).toThrow('MATTERMOST_TOKEN or both MATTERMOST_USERNAME and MATTERMOST_PASSWORD');
    });

    it('parses --session-idle-timeout including zero and defaults to 60', () => {
        const defaultConfig = parseConfig([], {
            MATTERMOST_URL: 'https://mattermost.example.test',
            MATTERMOST_USERNAME: USERNAME,
            MATTERMOST_PASSWORD: PASSWORD,
        });
        expect(defaultConfig.sessionIdleTimeoutSeconds).toBe(60);

        const zeroConfig = parseConfig(['--session-idle-timeout', '0'], {
            MATTERMOST_URL: 'https://mattermost.example.test',
            MATTERMOST_USERNAME: USERNAME,
            MATTERMOST_PASSWORD: PASSWORD,
        });
        expect(zeroConfig.sessionIdleTimeoutSeconds).toBe(0);

        const customWithPat = parseConfig(['--session-idle-timeout', '120'], {
            MATTERMOST_URL: 'https://mattermost.example.test',
            MATTERMOST_TOKEN: TOKEN,
        });
        expect(customWithPat.sessionIdleTimeoutSeconds).toBe(120);

        const maxConfig = parseConfig(['--session-idle-timeout', '2147483'], {
            MATTERMOST_URL: 'https://mattermost.example.test',
            MATTERMOST_TOKEN: TOKEN,
        });
        expect(maxConfig.sessionIdleTimeoutSeconds).toBe(2_147_483);
    });

    it.each(['-1', '1.5', '60s', '1e2', 'Infinity', 'NaN', '+10', '2147484', ''])(
        'rejects invalid --session-idle-timeout value %j',
        value => {
            expect(() =>
                parseConfig(['--session-idle-timeout', value], {
                    MATTERMOST_URL: 'https://mattermost.example.test',
                    MATTERMOST_TOKEN: TOKEN,
                }),
            ).toThrow(ConfigurationError);
        },
    );

    it('rejects missing --session-idle-timeout value and ignores environment variable', () => {
        expect(() =>
            parseConfig(['--session-idle-timeout'], {
                MATTERMOST_URL: 'https://mattermost.example.test',
                MATTERMOST_TOKEN: TOKEN,
            }),
        ).toThrow('Option --session-idle-timeout requires a value.');

        expect(() =>
            parseConfig(['--session-idle-timeout', '--readonly'], {
                MATTERMOST_URL: 'https://mattermost.example.test',
                MATTERMOST_TOKEN: TOKEN,
            }),
        ).toThrow('Option --session-idle-timeout requires a value.');

        const configWithEnv = parseConfig([], {
            MATTERMOST_URL: 'https://mattermost.example.test',
            MATTERMOST_TOKEN: TOKEN,
            MATTERMOST_SESSION_IDLE_TIMEOUT: '5',
        });
        expect(configWithEnv.sessionIdleTimeoutSeconds).toBe(60);
    });
});
