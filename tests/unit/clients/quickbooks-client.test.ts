import { describe, it, expect, beforeEach } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { credentialSandbox, inherited, storeContent } from '../../mocks/quickbooks-env-sandbox';

describe('QuickBooks credential file isolation', () => {
  let sandbox: string;
  let clientA: string;
  let clientB: string;
  const fixture = credentialSandbox();
  const { startClient, refreshClient } = fixture;

  beforeEach(() => {
    sandbox = fixture.root;
    clientA = fixture.clientA;
    clientB = fixture.clientB;
  });

  it('loads only the explicit auth settings and persists to the captured file', async () => {
    const { child, ready } = await startClient({
      ...inherited, QUICKBOOKS_ENV_FILE: clientA,
      TEST_RESELECT_ENV_FILE: clientB, TEST_ROTATED_TOKEN: 'rotated-a',
    });
    expect(ready).toEqual({ status: 'ready' });

    const result = await refreshClient(child);

    expect(result).toEqual({ status: 'refreshed', request: {
      clientId: 'client-a', clientSecret: 'client-a-secret', refreshToken: 'client-a-refresh',
      environment: 'sandbox', redirectUri: 'http://localhost:8000/callback',
    } });
    expect(fs.readFileSync(clientA, 'utf8')).toBe(storeContent('client-a').replace('client-a-refresh', 'rotated-a'));
    expect(fs.readFileSync(clientB, 'utf8')).toBe(storeContent('client-b'));
    expect(fs.readFileSync(path.join(sandbox, '.env'), 'utf8')).toBe(storeContent('root'));
  });

  it('uses the saved rotation in a later process sharing the same client file', async () => {
    const first = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: clientA, TEST_ROTATED_TOKEN: 'first-rotation' });
    expect(first.ready).toEqual({ status: 'ready' });
    expect(await refreshClient(first.child)).toMatchObject({ status: 'refreshed' });
    const second = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: clientA, TEST_ROTATED_TOKEN: 'second-rotation' });
    expect(second.ready).toEqual({ status: 'ready' });

    const result = await refreshClient(second.child);

    expect(result).toMatchObject({ status: 'refreshed', request: { refreshToken: 'first-rotation' } });
    expect(dotenv.parse(fs.readFileSync(clientA)).QUICKBOOKS_REFRESH_TOKEN).toBe('second-rotation');
  });

  it('reloads another process rotation before refreshing an already initialized client', async () => {
    const waiting = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: clientA, TEST_ROTATED_TOKEN: 'last-rotation' });
    expect(waiting.ready).toEqual({ status: 'ready' });
    const other = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: clientA, TEST_ROTATED_TOKEN: 'other-rotation' });
    expect(other.ready).toEqual({ status: 'ready' });
    expect(await refreshClient(other.child)).toMatchObject({ status: 'refreshed' });

    const result = await refreshClient(waiting.child);

    expect(result).toMatchObject({ status: 'refreshed', request: { refreshToken: 'other-rotation' } });
    expect(dotenv.parse(fs.readFileSync(clientA)).QUICKBOOKS_REFRESH_TOKEN).toBe('last-rotation');
  });

  it.each([false, true])('keeps the module-relative default file and inherited precedence (override=%s)', async override => {
    const { child, ready } = await startClient({ ...(override ? inherited : {}), TEST_ROTATED_TOKEN: 'legacy-rotation' });
    expect(ready).toEqual({ status: 'ready' });

    const result = await refreshClient(child);

    expect(result).toMatchObject({ status: 'refreshed', request: {
      clientId: override ? 'inherited-client' : 'root',
      refreshToken: override ? 'inherited-refresh' : 'root-refresh',
    } });
    expect(dotenv.parse(fs.readFileSync(path.join(sandbox, '.env'))).QUICKBOOKS_REFRESH_TOKEN).toBe('legacy-rotation');
    expect(fs.readFileSync(clientA, 'utf8')).toBe(storeContent('client-a'));
  });

  it.each(['relative.env', ''])('rejects a non-absolute explicit path (%s)', async envFile => {
    const { ready } = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: envFile });

    expect(ready).toEqual({ status: 'error', message: 'QUICKBOOKS_ENV_FILE must be an absolute file path' });
  });

  it('rejects an unreadable explicit file instead of using inherited credentials or the default file', async () => {
    const { ready } = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: path.join(sandbox, 'missing.env') });

    expect(ready).toMatchObject({ status: 'error', message: expect.stringContaining('ENOENT') });
  });

  it.each(['QUICKBOOKS_CLIENT_ID', 'QUICKBOOKS_CLIENT_SECRET'])(
    'rejects an explicit file missing %s instead of borrowing from the parent environment', async field => {
    const values = dotenv.parse(storeContent('client-a'));
    delete values[field];
    fs.writeFileSync(clientA, Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n'));

    const { ready } = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: clientA });

    expect(ready).toMatchObject({ status: 'error', message: expect.stringContaining('Client ID, Client Secret') });
  });

  it.each([
    ['QUICKBOOKS_REFRESH_TOKEN', undefined], ['QUICKBOOKS_REFRESH_TOKEN', ''],
    ['QUICKBOOKS_REALM_ID', undefined], ['QUICKBOOKS_REALM_ID', ''],
  ] as const)(
    'keeps partial %s=%s private during pre-consent setup', async (field, value) => {
    const values = dotenv.parse(storeContent('client-a'));
    if (value === undefined) delete values[field];
    else values[field] = value;
    fs.writeFileSync(clientA, Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n'));
    const client = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: clientA });
    expect(client.ready).toEqual({ status: 'ready' });

    expect(await refreshClient(client.child)).toMatchObject({
      status: 'error', oauthCalls: 0, message: expect.stringContaining('Interactive OAuth is forbidden'),
    });
  });

  it('adopts its own mocked consent grant in a partial file without borrowing the parent grant', async () => {
    const values = dotenv.parse(storeContent('client-a'));
    delete values.QUICKBOOKS_REFRESH_TOKEN;
    delete values.QUICKBOOKS_REALM_ID;
    fs.writeFileSync(clientA, Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n'));
    const client = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: clientA,
      TEST_COMPLETE_CONSENT: '1', TEST_ROTATED_TOKEN: 'own-rotation' });
    expect(client.ready).toEqual({ status: 'ready' });

    const result = await refreshClient(client.child);

    expect(result).toMatchObject({ status: 'refreshed', request: { clientId: 'client-a', refreshToken: 'consent-refresh' } });
    expect(dotenv.parse(fs.readFileSync(clientA))).toMatchObject({
      QUICKBOOKS_REFRESH_TOKEN: 'own-rotation', QUICKBOOKS_REALM_ID: 'consent-realm',
    });
    expect(fs.readFileSync(path.join(sandbox, '.env'), 'utf8')).toBe(storeContent('root'));
  });
});
