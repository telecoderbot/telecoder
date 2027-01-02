/**
 * The file with the questions the user put off in the web app. The app's server
 * writes it (web/put-off.ts), and the bots read it (put-off.ts).
 */

import * as path from 'path';
import { z } from 'zod';
import { readJsonFile } from '../utils/json-store.js';

export const PUT_OFF_FILE_NAME = 'web-put-off.json';

/** What tells a question from the next one in its thread. */
const putOffMarkSchema = z.object({
  state: z.enum(['waiting', 'asks']),
  /** When the wait started, or else the turn that was the last one then. */
  when: z.union([z.number(), z.string()]),
  questions: z.array(z.number()),
  /** When the user put it off. */
  at: z.number(),
});
export type PutOffMark = z.infer<typeof putOffMarkSchema>;

const putOffSchema = z.object({
  /** By `<bot id>/<session key>`. */
  threads: z.record(z.string(), putOffMarkSchema),
});

export function readPutOff(dir: string): Record<string, PutOffMark> {
  return readJsonFile(path.join(dir, PUT_OFF_FILE_NAME), putOffSchema, 'PutOff')?.threads ?? {};
}
