import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

const testDefaults: Record<string, string> = {
  POSTGRES_USER: 'tomato_test',
  POSTGRES_PASSWORD: 'tomato_test_password',
  POSTGRES_DB: 'tomato_live_test',
  POSTGRES_HOST: '127.0.0.1',
  POSTGRES_PORT: '5433',
  DATABASE_URL: 'postgresql://tomato_test:tomato_test_password@127.0.0.1:5433/tomato_live_test',
  REDIS_HOST: '127.0.0.1',
  REDIS_PORT: '6380',
  REDIS_PASSWORD: 'tomato_test_redis_password',
  REDIS_URL: 'redis://:tomato_test_redis_password@127.0.0.1:6380',
};

for (const [key, value] of Object.entries(testDefaults)) {
  if (process.env[key] === undefined) {
    process.env[key] = value;
  }
}
