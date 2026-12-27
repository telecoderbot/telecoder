/** Imported for what it does, ahead of the modules that log something as they load. */
import { guardLogOutput } from './utils/log-output.js';

// Under the launcher the bots share a log, and each has its name in front.
guardLogOutput(console, process.env.TELECODER_INSTANCE_NAME);
