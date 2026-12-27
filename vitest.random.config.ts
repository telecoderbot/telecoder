import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config.js';

// The random runs (scripts/random-test.mjs) are no part of the suite: they take
// minutes, and each time do something else.
const config = mergeConfig(base, defineConfig({}));
config.test!.include = ['tests/random/random-runs.ts'];
export default config;
