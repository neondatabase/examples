import { parseEnv } from '@neon/env';
import config from '../neon';

export const env = parseEnv(config, 'factory');
