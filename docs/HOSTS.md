# Hosts

A host is the coding tool the agents run in. Orgtomo knows five: Claude Code, OpenAI Codex, Cursor (its docs now say "Grok Build"), GitHub Copilot and Google Antigravity.

## Read this first: what has been tested

**No host was run in a real session, Claude Code included.**

Claude Code is the host the engine was written for. Its files are generated and tested offline. What was observed on a real Claude Code install is only what [VERIFICATION.md](VERIFICATION.md#verified-against-the-real-claude-code-command-line) lists with a date: a plugin update on 2026-12-22, and one install record that was read on 2026-12-24. No session was started for either. Whether the hooks, the agent files and the commands work in a session is in the same page under "not yet against a live session".

Everything for the other four hosts is built from the vendor's documentation and checked by fixture tests. It has not yet been run on the real host. A fixture test proves that Orgtomo writes the files and answers a hook the way the vendor's page describes. It does not prove that the host behaves the way its page says.

`orgtomo hosts`, `orgtomo doctor` and `orgtomo eval hosts` say the same about each host. Treat every host as a preview until you have tried it yourself.

Safety does not depend on any of this working. See [The three walls](#the-three-walls).

**Nothing in the 0.4 work ran a real host client.** Version 0.4 adds typed read tools, a strict mode for the MCP server, a fixture per host and a way to record how far a host was really tried. All of it was tested offline, with the suite's own client and with payloads written from the vendors' pages. No host gained a level from this release. A level is something you record yourself, in your own workspace, after you ran the real client. See [Conformance levels](#conformance-levels).

## What each host gets

| | Claude Code | Codex | Cursor | Copilot | Antigravity |
|---|---|---|---|---|---|
| Host id | `claude-code` | `codex` | `cursor` | `copilot` | `antigravity` |
| Tier | full | full | partial | partial | full |
| Tested | offline, no real session | docs only | docs only | docs only | docs only |
| Instructions | `CLAUDE.md`, which imports `AGENTS.md` | `AGENTS.md` | `AGENTS.md` | `AGENTS.md` | `AGENTS.md` |
| Skills | `.claude/skills/` | `.agents/skills/` | `.agents/skills/` | `.agents/skills/` | `.agents/skills/` |
| MCP servers | `.mcp.json` | `.codex/config.toml` | `.cursor/mcp.json` | `.mcp.json` | `.agents/mcp_config.json` |
| Role files | `.claude/agents/<role>.md` | `.codex/agents/<role>.toml` | `.cursor/agents/<role>.md` | `.github/agents/<role>.agent.md` | `.agents/agents/<role>.md` |
| Hook | plugin hooks, every event | `.codex/hooks.json` | `.cursor/hooks.json` | `.github/hooks/orgtomo.json` | `.agents/hooks.json` |
| Hook events used | session, prompt, tool, sub-agent, stop | before a tool | before a tool | before a tool | before a tool |
| One-shot run | `claude -p` | `codex exec` | `grok -p` | `copilot -p` | `agy -p` |
| CLI looked for | `claude` | `codex` | `cursor-agent`, `grok` | `copilot` | `agy` |

**Tier `full`** means the vendor documents all of these: project instructions, skills, a project MCP file, a role file format, a hook that can stop a tool call, and a one-shot run with JSON output and a schema. **Tier `partial`** means one of them is missing or weaker. The tier says what the host offers. It does not say that Orgtomo was tested there.

Why Cursor is partial: it has two surfaces with different folders and hook formats, and its one-shot run has no schema mode. Why Copilot is partial: hooks are a preview in VS Code, the one-shot run has no schema mode, and MCP servers run inside its sandbox when the sandbox is on.

## Turn a host on

```
orgtomo hosts                 # every known host: enabled or not, CLI found or not, files present or missing
orgtomo hosts add codex       # you run this, in your own terminal
orgtomo hosts remove codex
```

`hosts add` and `hosts remove` are human actions, like every other configuration change. They change `hosts:` in `orgtomo.config/features.yaml` and run `orgtomo sync`. You can also edit the list by hand and run `orgtomo sync`.

The default is `hosts: [claude-code]`. A workspace made before this key existed keeps working: it gets the default.

Claude Code cannot be removed in this version. Its files are always written.

## What is the same on every host

- **The engine.** `orgtomo next <KEY>` decides the order of work. Stages, gates, loops and handoff are the same code.
- **Gates and contracts.** A stage output is checked the same way wherever it was written.
- **Evidence.** Only the engine creates evidence. A claim needs an evidence id.
- **The org map.** The Org Brain is built by the engine and read through it.
- **Org rules.** Production is never written, and it is read (masked) only when the workspace allows it. Agents deploy only to the build org. The human deploys everywhere else.
- **The instructions.** One short `AGENTS.md`, the same roles, the same skills.

## The three walls

Think of three walls between an agent and your production org. Each one is independent of the next.

1. **A production login that cannot write.** Log the Salesforce CLI in to production with a user who has no permission to change anything. This wall is Salesforce's own. It holds when everything else fails. It is the first recommendation in [SAFETY.md](SAFETY.md) for this reason.
2. **The engine's own checks.** Every org action that goes through `orgtomo` is checked in the engine's code (`engine/lib/org.js`, `engine/lib/guards/`): production is refused for every write, an org is written to only when the org itself says it is a sandbox, data is masked, human-only commands are refused. This wall is the same on every host, because it is inside the command, not around it.
3. **The host's sandbox and hooks.** A seat belt. The hook stops a risky tool call before it starts, and the sandbox limits what a shell command can reach. This wall differs from host to host. It was not seen working in a real session of any host: for Claude Code it is tested offline, for the other four it is built from the vendors' pages.

**Safety must not depend on wall 3.** A hook can be untrusted, switched off, timed out or simply not called. Orgtomo is built so that walls 1 and 2 still hold then. What wall 3 adds is this: it also catches an agent that goes around the engine and types `sf` itself. Without a hook, only wall 1 stops that.

## The engine as an MCP server

`orgtomo mcp` starts a small MCP server on standard input and output. `orgtomo sync` registers it under the name `orgtomo` in each host's own MCP file. It has two kinds of tools.

### Typed read tools (0.4)

One tool per question. Each one only reads.

| Tool | Arguments | Answers |
|---|---|---|
| `orgtomo_status` | `ticket` | One ticket: status, stage, and what the engine says happens next and who does it |
| `orgtomo_work_queue` | optional `waiting_for` (`anyone`, `human`, `agent`), `include_done`, `limit`, `offset` | Open tickets and what each waits for, plus work on an org that is running or whose end is not known |
| `orgtomo_evidence` | `ticket`, optional `id`, `kind`, `limit`, `offset`, `payload_offset` | The receipts of a ticket; with `id`, one receipt, whether it is still sound, and its saved (masked) result. The login user name of the org is masked in what this tool shows |
| `orgtomo_claims` | `ticket`, optional `acceptance`, `current_only`, `limit`, `offset` | Per acceptance criterion PASS, FAIL, HOLD or NONE, and the claims behind it |
| `orgtomo_scope_health` | optional `org`, `limit`, `offset` | Which org and user each org name is bound to, and what needs attention. User names are masked. No org is contacted |
| `orgtomo_graph` | `question` (`find`, `card`, `links`, `neighbors`, `runs-on`, `tests`, `unknowns`, `map`), then `ref`, `words` or `object` as the question needs, optional `org`, `dir`, `kind`, `event`, `limit`, `offset` | The org map |
| `orgtomo_impact` | `ref`, optional `org`, `depth`, `kinds`, `limit`, `offset` | What a change to one component touches, level by level, the tests that cover it, and what the map cannot see |
| `orgtomo_ask` | `question`, optional `org`, `limit`, `cursor` | A question in words about one org: facts with the file and line or the org read behind each, what cannot be shown, candidates when the question is not exact. See [ANSWERS.md](ANSWERS.md) |

Rules that hold for all eight:

- **Arguments are checked.** An argument that is not in the list, has the wrong type or does not look like what it should be stops the call. The message names the argument. Nothing ran.
- **Arguments are requests.** No tool here takes an `actor`, a role, a path or a file name. A ticket and an org must be ones of this workspace. An org is named by its name from `orgs.yaml`, never by an alias.
- **The answer is structured.** It comes as `structuredContent` and, for clients that read text only, as the same JSON in the text.
- **The answer is bounded.** A list holds at most 100 items (25 unless you ask for more), and an answer at most about 60,000 characters. When something was cut, `page.truncated` is true, `page.total` says how much there is, `page.note` says so in words, and `page.next` holds the argument that fetches the next part. A long saved result of a receipt is cut the same way, with `payload.next`.

### The four tools of 0.3

| Tool | Arguments | Runs |
|---|---|---|
| `orgtomo_next` | `ticket` | `orgtomo next <ticket>` |
| `orgtomo_brain` | `args` (list of words) | `orgtomo brain <args...>` |
| `orgtomo_org_query` | `org`, `soql`, optional `tooling`, `ticket`, `actor` | `orgtomo org query ...` (read-only, masked) |
| `orgtomo_cli` | `args` (list of words), optional `actor` | any other `orgtomo` command |

Each of these starts the `orgtomo` command itself. There is one code path, so every refusal of the engine applies here too. `setup`, `ui`, `start`, `human` and `mcp` are refused before anything starts. Other human-only commands are refused by the command, because the call has an actor and no terminal.

An answer longer than about 60,000 characters is cut, with a note that says to ask a narrower question.

A client set up for 0.3 sees what it saw before: in the default mode the first page of `tools/list` is these four tools, and the typed tools are on the next page (`nextCursor`). A client that does not follow `nextCursor` can still call a typed tool by name. In strict mode all twelve tools are on one page.

### Who is calling: two modes

`features.yaml` has `mcp.mode`. The default is `compatible`.

| | `compatible` (default, as in 0.3) | `strict` |
|---|---|---|
| The role of a call | The caller states it (`actor`). A call with no `actor` runs as `agent`, which owns no stage. `human` is never accepted | The engine decides it: the role whose turn it is on the ticket the call names. A caller may name one of the roles the engine says are due; any other role is refused |
| `orgtomo_cli` | Any `orgtomo` command the engine does not refuse for an agent | Only commands of the ticket workflow. Everything else (human actions, configuration, `sync`, `hosts add`, logins) is closed |
| A host nobody verified | Same as any other | Read-only: reading tools and reading commands work, everything that changes something is refused |

In `compatible` mode the engine's own refusals all hold: production, the sandbox check, masking, human-only commands. What rests on the caller's word is **who did it**: evidence is recorded for the role the caller named. That is acceptable for a client you trust. For any other client use `strict`. `orgtomo doctor` warns while a host other than Claude Code is switched on in `compatible` mode.

The default stays `compatible` so that a workspace set up for 0.3 keeps working after the upgrade. See [Strict mode](#strict-mode).

Tool calls run one after another, because two engine commands at once could write the same ticket. A call the host cancels is stopped, together with the Salesforce CLI under it, and gets no reply. A call that runs longer than 15 minutes is stopped the same way.

The registration uses the full path of Node and of the engine, and sets `ORGTOMO_WORKSPACE` and `ORGTOMO_HOST` (the host the file belongs to; the server uses it only to look up the level of that host). A host started from the desktop does not always have your shell's `PATH`. Run `orgtomo sync` again after you move the workspace or change your Node version.

In Claude Code the agents do not use this server. They call `orgtomo` through Bash, where the hook stamps who is calling. That is stronger than a role the caller states itself.

## Strict mode

Set it in `orgtomo.config/features.yaml` and run `orgtomo sync`:

```yaml
mcp:
  mode: strict
```

(`ORGTOMO_MCP_MODE=strict` in the environment of the server does the same. The environment can switch strict on. It cannot switch it off.)

What changes:

1. **The engine decides the role.** For a call that names a ticket, the engine works out whose turn it is (`orgtomo next` gives the same answer) and runs the call as that role. A caller that names another role gets `WRONG_ACTOR` for anything that is recorded or changed. On a plain read the stated role is simply not used.
2. **The generic bridge is cut down.** `orgtomo_cli` accepts two lists of commands: reading commands, and the commands of the ticket workflow (`submit`, `block`, `org backup`, `org deploy`, `claim assert` and so on). A command on neither list is closed, with code `HUMAN_ONLY`. `brain drift` writes a file, so it is a workflow command and not a reading command.
   One call is about one ticket: a call that names two ticket keys is refused, and so is a recorded call for a key that does not exist as it is spelled. A read that is recorded on a ticket (`--ticket`) needs the role whose turn it is, like a change does. `orgtomo scope` and `orgtomo project` are closed here, because they print user names and folders as they are; `orgtomo_scope_health` gives the same picture with user names masked. `orgtomo doctor --orgs` contacts every org and counts as a workflow command. A reading command that is given a folder to read (`--plugin-dir`) is closed.
3. **A host that was not verified only reads.** The server knows which host started it: `orgtomo sync` writes `ORGTOMO_HOST` into each host's own MCP file. Unless a person recorded the level `guarded-sandbox-verified` for that host in this workspace, every workflow command is refused with code `READ_ONLY_HOST`. The message says that nothing ran and that nothing is run another way. A server that does not know its host is treated as the least verified one.

A configuration that is not valid somewhere does not switch strict mode off: the mode is read from the file as it is written, and when the configuration cannot be read at all the server is strict.

There is no fallback. When a host's hook is missing, untrusted or switched off, the server does not try to make up for it by guessing: the host stays read-only until someone has seen its guards work.

What strict mode does not do: it does not separate two roles inside one host session. A host with one session plays every role in turn, and the engine can only say whose turn it is. It also does not make an untested hook work. The org rules do not depend on either (wall 2 below).

## Conformance levels

How far a host was really tried is recorded per workspace, as one of four levels.

| Level | Means | Who can set it |
|---|---|---|
| `generated` | `orgtomo sync` wrote the files for the host. Nothing was run | The engine sees it for itself |
| `client-connected` | A real client loaded the files: it read the instructions and listed the engine's tools | A person |
| `read-verified` | A real client asked the engine something and got an answer; a wrong argument and a too long answer were handled | A person |
| `guarded-sandbox-verified` | A real client was stopped where it must be, a made-up role was refused, a ticket went on after a restart, an approval stayed with the human, and one ticket stage went through its gates in a sandbox | A person |

```
orgtomo hosts conformance                 # every host with its level, and the checks each level needs
orgtomo hosts fixture codex               # what Codex is given, sample hook calls replayed offline, and the steps to try it
orgtomo human host-verified codex client-connected build="codex-cli 1.2.3" command="codex, then /mcp" checks=install,instructions,mcp-handshake
orgtomo human host-verified codex withdraw the client was updated
```

Rules:

- A level above `generated` is recorded only through the human action, in your own terminal or as `/orgtomo:do host-verified ...` in Claude Code. An agent, a tool call and the test suite cannot record one.
- It needs the exact client build, the command you ran, and every check of that level and of the levels below it. Name only what you saw. If one check is missing, record the level below.
- Generating files, running `npm test` and replaying a fixture never raise a level.
- A level holds for the integration it was seen with. When the files of the host are missing, or the fixture of the host changed (another hook wiring, other tools, another answer of the hook), the host is back at `generated` and says why.
- A level is a statement about your workspace. It does not change the "Tested" row in the table at the top, which says what this release itself was tried on.

**The fixture.** `orgtomo hosts fixture <host>` prints, for one host: the files it is given, the hook command and the exit code of a deny, the names of the twelve MCP tools, four sample hook calls in the payload shape of that host with the answer the engine gives, who enforces each rule there, and the steps to verify the host. The samples are replayed through the engine's own hook code. That checks our side. It starts no client and proves nothing about the real host. The fixture has a version and a short digest; a recorded level is tied to that digest.

**Who enforces what.** Where a host's own hook cannot be relied on, the rule is either enforced in the engine's org layer (the broker), or it is not enforced on that host and a person supervises. `orgtomo hosts fixture <host>` says which, rule by rule. In short, for the four hosts other than Claude Code:

| Rule | Enforced by |
|---|---|
| Org rules: production, the sandbox check, masking, deploys | The broker, on every host |
| Who is calling | The broker in strict mode. In compatible mode the caller's word |
| A stage is submitted only by its owner, and in turn | The broker |
| Human actions | The broker: refused with a role, through the MCP server, without a terminal, and under a host's own command line |
| A raw `sf` call, a write to a protected file | The host's before-tool hook, which nobody has seen working there. Until someone has, use the host read-only under supervision (strict mode does this for the MCP server) |
| No agent stops without submitting; plugin skills by role | Not enforced there. A person supervises |

## The Salesforce plugins

Orgtomo builds on two plugins of `forcedotcom/sf-skills` and pins them to one commit (`sf-skills.lock`, `.claude-plugin/marketplace.json`): `salesforce-development` 2.8.0 and `salesforce-code-quality` 0.2.0. Version 0.4 does not move the pin.

```
orgtomo skills inventory      # what is really installed: installed, absent or incompatible, and why
orgtomo skills owners         # which plugin and skill owns what, for which role
orgtomo skills settings       # telemetry, Headless 360, skills-first and tool scope, as in force
orgtomo skills controls       # the control of each of the 23 mapped skills, run against the guards
orgtomo skills candidate      # the report on the newer pair that was reviewed and not qualified
```

- **The inventory reads.** It reads Claude Code's install record, each plugin's manifest and every skill file, and compares them with the reviewed facts in `spec/sf-skills/reviewed.json` (names, versions, paths, the licence and the git identity of each file; no upstream text). A plugin from another marketplace, another version or commit, a skill file that was changed, a skill nobody reviewed, a declared dependency and a second install are each reported as `incompatible`, with the reason. It installs nothing. A missing plugin is installed by you: `claude plugin install salesforce-development@orgtomo --scope project`.
- **Other hosts keep no install record Orgtomo knows.** There the plugins count as absent unless you name a folder (`--plugin-dir`). A bare folder of skills has no manifest, so its version cannot be checked, and hooks, commands and language servers do not come with it.
- **Your own choices are kept.** The role mapping in your `capabilities.yaml` decides who owns a skill. A skill of your own with the name of a plugin skill is reported and never replaced.
- **A plugin that is not the pinned pair keeps its tools closed.** When the installed pair is incompatible, or is the candidate pair, the MCP guard denies every tool of the two plugins and says why.
- **Routing.** Work that a plugin skill leads to goes through the engine: a query through `orgtomo org query`, test data and anonymous Apex through `orgtomo org apex-run`, a retrieve through `orgtomo org retrieve`. A read is open to every role. Work that writes to an org or runs code there needs the role that holds the owning skill. `orgtomo skills route <operation> <org> --role <role>` shows the answer for one request. A refusal is final: nothing is run another way, no other org is used, and no setting is changed to get through.
- **Host hooks do not see inside an engine command.** When an agent runs `orgtomo org query`, the host sees that one command, not the `sf` call under it. So the plugin's own skills-first hook never judges an engine call, and the engine checks ownership itself.
- **Headless 360 is not supported.** The plugin has an optional server that works on an org through a remote service. Orgtomo 0.4 grants none of its tools to any role, and the route `flow.remote` answers "unavailable" with the reasons. For a Flow, use the hosted generator on the build org (the Builder, and only when the project default org is the build org) or edit the Flow in source. `orgtomo skills settings` shows what the plugin itself would do with the stored opt-in; a value left over from an older plugin version is not consent.
- **Telemetry** of the plugin is off inside a workspace unless you switch the feature on. `orgtomo skills settings` reads what is in force and reports a difference. It repairs nothing; `orgtomo sync` writes the switches.
- **The candidate.** A newer pair (2.11.0 and 0.3.0) was read at one upstream commit and compared with the pin. It is **not qualified**: the rule for moving the pin needs one ticket run in a real sandbox with the new pair, and that was not available. `orgtomo skills candidate` lists each upstream change, what Orgtomo does about it, and what is still open.

## The hook adapter

Every non-Claude host calls one command before a tool runs: `orgtomo hook --host <id>`.

It reads the host's own JSON, turns it into the shape the engine's guards know, asks the same guards Claude Code uses, and answers in the host's own format.

| The host says | The guards see |
|---|---|
| a shell command | `Bash` with `command` |
| a file write, edit or delete | `Write` or `Edit` with `file_path` |
| an MCP tool call | `mcp__<server>__<tool>` |

| Host | Deny answer on stdout | Exit code for deny | Allow |
|---|---|---|---|
| Codex | `hookSpecificOutput.permissionDecision: "deny"` | 2 | no output, exit 0 |
| Cursor | `permission: "deny"` with a message | 2 | `permission: "allow"`, exit 0 |
| Copilot | `permissionDecision: "deny"` with a reason | 2 | no output, exit 0 |
| Antigravity | `decision: "deny"` with a reason | 0 | `decision: "allow"`, exit 0 |

For a deny, the reason is also written to stderr.

Antigravity is the exception on the exit code. Its documentation defines the answer as JSON on stdout and says nothing about exit codes. Its changelog suggests that a hook which exits with an error is treated as failed, and that a failed hook does not block. So the deny goes out as JSON with exit code 0. This needs a test on a real Antigravity.

Rules of the adapter:

- It never rewrites tool input. (In Claude Code the hook adds the caller's identity to engine commands. No other host gets that.)
- A guarded kind of call it cannot read is **allowed**, and one line goes to `.orgtomo/state/host-hook.log`. A parsing bug of ours must not stop your tool. The log holds field names only, never values.
- A tool whose name it does not know is judged by what it carries: a command line is treated as a shell call, a file path with new text as an edit. A tool that carries neither passes, without a log line. So a host that sends shell commands in a field the adapter has never seen gets no check from the hook.
- Outside an Orgtomo workspace it allows everything and says nothing.
- Calls to the `orgtomo` MCP server pass. The command behind it does its own checks.
- A relative file path is read from the folder the tool runs in, as the host reports it.
- A patch is read file by file, also when it is sent through the shell.
- If the guards themselves fail (for example the configuration cannot be read), a guarded call is denied. Reads still pass.
- Reads are not judged, with one exception since 0.4: a shell command that reaches for the Salesforce CLI login folders (`~/.sf`, `~/.sfdx`) is denied. A host's own file-reading tool does not pass the hook, so it is not covered. In Claude Code, `orgtomo sync` writes deny rules for those folders into `.claude/settings.json`.

## What is weaker outside Claude Code, and why

| What | Claude Code | Other hosts | Why |
|---|---|---|---|
| Who is calling | The hook stamps the agent's name on every engine command | In strict mode the engine decides the role from whose turn it is. In compatible mode the caller states it (`actor`) | No other host lets a hook change tool input in a way we can rely on, and most do not tell a hook which agent is working |
| Role separation in the hook | By agent: the Lead cannot write, only the Builder edits source | A call passes when any role of the team may do it | Same reason. The rules that hold for everyone still apply: production, protected files, test data, human-only commands |
| Turn order | A hook checks that the engine named this agent before it starts | Not checked by a hook | The engine still refuses a stage submitted by the wrong role |
| "No agent finishes without submitting" | Sub-agent and stop hooks | Not available | Only the before-tool hook is wired on other hosts |
| Human actions | Slash commands, recorded by a prompt hook | `orgtomo human <verb> <KEY>` in your own terminal, or `orgtomo ui` | No prompt hook is wired on other hosts |
| Browser sign-in by one-time link | Works | Does not work | It needs the hook to swap the address the agent asked for |
| Model per role | From `agents.yaml` | The model you chose in the host | Model names differ per vendor. The "Reviewer on a different model" rule is not applied there |
| Session banner | Open tickets and rules at start | `AGENTS.md` only | No session hook is wired |

One more thing about human actions. Some hosts give the agent a real terminal. The engine refuses a human-only command when it is called with an actor, through the MCP server, without a terminal, or (macOS and Linux) from a shell that one of the known host CLIs started. A desktop editor is not covered by that last check: its built-in terminal looks the same for you and for the agent. There the hook is what stops an agent from typing `orgtomo human approve`. If you run an editor host with the hook off, check the approvals in the ticket log yourself.

## Setup per host

Do these two steps first, for every host other than Claude Code:

1. Put `orgtomo` on your `PATH` (for example `npm link` in the Orgtomo folder). The hooks call it by name. `orgtomo doctor` warns when it is missing.
2. Run `orgtomo hosts add <id>` in your own terminal. It prints the next steps and the known limits of that host.

### Claude Code

See [SETUP.md](SETUP.md). Nothing changes: the plugin brings the hooks and slash commands, `orgtomo sync` writes `.claude/`.

`CLAUDE.md` is now a few lines that import `AGENTS.md`.

### OpenAI Codex

1. Trust the project in Codex. Project configuration, MCP servers and hooks load only in a trusted project.
2. Open `/hooks` and trust the Orgtomo hook. Codex skips a new or changed hook until you do. Do it again after `orgtomo sync` changed `.codex/hooks.json`.
3. Work through the `orgtomo` MCP tools.

**The sandbox.** Codex runs shell commands in a sandbox by default: no network, and writes only inside the workspace. The Salesforce CLI needs both the network and its own folder in your home directory (`~/.sf`), so `sf` fails in the Codex shell. The README of Salesforce's own skills repository (`forcedotcom/sf-skills`) describes exactly this failure. Do org work through the `orgtomo` MCP server instead. Codex starts MCP servers outside the sandbox; its documentation on non-interactive mode says: "Project-defined MCP servers can run commands outside the sandbox". This is also the reason the server exists.

Do not open the sandbox for the Salesforce CLI just to make the shell work. The MCP path keeps the engine between the agent and the org.

`.codex/config.toml` is your file. Orgtomo writes only between its two marker lines and leaves everything else as it is. If you already defined an MCP server with one of our names, yours is kept and a note tells you.

### Cursor (Grok Build)

1. Open the folder as a trusted workspace. Project hooks run only there.
2. Approve the `orgtomo` MCP server when the editor asks.

The files are written for the Agents Window (the editor) and the legacy `cursor-agent` CLI. The `grok` terminal is a second surface: it reads `.grok/` folders and has its own hook format. It reads `AGENTS.md` and the MCP file. The role files do not load there, and the vendor says a hook written for one surface does not run on the other as it is.

The hook has no tool filter, so it runs before every tool call. That costs about a tenth of a second per call. It is done so that a write tool with a name we do not know cannot slip past.

A hook that crashes or times out lets the call through in Cursor.

### GitHub Copilot

1. Trust the folder in Copilot CLI. Project MCP servers load only after that.
2. Keep `orgtomo` on your `PATH`. Copilot **denies every tool call** when a before-tool hook cannot start. A hook that times out lets the call through.
3. If you turn the local sandbox on, MCP servers run inside it. Give it the network and the Salesforce CLI folders, or org work through the MCP server fails.

Copilot shares `.mcp.json` with Claude Code. When Copilot is enabled, the `orgtomo` server is added to that file and local servers get `"type": "stdio"`.

Hooks work in Copilot CLI and the cloud agent. In VS Code they are a public preview.

### Google Antigravity

1. Trust the folder when Antigravity asks. Workspace skills and hooks load only after that.
2. Work through the `orgtomo` MCP tools. The terminal sandbox has no network by default and hides user configuration folders, so `sf` can fail in the shell.

Everything is in `.agents/`: skills, role files, `hooks.json`, `mcp_config.json`. If the Antigravity App does not show the `orgtomo` server, add it in Customizations with the values from `.agents/mcp_config.json`.

Role files carry no tool list on purpose. The vendor's page says a wrong tool name in that list can make a sub-agent hang.

## Generated files

- Every text file Orgtomo writes carries the line `Generated by "orgtomo sync"`. A file with that line is replaced on the next sync. **A file without it is yours and is never overwritten**; sync tells you in its notes.
- If you have your own `AGENTS.md`, it is left alone. The Orgtomo rules then go to `.orgtomo/hosts/AGENTS.orgtomo.md`. Add one line to your file that tells agents to read it.
- JSON files (`hooks.json`, `mcp.json`, `mcp_config.json`) cannot hold a comment. They are shared: your hooks and servers stay, and only Orgtomo's own entries are replaced. Ours are the hook entries whose command starts with `orgtomo hook --host`, the `orgtomo` MCP server, and the MCP servers from `capabilities.yaml` as Orgtomo wrote them. If you have your own server under one of those names, yours is kept and sync tells you.
- A file of a host that was never switched on is not touched at all.
- In `.codex/config.toml` Orgtomo owns the lines between its two marker lines. If one marker line is lost, sync leaves the file alone and tells you.
- `orgtomo hosts remove <id>` takes back what was generated for that host and leaves what is yours.
- Agents cannot write these files. The write guard protects hook, MCP, role and skill files of every host the same way it protects `.claude/`. A folder that holds one of them cannot be moved or deleted in one piece either.
- A plain copy of every role is in `.orgtomo/hosts/roles/<role>.md`, for a tool that has no role file format.

Cursor and Copilot also read `.claude/skills/`. A skill can show up twice there. The two copies have the same text.

## Where a vendor format was guessed

These points are not written down by the vendor. They are marked in `engine/lib/hosts/hook-adapter.js`.

- **Cursor:** the field names of the write and delete tools in the hook payload (`file_path`, `path`, `content` are tried).
- **Copilot:** the field names of the `create` and `edit` tools (`path`, `file_text`, `new_str` are tried), the `url` field of `web_fetch`, and how an MCP tool is named in the hook payload.
- **Antigravity:** that a deny with exit code 0 blocks the tool, and what any other exit code does.
- **Codex:** that a shell command can arrive as a list of words instead of one line. Both forms are read.
- **All four:** how a hook timeout, a crash or an untrusted hook behaves in practice. The table above says what the documentation says.
- **All five:** the process names the "is this shell started by a host" check looks for. They are the CLI names from the table at the top.

A wrong guess fails open: the call is allowed and, where the adapter notices, one line is written to `.orgtomo/state/host-hook.log`.

## Sources

Read in December 2026. Vendor pages carry no date.

- Claude Code: `code.claude.com/docs/en/` (hooks, skills, memory, mcp, sub-agents, headless)
- Codex: `learn.chatgpt.com/docs/` (hooks, extend/mcp, agent-configuration/subagents, non-interactive-mode, sandboxing)
- Cursor: `docs.grok.com/build/` (agents-window/hooks, agents-window/mcp, agents-window/subagents, cli/headless-scripting)
- Copilot: `docs.github.com/en/copilot/` (reference/hooks-reference, reference/custom-agents-configuration, how-tos/copilot-cli/customize-copilot/add-mcp-servers)
- Antigravity: `antigravity.google/docs/` (rules, skills, customization-discovery, subagents, mcp, hooks, sandbox, permissions, cli/headless)
- Agent Skills format: `agentskills.io/specification`
- MCP: `modelcontextprotocol.io/specification/` (the handshake revisions, and 2026-07-28 for `server/discover`)
