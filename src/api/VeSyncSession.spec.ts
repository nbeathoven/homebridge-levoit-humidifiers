import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logger } from 'homebridge';
import VeSync from './VeSync';
import DebugMode from '../debugMode';

// Exercise the real session loader and atomic writer. Never contact VeSync.
for (const unit of ['seconds', 'milliseconds']) {
  for (const expired of [false, true]) {
    it(`handles ${expired ? 'expired' : 'valid'} VeSync claims in ${unit} during restart and runtime`, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'levoit-test-'));
      try {
        const file = join(dir, 'test.json');
        const log = {
          debug() {},
          info() {},
          warn() {},
          error() {},
        } as unknown as Logger;
        const client = new VeSync(
          'test',
          'dummy',
          { platform: 'test' },
          new DebugMode(false, log),
          log,
          file,
        );
        const now = Math.floor(Date.now() / 1000) * 1000;
        const issued = now - 120000,
          expires = now + (expired ? -60000 : 60000);
        const divisor = unit === 'seconds' ? 1000 : 1;
        const claims = { iat: issued / divisor, exp: expires / divisor };
        const token =
          'mock.' +
          Buffer.from(JSON.stringify(claims)).toString('base64url') +
          '.mock';
        await writeFile(
          file,
          JSON.stringify({
            token,
            baseURL: 'https://example.invalid',
            accountId: 'test',
            issuedAt: claims.iat * 1000,
            expiresAt: claims.exp,
            lastValidatedAt: now,
          }),
        );
        let logins = 0;
        Object.assign(client, {
          login: async () => {
            logins++;
            return false;
          },
        });
        const internal = client as unknown as {
          token: string;
          isTokenValid(): boolean;
        };
        internal.token = token;
        assert.equal(internal.isTokenValid(), !expired);
        assert.equal(await client.startSession(), !expired);
        assert.equal(logins, expired ? 1 : 0);
        if (!expired) {
          const saved = JSON.parse(await readFile(file, 'utf8'));
          assert.equal(saved.issuedAt, issued);
          assert.equal(saved.expiresAt, expires);
          assert.equal(saved.token, token);
          assert.equal((await stat(file)).mode & 0o777, 0o600);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
}
