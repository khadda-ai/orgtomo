# Hosts

A host is the coding tool the agents run in. Orgtomo knows five: Claude Code, OpenAI Codex, Cursor (its docs now say "Grok Build"), GitHub Copilot and Google Antigravity.

## Read this first: what has been tested

**Only Claude Code has been run on the real host.**

Everything for the other four hosts is built from the vendor's documentation and checked by fixture tests. It has not yet been run on the real host. A fixture test proves that Orgtomo writes the files and answers a hook the way the vendor's page describes. It does not prove that the host behaves the way its page says.

`orgtomo hosts` and `orgtomo doctor` print the same sentence for each of the four hosts. Treat every one of them as a preview until you have tried it yourself.

Safety does not depend on any of this working. See [The three walls](#the-three-walls).

## What each host gets

| | Claude Code | Codex | Cursor | Copilot | Antigravity |
|---|---|---|---|---|---|
| Host id | `claude-code` | `codex` | `cursor` | `copilot` | `antigravity` |
| Tier | full | full | partial | partial | full |
| Tested | on the real host | docs only | docs only | docs only | docs only |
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
- **Org rules.** Production is read-only and masked. Agents deploy only to the build org. The human deploys everywhere else.
- **The instructions.** One short `AGENTS.md`, the same roles, the same skills.

## The three walls

Think of three walls between an agent and your production org. Each one is independent of the next.

1. **A production login that cannot write.** Log the Salesforce CLI in to production with a user who has no permission to change anything. This wall is Salesforce's own. It holds when everything else fails. It is the first recommendation in [SAFETY.md](SAFETY.md) for this reason.
2. **The engine's own checks.** Every org action that goes through `orgtomo` is checked in the engine's code (`engine/lib/org.js`, `engine/lib/guards/`): production is refused for every write, an org is written to only when the org itself says it is a sandbox, data is masked, human-only commands are refused. This wall is the same on every host, because it is inside the command, not around it.
3. **The host's sandbox and hooks.** A seat belt. The hook stops a risky tool call before it starts, and the sandbox limits what a shell command can reach. This wall differs from host to host, and on four hosts it is untested.

**Safety must not depend on wall 3.** A hook can be untrusted, switched off, timed out or simply not called. Orgtomo is built so that walls 1 and 2 still hold then. What wall 3 adds is this: it also catches an agent that goes around the engine and types `sf` itself. Without a hook, only wall 1 stops that.

## The engine as an MCP server

`orgtomo mcp` starts a small MCP server on standard input and output. `orgtomo sync` registers it under the name `orgtomo` in each host's own MCP file. It has four tools:

| Tool | Arguments | Runs |
|---|---|---|
| `orgtomo_next` | `ticket` | `orgtomo next <ticket>` |
| `orgtomo_brain` | `args` (list of words) | `orgtomo brain <args...>` |
| `orgtomo_org_query` | `org`, `soql`, optional `tooling`, `ticket`, `actor` | `orgtomo org query ...` (read-only, masked) |
| `orgtomo_cli` | `args` (list of words), optional `actor` | any other `orgtomo` command |

Every tool starts the `orgtomo` command itself. There is one code path, so every refusal of the engine applies here too. `setup`, `ui`, `start`, `human` and `mcp` are refused before anything starts. Other human-only commands are refused by the command, because the call has an actor and no terminal.

`actor` is the role that is calling (`analyst`, `builder`, ...). Pass it. Evidence counts only for the role that produced it, and a stage can be submitted only by its owner. A call with no `actor` runs as `agent`, which owns no stage. `human` is never accepted.

An answer longer than about 60,000 characters is cut, with a note that says to ask a narrower question.

Tool calls run one after another, because two engine commands at once could write the same ticket. A call the host cancels is stopped, together with the Salesforce CLI under it, and gets no reply. A call that runs longer than 15 minutes is stopped the same way.

The registration uses the full path of Node and of the engine, and sets `ORGTOMO_WORKSPACE`. A host started from the desktop does not always have your shell's `PATH`. Run `orgtomo sync` again after you move the workspace or change your Node version.

In Claude Code the agents do not use this server. They call `orgtomo` through Bash, where the hook stamps who is calling. That is stronger than a role the caller states itself.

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

## What is weaker outside Claude Code, and why

| What | Claude Code | Other hosts | Why |
|---|---|---|---|
| Who is calling | The hook stamps the agent's name on every engine command | The caller states its role (`actor`) | No other host lets a hook change tool input in a way we can rely on, and most do not tell a hook which agent is working |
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
