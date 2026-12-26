import { beforeEach, afterEach } from '@jest/globals';
import { fork } from 'child_process';
import type { ChildProcess } from 'child_process';
import { once } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import ts from 'typescript';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
export const inherited = {
  QUICKBOOKS_CLIENT_ID: 'inherited-client',
  QUICKBOOKS_CLIENT_SECRET: 'inherited-secret',
  QUICKBOOKS_REFRESH_TOKEN: 'inherited-refresh',
  QUICKBOOKS_REALM_ID: 'inherited-realm',
  QUICKBOOKS_ENVIRONMENT: 'production',
  QUICKBOOKS_REDIRECT_URI: 'http://localhost:9000/inherited',
} as const;

export function storeContent(client: string): string {
  return `# Keep this comment\nUNRELATED=value\nQUICKBOOKS_CLIENT_ID=${client}\nQUICKBOOKS_CLIENT_SECRET=${client}-secret\nQUICKBOOKS_REFRESH_TOKEN=${client}-refresh\nQUICKBOOKS_REALM_ID=${client}-realm\n`;
}

export function credentialSandbox() {
  let root: string;
  const children = new Set<ChildProcess>();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qbo-env-test-'));
    const moduleDir = path.join(root, 'dist', 'clients');
    fs.mkdirSync(moduleDir, { recursive: true });
    fs.mkdirSync(path.join(root, 'unrelated-cwd'));
    fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(root, 'node_modules'), 'dir');
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    // Relocate the real modules so the default .env is synthetic and cannot
    // resolve to the checkout's real credential file.
    const sourceDir = path.join(repoRoot, 'src', 'clients');
    for (const name of fs.readdirSync(sourceDir).filter(name => name.endsWith('.ts'))) {
      const compiled = ts.transpileModule(fs.readFileSync(path.join(sourceDir, name), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      fs.writeFileSync(path.join(moduleDir, name.replace(/\.ts$/, '.js')), compiled.outputText);
    }
    fs.writeFileSync(path.join(root, '.env'), storeContent('root'));
    fs.writeFileSync(path.join(root, 'client-a.env'), storeContent('client-a'));
    fs.writeFileSync(path.join(root, 'client-b.env'), storeContent('client-b'));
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
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function startClient(env: NodeJS.ProcessEnv) {
    const child = fork(path.join(repoRoot, 'tests', 'mocks', 'quickbooks-env-process.mjs'), [
      path.join(root, 'dist', 'clients', 'quickbooks-client.js'),
    ], {
      // The client runs flock, which only Linux keeps on the default path.
      cwd: path.join(root, 'unrelated-cwd'), env: { PATH: process.env['PATH'], ...env }, execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    children.add(child);
    const [ready]: unknown[] = await once(child, 'message');
    return { child, ready };
  }

  async function refreshClient(child: ChildProcess): Promise<unknown> {
    let result: unknown;
    const receive = (message: unknown) => { result = message; };
    child.on('message', receive);
    const closed = once(child, 'close');
    child.send('refresh');
    await closed;
    child.off('message', receive);
    return result;
  }

  return {
    get root() { return root; },
    get clientA() { return path.join(root, 'client-a.env'); },
    get clientB() { return path.join(root, 'client-b.env'); },
    startClient, refreshClient,
  };
}
