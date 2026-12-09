import path from 'node:path';
import { defineConfig } from 'vitest/config';
const client = path.resolve(__dirname, '../../../../../apps/client');
export default defineConfig({
  resolve: { alias: { '@': path.join(client, 'src') } },
  test: { environment: 'node', root: __dirname, include: ['*.test.ts'] },
});
