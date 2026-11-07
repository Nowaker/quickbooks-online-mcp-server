import { describe, it, expect } from '@jest/globals';
import { once } from 'events';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { credentialSandbox, inherited, storeContent } from '../../mocks/quickbooks-env-sandbox';

describe('QuickBooks refresh across processes', () => {
  const fixture = credentialSandbox();
  const { startClient, refreshClient } = fixture;

  it('serializes concurrent refreshes for one file while another client file remains independent', async () => {
    const activePath = path.join(fixture.root, 'oauth-active');
    const first = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: fixture.clientA,
      TEST_PAUSE_REFRESH: '1', TEST_ACTIVE_REFRESH: activePath, TEST_ROTATED_TOKEN: 'first-rotation' });
    const second = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: fixture.clientA,
      TEST_REPORT_REQUEST: '1', TEST_ACTIVE_REFRESH: activePath, TEST_ROTATED_TOKEN: 'second-rotation' });
    expect(first.ready).toEqual({ status: 'ready' });
    expect(second.ready).toEqual({ status: 'ready' });
    const firstEntered = once(first.child, 'message');
    const firstResult = refreshClient(first.child);
    expect(await firstEntered).toEqual([{ status: 'refreshing' }]);

    const secondRequested = once(second.child, 'message');
    const secondResult = refreshClient(second.child);
    expect(await secondRequested).toEqual([{ status: 'requesting' }]);
    const independent = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: fixture.clientB, TEST_ROTATED_TOKEN: 'independent-rotation' });
    expect(independent.ready).toEqual({ status: 'ready' });
    expect(await refreshClient(independent.child)).toMatchObject({ status: 'refreshed', request: { refreshToken: 'client-b-refresh' } });
    first.child.send('complete');

    expect(await firstResult).toMatchObject({ status: 'refreshed' });
    expect(await secondResult).toMatchObject({ status: 'refreshed', request: { refreshToken: 'first-rotation' } });
    expect(dotenv.parse(fs.readFileSync(fixture.clientA)).QUICKBOOKS_REFRESH_TOKEN).toBe('second-rotation');
    expect(dotenv.parse(fs.readFileSync(fixture.clientB)).QUICKBOOKS_REFRESH_TOKEN).toBe('independent-rotation');
    expect(fs.readFileSync(path.join(fixture.root, '.env'), 'utf8')).toBe(storeContent('root'));
  });

  it.each(['QUICKBOOKS_CLIENT_ID', 'QUICKBOOKS_REALM_ID'])('rejects a replacement %s before sending an OAuth request', async field => {
    const client = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: fixture.clientA, TEST_ROTATED_TOKEN: 'old-process-rotation' });
    expect(client.ready).toEqual({ status: 'ready' });
    const values = dotenv.parse(storeContent('client-a'));
    values[field] = 'replacement';
    values.QUICKBOOKS_REFRESH_TOKEN = 'replacement-refresh';
    const replacement = Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n');
    fs.writeFileSync(fixture.clientA, replacement);

    const result = await refreshClient(client.child);

    expect(result).toMatchObject({ status: 'error', oauthCalls: 0, message: expect.stringContaining('identity changed') });
    expect(fs.readFileSync(fixture.clientA, 'utf8')).toBe(replacement);
  });

  it('rejects an identity replacement during OAuth without overwriting the new grant', async () => {
    const client = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: fixture.clientA,
      TEST_PAUSE_REFRESH: '1', TEST_ROTATED_TOKEN: 'old-process-rotation' });
    expect(client.ready).toEqual({ status: 'ready' });
    const entered = once(client.child, 'message');
    const result = refreshClient(client.child);
    expect(await entered).toEqual([{ status: 'refreshing' }]);

    fs.writeFileSync(fixture.clientA, storeContent('replacement'));
    client.child.send('complete');

    expect(await result).toMatchObject({ status: 'error', oauthCalls: 1, message: expect.stringContaining('identity changed') });
    expect(fs.readFileSync(fixture.clientA, 'utf8')).toBe(storeContent('replacement'));
  });

  it('recovers the file lock immediately after a refreshing process is killed', async () => {
    const owner = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: fixture.clientA, TEST_PAUSE_REFRESH: '1' });
    expect(owner.ready).toEqual({ status: 'ready' });
    const entered = once(owner.child, 'message');
    const abandoned = refreshClient(owner.child);
    expect(await entered).toEqual([{ status: 'refreshing' }]);
    owner.child.kill('SIGKILL');
    await abandoned;
    const successor = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: fixture.clientA, TEST_ROTATED_TOKEN: 'recovered-rotation' });
    expect(successor.ready).toEqual({ status: 'ready' });

    expect(await refreshClient(successor.child)).toMatchObject({ status: 'refreshed', request: { refreshToken: 'client-a-refresh' } });
  });

  it('releases the file lock when OAuth refresh rejects', async () => {
    const failed = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: fixture.clientA, TEST_FAIL_REFRESH: '1' });
    expect(failed.ready).toEqual({ status: 'ready' });
    expect(await refreshClient(failed.child)).toMatchObject({ status: 'error', oauthCalls: 1 });
    const successor = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: fixture.clientA, TEST_ROTATED_TOKEN: 'successor-rotation' });
    expect(successor.ready).toEqual({ status: 'ready' });

    expect(await refreshClient(successor.child)).toMatchObject({ status: 'refreshed', request: { refreshToken: 'client-a-refresh' } });
  });

  it('closes failed consent and rejects a queued callback without writing after settlement', async () => {
    const partial = 'QUICKBOOKS_CLIENT_ID=client-a\nQUICKBOOKS_CLIENT_SECRET=client-a-secret\n';
    fs.writeFileSync(fixture.clientA, partial);
    const failed = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: fixture.clientA,
      TEST_COMPLETE_CONSENT: '1', TEST_CONSENT_FAILURE_THEN_LATE: '1' });
    expect(failed.ready).toEqual({ status: 'ready' });

    const result = await refreshClient(failed.child);

    expect(result).toMatchObject({ status: 'error', oauthCalls: 0, consentTokenCalls: 1,
      consentServerClosed: true, lateCallbackStatus: 409 });
    expect(fs.readFileSync(fixture.clientA, 'utf8')).toBe(partial);
  });

  it('times out a contending process without making an OAuth request', async () => {
    const owner = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: fixture.clientA, TEST_PAUSE_REFRESH: '1' });
    expect(owner.ready).toEqual({ status: 'ready' });
    const entered = once(owner.child, 'message');
    const ownerResult = refreshClient(owner.child);
    expect(await entered).toEqual([{ status: 'refreshing' }]);
    const contender = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: fixture.clientA, TEST_ROTATED_TOKEN: 'contender-rotation' });
    expect(contender.ready).toEqual({ status: 'ready' });

    const result = await refreshClient(contender.child);
    owner.child.send('complete');
    await ownerResult;

    expect(result).toMatchObject({ status: 'error', oauthCalls: 0, message: expect.stringContaining('lock timed out') });
  }, 40000);
});
