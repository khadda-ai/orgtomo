// Commands added since 0.4, one module each. The CLI looks here before its own
// switch. A command function gets one context object and returns what to print.
//   fn.noConfig = true   the command also runs when the configuration is invalid
//   fn.summary           one line for the repository self-check and the help
import migrate from './migrate.js';
import project from './project.js';
import scope from './scope.js';
import jobs from './jobs.js';
import claim from './claim.js';
import effects from './effects.js';
import snapshot from './snapshot.js';
import { explainCmd, consumersCmd, traceCmd, accessCmd, behaviourCmd, semanticsCmd, versionsCmd, freshnessCmd, timelineCmd, syncCmd, witnessCmd } from './brain-map.js';

export const COMMANDS = {
  migrate,
  project,
  scope,
  jobs,
  claim,
  effects,
  snapshot,
  'brain explain': explainCmd,
  'brain consumers': consumersCmd,
  'brain trace': traceCmd,
  'brain access': accessCmd,
  'brain behaviour': behaviourCmd,
  'brain semantics': semanticsCmd,
  'brain versions': versionsCmd,
  'brain freshness': freshnessCmd,
  'brain timeline': timelineCmd,
  // these two exist in the CLI of 0.3 as well; the registry is asked first, so this is what runs
  'brain sync': syncCmd,
  'brain witness': witnessCmd,
};
