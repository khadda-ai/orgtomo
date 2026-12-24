# Safety model

What Orgtomo protects, how, and where the protection ends.

## The rules

| Rule | Enforced by |
|---|---|
| Production is not connected | By default nothing contacts a production org: no login check, no query, no comparison. `safety.yaml` can open a read service on purpose (`production.access: read-parity` or `masked-read`); every contact through it is written to `.orgtomo/state/production-reads.jsonl`. No setting allows a write, a run, a test or a browser session there: the org layer refuses those before the org is contacted, the shell policy denies raw CLI calls, the browser fence refuses its hosts. Holds even with `ORGTOMO_GUARDS=off`. |
| An org is written to only if the org itself says so, now | Before every write, run or test the engine asks the org on the same connection: its id, `IsSandbox`, and the logged-in user. "Not a sandbox" with a non-production role stops everything. A stored answer may be used to show things for a limited time (`verify_org_max_age_minutes`); it never authorises a write. If an alias starts answering as another org or another user, the org is suspended, reads included, until a human runs `orgtomo human org-changed <org>`. Each check leaves a scope receipt (`orgtomo scope receipts`). |
| Projects never meet | A workspace has an opaque project id in its own store. Names, labels and aliases never give access: two projects with the same name, the same alias and the same ticket key have separate stores, graphs and histories. A request that names another project, or a path that leaves the workspace (also through a symbolic link), gets no data. A copied workspace is refused until `orgtomo project adopt`. |
| One writer per org | A write holds the writer lock of the physical org (by org id), kept in `~/.orgtomo/locks`, so two projects on this machine never write to one sandbox at once. A lock or lease has a number that only goes up; a process that lost it cannot commit. Without a usable lock folder nothing is written. An org marked `shared: true` in `orgs.yaml` (others write to it from elsewhere) takes one build at a time. |
| Logins do not travel | The Salesforce CLI child process gets a short, named environment: no API keys or tokens of other tools. With `credentials.isolation: per-org` each org of a project has its own login folder. The token in the CLI's own answers is dropped inside the engine and never stored. |
| Metadata reaches target orgs only through a human | Raw deploy commands are denied; the engine deploys only to the build org, only during the build stage; other orgs get a deploy pack. |
| Every metadata change has a backup first | `orgtomo org deploy` refuses components without a recorded backup; a gate checks that the backup predates the deploy. |
| No real person's e-mail or phone in test data | Data guard on shell commands that write, files they reference, Write/Edit content, browser typing, stage outputs and drafts. Broken addresses (a stray dot on either side of the @) are treated as addresses. Text that a component already contained before the ticket is the product's own text and is allowed; anything new is not. |
| No e-mail leaves a sandbox by accident | `blocked` mode: data writes need a fresh canary result saying the org cannot send mail. `allowlist_only`: data guard everywhere. |
| What agents read from orgs is masked | Query results pass the masker before they are shown or stored, Tooling API results included. Raw `sf data query` is closed while masking is on. A masked address keeps its shape (every dot and the @ stay in place) so that a ticket about a misplaced dot stays readable. |
| Agents cannot approve, reject, confirm deploys or change configuration | Human-only actions run in the prompt hook, the UI or a real terminal. The shell policy denies the engine's human verbs; the CLI refuses them without a TTY or when called from Claude Code. |
| Agents cannot write configuration, engine state, evidence, backups or their own definitions | Write guard and shell policy on protected paths. |
| Agents work only in their turn and only on their own files | Stage gate on spawns; write guard by file owner; Builder may edit source only while a ticket is in the build stage. The same ownership rules apply to shell commands that write a file (a redirect, `cp`, `mv`, `tee`, `rm`, `sed -i`). |
| A broken tool stops the work instead of being worked around | `orgtomo block` and the engine's own block after two failures put the ticket in `blocked` with the reason. Nothing pushes agents on while it is blocked. |
| Trackers and chat are read-only | MCP guard is deny-by-default; only read tools are listed. Messages are drafts. |
| Tokens are never shown | `sf org display`, `org open`, login and auth commands are denied to agents; `orgtomo org info` returns sanitised facts. |
| Agents never handle a password, a code or a passkey | The engine signs the agent browser in to a sandbox through a single-use link made by the Salesforce CLI. Only the engine asks for the link, only for a configured sandbox, and it is not stored or recorded as evidence. |
| The browser stays on your sandboxes | Navigation fence from the hosts in `orgs.yaml`, for both the Playwright browser and Claude in Chrome; the Playwright browser is started with the production origins blocked; a deny list for sensitive Setup pages; page scripting and uploads are never granted. |
| Documentation evidence comes from official hosts | `WebFetch` and `orgtomo evidence doc` accept only `official_doc_hosts`. |
| A journey browser is one org and one user, and it is checked | Each project, org and test user has its own browser profile folder with a marker inside; a folder made for another project, org or user is not opened, and a personal browser profile never is. The engine compares the host of the page and the logged-in user with what the org answered, after the login, after every step and before every step that changes the org. Another host, another user, a login of another org in the profile, or no "I am a sandbox" answer stops the work before anything is clicked. One session uses a profile at a time. See [BROWSER.md](BROWSER.md). |
| A UI save is never repeated blind | A step that changes the org is written down before the click and settled by a look at the server state, not by what the page shows. When the answer is lost, the look decides; only a step marked as safe to repeat is tried again; an end nobody can establish blocks further runs until it is reconciled. |
| Only a safe summary of a browser run is kept | Whatever a browser driver reports is filtered before the engine stores, prints or exports it. Cookies, login links and other session addresses, tokens, inbox content and pictures nobody approved are never stored or exported. Raw browser output (screenshots, traces, network recordings, video) is off by default and stays local when switched on. |

