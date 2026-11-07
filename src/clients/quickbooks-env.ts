import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { z } from 'zod';

const authValues = z.object({
  QUICKBOOKS_CLIENT_ID: z.string().regex(/\S/),
  QUICKBOOKS_CLIENT_SECRET: z.string().regex(/\S/),
  QUICKBOOKS_REFRESH_TOKEN: z.string().transform(value => value.trim() ? value : undefined).optional(),
  QUICKBOOKS_REALM_ID: z.string().transform(value => value.trim() ? value : undefined).optional(),
});

class QuickbooksEnvError extends Error {
  constructor(readonly reason: 'incomplete' | 'identity' | 'lock-timeout' | 'lock-failed') {
    super({
      incomplete: 'Explicit QuickBooks file requires Client ID, Client Secret',
      identity: 'QuickBooks credential file identity changed; restart this client',
      'lock-timeout': 'QuickBooks credential file lock timed out after 30 seconds',
      'lock-failed': 'Cannot acquire QuickBooks credential file lock; the flock command is required',
    }[reason]);
    this.name = 'QuickbooksEnvError';
  }
}

type QuickbooksTokens = {
  readonly refreshToken?: string;
  readonly realmId?: string;
};

export class QuickbooksEnv {
  private readonly filePath: string;
  private realmId?: string;
  readonly explicit: boolean;
  readonly values: Readonly<NodeJS.ProcessEnv>;

  constructor() {
    const override = process.env.QUICKBOOKS_ENV_FILE;
    if (override !== undefined && !path.isAbsolute(override)) {
      throw new TypeError('QUICKBOOKS_ENV_FILE must be an absolute file path');
    }
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    this.filePath = override === undefined ? path.join(moduleDir, '..', '..', '.env') : fs.realpathSync(override);
    this.explicit = override !== undefined;
    const result = dotenv.config({ path: this.filePath, override: this.explicit });
    if (this.explicit && result.error) throw result.error;
    // An explicit client store must not borrow missing auth fields from another grant.
    this.values = this.explicit ? { ...result.parsed, ...this.parseAuth(result.parsed) } : process.env;
    this.realmId = this.values.QUICKBOOKS_REALM_ID;
  }

  private parseAuth(values: unknown) {
    const parsed = authValues.safeParse(values);
    if (!parsed.success) throw new QuickbooksEnvError('incomplete');
    return parsed.data;
  }

  private checkIdentity(values: NodeJS.ProcessEnv): QuickbooksTokens {
    const current = this.parseAuth(values);
    if (current.QUICKBOOKS_CLIENT_ID !== this.values.QUICKBOOKS_CLIENT_ID ||
        current.QUICKBOOKS_REALM_ID !== this.realmId) {
      throw new QuickbooksEnvError('identity');
    }
    return { refreshToken: current.QUICKBOOKS_REFRESH_TOKEN, realmId: current.QUICKBOOKS_REALM_ID };
  }

  async withRefreshLock<T>(refresh: () => Promise<T>): Promise<T> {
    if (!this.explicit) return refresh();
    const descriptor = fs.openSync(`${this.filePath}.lock`, 'a', 0o600);
    try {
      // flock locks the inherited open-file description. This process retains
      // it after the helper exits; closing the descriptor or process death releases it.
      await new Promise<void>((resolve, reject) => {
        const helper = spawn('flock', ['--exclusive', '--timeout', '30', '--conflict-exit-code', '75', '3'], {
          stdio: ['ignore', 'ignore', 'ignore', descriptor],
        });
        helper.once('error', () => reject(new QuickbooksEnvError('lock-failed')));
        helper.once('exit', code => {
          if (code === 0) resolve();
          else reject(new QuickbooksEnvError(code === 75 ? 'lock-timeout' : 'lock-failed'));
        });
      });
      return await refresh();
    } finally {
      fs.closeSync(descriptor);
    }
  }

  reloadTokens(): QuickbooksTokens | undefined {
    if (!this.explicit) return undefined;
    return this.checkIdentity(dotenv.parse(fs.readFileSync(this.filePath, 'utf8')));
  }

  saveTokens(tokens: QuickbooksTokens): void {
    const envContent = fs.existsSync(this.filePath) ? fs.readFileSync(this.filePath, 'utf8') : '';
    if (this.explicit) this.checkIdentity(dotenv.parse(envContent));
    const envLines = envContent.split('\n');

    const updateEnvVar = (name: string, value: string) => {
      const index = envLines.findIndex(line => line.startsWith(`${name}=`));
      if (index !== -1) {
        envLines[index] = `${name}=${value}`;
      } else {
        envLines.push(`${name}=${value}`);
      }
    };

    if (tokens.refreshToken) updateEnvVar('QUICKBOOKS_REFRESH_TOKEN', tokens.refreshToken);
    if (tokens.realmId) updateEnvVar('QUICKBOOKS_REALM_ID', tokens.realmId);

    // A sibling rename keeps readers from observing a partially written token file.
    const tmpPath = `${this.filePath}.tmp.${process.pid}`;
    try {
      fs.writeFileSync(tmpPath, envLines.join('\n'), { mode: 0o600 });
      fs.renameSync(tmpPath, this.filePath);
      if (this.explicit && tokens.realmId) this.realmId = tokens.realmId;
    } catch (err) {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      throw err;
    }
  }
}
