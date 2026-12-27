import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import accessKey from './test/fixtures/access-key.json' with { type: 'json' };

const migrations = await readD1Migrations('./migrations');

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          // Test-only key: never use this value in production.
          NOTE_DATA_KEYS: JSON.stringify({ test: '_Zk5WlRx21WM_AxIJN_MZanhMZLOtg4kEvXby4wEFtg' }),
          NOTE_ACTIVE_KEY: 'test',
          ACCESS_TEAM_DOMAIN: 'https://test.cloudflareaccess.com',
          ACCESS_AUD: 'test-aud',
          ACCESS_ALLOWED_EMAIL: 'owner@example.com',
          ACCESS_JWKS_JSON: JSON.stringify(accessKey.jwks),
          ENABLE_IMPORT: '1',
          TEST_MIGRATIONS: migrations,
        },
      },
    }),
  ],
  test: {
    setupFiles: ['./test/setup.ts'],
  },
});
