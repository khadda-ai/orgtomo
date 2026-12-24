// One run of the journey benchmark, in its own process. Started by
// journeys.js; not a command for people. It loads the routes module, plays one
// route once, lets the engine look at what the run wrote, and prints the facts
// on one line. Nothing is shared with any other run: not memory, not a
// workspace, not a seed.
import { workerMain } from './journeys.js';

workerMain(process.argv.slice(2)).catch((e) => { process.stderr.write(`${e.code || e.name}: ${e.message}\n`); process.exit(1); });
