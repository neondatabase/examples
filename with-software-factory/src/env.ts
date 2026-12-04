import { parseEnv } from '@neon/env';
import config from '../neon';

export const env = parseEnv(config, 'factory');

// The token is the only thing protecting /mcp, and `required: true` accepts any non-empty value.
if (env.function.FACTORY_TOKEN.length < 32) {
  throw new Error(
    'FACTORY_TOKEN must be at least 32 characters, for example from openssl rand -hex 32.',
  );
}
