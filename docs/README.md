# Documentation

Every page is written in plain language. Pick the path that fits what you want to do.

## I want to look first

| Page | What you get |
|---|---|
| [The control panel and the demo](UI.md) | A demo project with two simulated orgs. No org, no login and no network is used |
| [Pages: what the human sees](PAGES.md) | The page the engine builds for every stage, and the story page of a ticket |
| [Verification status](VERIFICATION.md) | What was tested, with what, and what was not |

## I want to set it up

| Page | What you get |
|---|---|
| [Setup](SETUP.md) | From an empty folder to the first ticket |
| [Configuration](CONFIGURATION.md) | Every file under `orgtomo.config/`, with defaults |
| [Hosts](HOSTS.md) | Claude Code, and the files for Codex, Cursor, GitHub Copilot and Antigravity |
| [Upgrading from 0.3](MIGRATION.md) | The one-time upgrade of a workspace, and the way back |
| [Commands](COMMANDS.md) | Every slash command and every `orgtomo` command |

## I want to understand how it works

| Page | What you get |
|---|---|
| [Architecture](ARCHITECTURE.md) | Design rules, building blocks file by file, a stage step by step |
| [Agents](AGENTS.md) | Who does what, and what each agent may not do |
| [The org map](ORG-MAP.md) | How the org is read, what a link means, snapshots, where the map is blind |
| [Answers without a ticket](ANSWERS.md) | `orgtomo ask`: facts with a source, and how the service was measured |
| [Browser journeys](BROWSER.md) | Checked browser sessions and the read-back that counts as proof |
| [Knowledge](KNOWLEDGE.md) | Learning, meetings, people, source adapters, reader views in three languages |

## I have to decide whether to trust it

| Page | What you get |
|---|---|
| [Safety model and its limits](SAFETY.md) | Every rule, what enforces it, and what the guards cannot do |
| [Verification status](VERIFICATION.md) | Tested offline, checked against a real tool, or not verified, item by item |
| [Security policy](../SECURITY.md) | How to report a vulnerability, and what counts as one |
| [Operations](OPERATIONS.md) | Measuring, cost, retention, export, and recovery when something is damaged |

## I want to contribute or follow releases

| Page | What you get |
|---|---|
| [Contributing](../CONTRIBUTING.md) | Setup, branches, what a good change includes |
| [How a version is released](RELEASING.md) | Branches, checks, tags, and how every version stays installable |
| [Changelog](../CHANGELOG.md) | What changed in each version, and what breaks a habit |

## Conventions of these pages

- A sentence about what Orgtomo does is backed by a test or by a cited source. Where something was not run for real, the page says so.
- Commands are shown as you type them. A slash command (`/orgtomo:approve`) is typed in the coding agent. An `orgtomo ...` command is typed in a terminal.
- Org names, ticket keys and addresses in examples are invented.
