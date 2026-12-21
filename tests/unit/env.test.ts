import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env.js';

describe('parseEnv', () => {
  it('applies default environment values when optional variables are omitted', () => {
    const parsed = parseEnv({});

    expect(parsed).toEqual({
      NODE_ENV: 'development',
      PORT: 3001,
      LOG_LEVEL: 'info',
    });
  });

  it('accepts valid explicit environment variables', () => {
    const parsed = parseEnv({
      NODE_ENV: 'production',
      PORT: '8080',
      LOG_LEVEL: 'warn',
    });

    expect(parsed).toEqual({
      NODE_ENV: 'production',
      PORT: 8080,
      LOG_LEVEL: 'warn',
    });
  });

  it('rejects invalid NODE_ENV and LOG_LEVEL values', () => {
    expect(() => parseEnv({ NODE_ENV: 'staging' })).toThrow(/Invalid environment configuration/);
    expect(() => parseEnv({ LOG_LEVEL: 'verbose' })).toThrow(/Invalid environment configuration/);
  });

  it.each(['', 'abc', '0', '-1', '65536', '3001.5'])(
    'rejects invalid PORT value: %s',
    (invalidPort) => {
      expect(() => parseEnv({ PORT: invalidPort })).toThrow(/Invalid environment configuration/);
    },
  );
});
