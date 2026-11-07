import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { fork } from 'child_process';
import type { ChildProcess } from 'child_process';
import { once } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import ts from 'typescript';
import dotenv from 'dotenv';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const inherited = {
  QUICKBOOKS_CLIENT_ID: 'inherited-client',
  QUICKBOOKS_CLIENT_SECRET: 'inherited-secret',
  QUICKBOOKS_REFRESH_TOKEN: 'inherited-refresh',
  QUICKBOOKS_REALM_ID: 'inherited-realm',
  QUICKBOOKS_ENVIRONMENT: 'production',
  QUICKBOOKS_REDIRECT_URI: 'http://localhost:9000/inherited',
} as const;

function storeContent(client: string): string {
  return `# Keep this comment\nUNRELATED=value\nQUICKBOOKS_CLIENT_ID=${client}\nQUICKBOOKS_CLIENT_SECRET=${client}-secret\nQUICKBOOKS_REFRESH_TOKEN=${client}-refresh\nQUICKBOOKS_REALM_ID=${client}-realm\n`;
}

describe('QuickBooks credential file isolation', () => {
  let sandbox: string;
  let clientA: string;
  let clientB: string;
  const children = new Set<ChildProcess>();

  beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'qbo-env-test-'));
    const moduleDir = path.join(sandbox, 'dist', 'clients');
    fs.mkdirSync(moduleDir, { recursive: true });
    fs.mkdirSync(path.join(sandbox, 'unrelated-cwd'));
    fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(sandbox, 'node_modules'), 'dir');
    fs.writeFileSync(path.join(sandbox, 'package.json'), '{"type":"module"}');
    // Relocate the real modules into a disposable installed layout. Its default
    // .env is synthetic; no test can load or overwrite the checkout's real .env.
    const sourceDir = path.join(repoRoot, 'src', 'clients');
    for (const name of fs.readdirSync(sourceDir).filter(name => name.endsWith('.ts'))) {
      const compiled = ts.transpileModule(fs.readFileSync(path.join(sourceDir, name), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      fs.writeFileSync(path.join(moduleDir, name.replace(/\.ts$/, '.js')), compiled.outputText);
    }
    fs.writeFileSync(path.join(sandbox, '.env'), storeContent('root'));
    clientA = path.join(sandbox, 'client-a.env');
    clientB = path.join(sandbox, 'client-b.env');
    fs.writeFileSync(clientA, storeContent('client-a'));
    fs.writeFileSync(clientB, storeContent('client-b'));
  });

  afterEach(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
    }
    children.clear();
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  async function startClient(env: NodeJS.ProcessEnv) {
    const child = fork(path.join(repoRoot, 'tests', 'mocks', 'quickbooks-env-process.mjs'), [
      path.join(sandbox, 'dist', 'clients', 'quickbooks-client.js'),
    ], {
      cwd: path.join(sandbox, 'unrelated-cwd'),
      env,
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    children.add(child);
    const [ready]: unknown[] = await once(child, 'message');
    return { child, ready };
  }

  async function refreshClient(child: ChildProcess): Promise<unknown> {
    const received = once(child, 'message');
    const exited = once(child, 'exit');
    child.send('refresh');
    const [result]: unknown[] = await received;
    await exited;
    return result;
  }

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

  it('rejects missing explicit client credentials instead of borrowing them from the parent environment', async () => {
    fs.writeFileSync(clientA, 'QUICKBOOKS_CLIENT_ID=client-a\nQUICKBOOKS_REFRESH_TOKEN=client-a-refresh\n');

    const { ready } = await startClient({ ...inherited, QUICKBOOKS_ENV_FILE: clientA });

    expect(ready).toMatchObject({ status: 'error', message: expect.stringContaining('Client ID, Client Secret') });
  });
});