## How the shell policy reads a command

It splits a command line into simple commands (through `&&`, `;`, pipes, `bash -c`, `xargs`, wrappers such as `env` and `npx`), then judges each:

- Salesforce CLI calls must name a configured org literally with `--target-org`. Variables, substitutions, `eval`, legacy flags and default-org tricks are denied.
- A fixed list is always denied (login, tokens, raw deploys, raw API, mass export, destructive commands, CLI configuration).
- Reads and test runs on sandboxes are allowed; data writes pass the data guard and the e-mail gate; anything not recognised is denied.
- Scripts that are run are read first; a script that calls the Salesforce CLI or a Salesforce library is denied.
- Commands touching protected paths must be pure reads.
- A command name must be readable as written. A name the shell still has to put together (a variable, a substitution, `${V:+word}`, `{a,b}`) is denied, with `ORGTOMO_GUARDS=off` too, because it could be the Salesforce CLI on production. Text that the shell itself reads as commands (`source /dev/stdin` with a here-document, a here-string, a pipe) is judged command by command.
- A command line given as text to something that runs it is judged as commands: `trap '...' EXIT`, `tmux` and `screen`, `npm exec -c`, `sqlite3` `.shell`, and options whose value is a command (`tar --to-command=`, `rsync -e`, `ssh -o ProxyCommand=`, `git config alias.x`). A Salesforce CLI call written out inside any argument, or inside the text a program reads, is judged by the CLI rules in both modes. Commands that run something later or inside an editor (`crontab`, `at`, `batch`, `vim -c`, `emacs --eval`, `make --eval`) are denied: nobody can read what will run.
- A last net, in both modes: a command that names the Salesforce CLI and a production org together is denied unless it is a text tool (`echo`, `grep`, `git commit -m ...`) or an engine command. A first word that is no program the guard can find is denied when the command names an org. Whatever is denied with the guards off is also denied with them on; a test holds that.

The test suite (`tests/guards.test.mjs`) holds the cases this was built against. Add a case there when you find a gap.

## Recommended setup, in order of value

1. **Log in to production with a read-only user.** This is the one protection that does not depend on Orgtomo at all.
2. Use a dedicated folder as the workspace and run only Orgtomo's team in it.
3. Keep `email_mode: blocked` and set sandbox deliverability to *System email only* or *No access*.
4. Keep `mask_sandbox_reads: true` unless your sandbox data is synthetic.
5. Keep the Reviewer on a different model from the Builder.
6. Run `orgtomo doctor --orgs` after any change to orgs.

## Limits

- **Shared logins are shared.** With the default `credentials.isolation: shared`, the Salesforce logins of your own user profile are used. Any login in that profile, also one to production, can be reached by every process that runs as you. Orgtomo never uses one for a write to production, but it cannot wall off your own user account. For a hard separation between clients use per-org logins, or a separate operating-system user or machine per client.
- **The org lock is local.** It covers the Orgtomo projects on this machine. People and tools that write to the same sandbox from elsewhere are outside it; say so with `shared: true` on the org.

Read these before trusting the system with anything important.

- **Guards inspect requests; they are not a sandbox.** They run as Claude Code hooks under your own user account. A command that hides its intent well enough (for example a program that builds a path or a CLI call at run time) can get past string inspection. The guards are written to fail closed on what they cannot parse, and the test suite covers many evasions, but "many" is not "all". This is why the first recommendation above matters.
- **What the shell guard cannot read (0.4).** The guard reads the text of a command. It was attacked twice by a second agent that had not seen its code, and every way around that was found and fixed is now a test case. Three kinds of thing stay outside what reading text can do, and only a sandbox of the operating system could close them (none was run):
  - a path or an org name that an inline program puts together from pieces at run time;
  - a list of files that one command prints and another command uses (`find ... | xargs`, `while read f`);
  - a module or a program that is not a text file;
  - a launcher the guard has no rule for, when the command line it is given names neither the Salesforce CLI, nor the engine, nor a coding tool as a command. The guard knows the common ones (`trap`, `tmux`, `screen`, `npm exec`, `sqlite3`, `ssh`, `tar`, `rsync`, `git config`, editors, schedulers); it cannot know every program that runs its arguments.
  With `ORGTOMO_GUARDS=off`, a program that is not a shell command is refused only when its text starts the Salesforce CLI and names the production org, or names engine state.
