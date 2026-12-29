import * as child_process from 'node:child_process';
import * as util from 'node:util';
import { Client4 } from '@mattermost/client';
import type { UserProfile } from '@mattermost/types/users';
import type { TestProject } from 'vitest/node';

import { newUserProfile } from './userProfile.js';

const execFile = util.promisify(child_process.execFile);
const mattermostUrl = 'http://127.0.0.1:8065';

const getClient = (token: string): Client4 => {
    const client = new Client4();
    client.setUrl(mattermostUrl);
    client.setToken(token);
    return client;
};

export async function setup(project: TestProject): Promise<void> {
    await execFile('docker', ['compose', '-f', 'compose-test.yml', 'up', '-d', '--wait']);

    const setupClient = getClient('');
    let adminUser: UserProfile = newUserProfile('admin', 'admin@example.com');
    adminUser.roles = 'system_admin system_user';
    setupClient.logToConsole = true;
    adminUser = await setupClient.createUser(adminUser, '', '');
    const adminClient = getClient('');
    await adminClient.login('admin', 'admin-password');
    const adminToken = await adminClient.createUserAccessToken(adminUser.id, 'admin-access-token');
    const adminAccessToken = adminToken.token ?? 'invalid';

    await adminClient.logout();

    // verify
    await getClient(adminAccessToken).getMe();

    // share to each test
    project.provide('adminAccessToken', adminAccessToken);
    project.provide('mattermostUrl', mattermostUrl);

    console.log('Docker compose up completed.');
}

declare module 'vitest' {
    export interface ProvidedContext {
        adminAccessToken: string;
        mattermostUrl: string;
    }
}

export async function teardown(): Promise<void> {
    const keepEnvs: boolean = process.env.KEEP_TEST_ENVIRONMENT === 'true';
    if (keepEnvs) {
        console.log('Keeping test environment.');
        return;
    }
    await execFile('docker', ['compose', '-f', 'compose-test.yml', 'down', '--volumes']);
    console.log('Docker compose down completed.');
}
