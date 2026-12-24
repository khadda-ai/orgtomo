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
import repair from './repair.js';
import qa from './qa.js';
import journey from './journey.js';
import skills from './skills.js';
import { hostsConformance, hostsFixture } from './hosts-conformance.js';
import connectors from './connectors.js';
import intent from './intent.js';
import meetingsPropose from './meetings-propose.js';
import views from './views.js';
import peoplePrefer from './people-prefer.js';
import learnRule from './learn-rule.js';
import learnCheck from './learn-check.js';
import learnObserve from './learn-observe.js';
import learnClusters from './learn-clusters.js';

export const COMMANDS = {
  migrate,
  project,
  scope,
  jobs,
  claim,
  effects,
  repair,
  qa,
  journey,
  skills,
  'hosts conformance': hostsConformance,
  'hosts fixture': hostsFixture,
  connectors,
  intent,
  'meetings propose': meetingsPropose,
  views,
  'people prefer': peoplePrefer,
  'learn rule': learnRule,
  'learn check': learnCheck,
  'learn observe': learnObserve,
  'learn clusters': learnClusters,
};