- **The guard also refuses some harmless commands, on purpose.** A command with `$(...)` or backticks that also calls `sf` or `orgtomo`; `node -e` with the word "salesforce" in its text; a write to a file named by a variable the guard cannot resolve (`> "$OUT"`); `git stash`, `git reset --hard` and `git clean` on the whole workspace; any `ORGTOMO_*` variable set in front of a command; a command name written with `${...}` or braces; a note or an argument that names the Salesforce CLI and the production org, given to a program that is not a text tool. Write the command plainly, or do the step yourself.
- **A role is stamped by the hook.** Engine commands check who is acting from the stamp the hook adds. A call that reaches the engine without a stamp is treated as a person at a terminal by some checks. The guard closes the known ways to drop the stamp; the engine itself does not yet refuse an unstamped call from an agent.
- **Hooks must be active.** If the plugin is not enabled in the folder, nothing is guarded. `/orgtomo:ping` and `orgtomo doctor` tell you. The session banner appears only when hooks run.
- **`ORGTOMO_GUARDS=off`** (set by you before starting Claude Code) switches off everything except the production rules, the browser fence and protected state. It exists for maintenance. The banner says when it is on.
- **Approvals are protected by process separation, not cryptography.** An agent cannot run the human verbs or write the state files through any guarded path. Someone with shell access as your user can; so can you.
- **A human action is typed by a person, and the engine can check that only in part.** The host hands each prompt to the engine as an event. Two things keep an agent from making such an event itself. The shell guard treats the engine's own program files as the engine: an agent's shell may read them, and may not run, load, source, copy or change them, also after a `cd` into the plugin folder and also through a link (with `ORGTOMO_GUARDS=off` too). And the hook entry refuses a prompt event in a process that carries an agent's stamp (`ORGTOMO_ACTOR`, `ORGTOMO_SESSION`, `ORGTOMO_VIA`). What is not known: how the hook process of a real host differs from that host's shell tool (which variables each gets, how each is started). That was not observed on a real host. Until it is, the prompt door rests on the shell guard: a command that got past the guard and ran the hook entry without a stamp would be taken for a person. An agent that rebuilds the engine's code from what it read is also outside what the guard can see.
- **The e-mail canary is a probe, not a guarantee.** It asks the org whether single e-mail could be sent. If the answer is unclear it reports `unknown`, which blocks writes. Automation that sends through other channels (for example an external service called by a flow) is outside what it sees.
- **Masking is pattern-based.** Fields are masked by name pattern and by recognising addresses and numbers in values. Free text can carry personal data in forms no pattern catches. Do not paste production exports into the workspace.
- **The browser fence controls navigation requests,** not redirects that happen inside a page. The blocked production origins add a second line, and Playwright itself states that origin lists are not a security boundary and do not affect redirects.
- **Journeys were not run against a real browser or a real org.** The journey engine is tested with a stand-in browser. The Playwright driver is tested against a stand-in of the Playwright API only, and the way it reads the logged-in user from a Lightning page is not confirmed. Where the page gives no clear answer the journey holds. See [BROWSER.md](BROWSER.md#what-was-not-run-for-real).
- **The agent browser (MCP) still uses one profile per workspace.** The per-org, per-user profiles described above belong to journeys run by the engine. The browser that agents drive through MCP tools keeps one profile folder for all sandboxes of a workspace, as before.
- **The one-time sign-in link passes through the browser tool.** The agent asks for a normal sandbox URL and the engine swaps in the link, but the tool's own output can show the address it opened. The link works once and for about a minute, and by then it has been used. Treat tool output as you treat any log.
- **The data guard reads text.** An address that a script assembles at run time is invisible to it. The protection that does not depend on reading text is a sandbox that cannot send e-mail (`email_mode: blocked`).
- **Static analysis in the Org Brain can miss dynamic references** (dynamic SOQL, names built at run time). "Used by: nothing found" means nothing was found, not that nothing exists.
- **Parity compares the components of the ticket** in source form. It does not prove that nothing else changed in the target org.
- **Model judgement is not removed.** Gates check form, proof and consistency. Whether a design is wise is still judged by models and by you.

## Reporting a problem

Security issues: see [SECURITY.md](../SECURITY.md). A guard that let something through is a security issue.
