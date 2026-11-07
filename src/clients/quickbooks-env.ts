import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

type QuickbooksTokens = {
  readonly refreshToken?: string;
  readonly realmId?: string;
};

export class QuickbooksEnv {
  private readonly filePath: string;
  private readonly explicit: boolean;
  readonly values: Readonly<NodeJS.ProcessEnv>;

  constructor() {
    const override = process.env.QUICKBOOKS_ENV_FILE;
    if (override !== undefined && !path.isAbsolute(override)) {
      throw new TypeError('QUICKBOOKS_ENV_FILE must be an absolute file path');
    }
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    this.filePath = override ?? path.join(moduleDir, '..', '..', '.env');
    this.explicit = override !== undefined;
    const result = dotenv.config({ path: this.filePath, override: this.explicit });
    if (this.explicit && result.error) throw result.error;
    // An explicit client store must not borrow missing auth fields from another grant.
    this.values = this.explicit ? result.parsed || {} : process.env;
  }

  reloadTokens(): QuickbooksTokens | undefined {
    if (!this.explicit) return undefined;
    const values = dotenv.parse(fs.readFileSync(this.filePath, 'utf8'));
    return { refreshToken: values.QUICKBOOKS_REFRESH_TOKEN, realmId: values.QUICKBOOKS_REALM_ID };
  }

  saveTokens(tokens: QuickbooksTokens): void {
    const envContent = fs.existsSync(this.filePath) ? fs.readFileSync(this.filePath, 'utf8') : '';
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
    } catch (err) {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      throw err;
    }
  }
}
