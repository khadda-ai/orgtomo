# Answers without a ticket

Sometimes you do not want a change. You want to know something: who writes this field, who can see it, what runs when a case is saved. `orgtomo ask` answers such a question from what Orgtomo already holds about the org. It opens no ticket and changes nothing.

```
orgtomo ask "Who can change Case.Escalation_Reason__c?" --org uat
```

The same service answers on every surface: the command line, the MCP tool `orgtomo_ask`, the panel, and a page in the vault (`--save`). They all give the same facts and the same status.

## What an answer holds

| Part | Meaning |
|---|---|
| `status` | One of the six words below |
| `subject` | The component the question is about, and how it was picked |
| `scope` | The project, the org, the snapshot of the org and when and by whom it was read (the user name is masked) |
| `facts` | Each with a kind, a state and its sources: the file and line, or the read of the org |
| `candidates` | When the question fits more than one component: the list, best match first |
| `gaps` | What the answer cannot show |
| `coverage`, `next` | How many facts there are, how many are here, and a cursor for the rest |
| `cost` | The measured size of the answer, and whether it came from the store |

### Status

| Status | Meaning |
|---|---|
| `ANSWERED` | Every fact has a source, the org view is current, nothing was cut |
| `PARTIAL` | Facts with sources, and something limits them: the answer was cut, the org view is out of date, or the org was never read (local files only) |
| `UNKNOWN` | The map cannot show it. "Nothing found" is never reported as "none" |
| `CONFLICT` | Your local files and the org, as it was read, say different things. Both statements are given |
| `NEEDS_SCOPE` | The question does not say which org or which component. Candidates are listed |
| `REFUSED` | The question asks for a change. This service only reads |

### Kinds of fact

| Kind | Meaning |
|---|---|
| `configuration` | What the metadata says: a writer, a reader, a grant, a flow in its place in the save order |
| `observed-run` | What the engine saw happen |
| `suggestion` | A place to look: a name that stands in a text, a link nobody saw in a file |
| `platform-rule` | A rule of Salesforce. Only from the list of references that were verified, and only for the API version of your project |

A fact also has a state: `verified` (the local files and the org agree), `local-only`, `org-only`, `not-running` (a draft or a version that is not active), `stale` (something was reported changed after the org was read).

## What it will not do

- **Change anything.** "Update ...", "delete ...", "deploy ..." are refused. Changes go through a ticket.
- **Say that work is ready.** Whether something may be deployed is decided by the gates of its ticket.
- **Answer for several projects.** An answer is about one project and one org.
- **Say "nothing uses this".** It lists the uses it found and the places the map cannot see: text built at run time, integrations, reports outside the read folders, record sharing.
- **State a platform rule from memory.** A rule that is not in the verified list is answered with `UNKNOWN`. The list is in `engine/lib/answers.js` and its sources are in [VERIFICATION.md](VERIFICATION.md).
- **Give you someone else's page.** A cursor works for the user it was given to, in the project it came from, for 15 minutes, and only while the map and the snapshot it rested on are unchanged.

## Local files and the org

When the org was read (`orgtomo snapshot refresh <org>`), every fact says where it holds: in your local files, in the org as it was read at a named time, or in both. A flow that is only a draft in your files is a local statement and is never said of the org. Without a snapshot, the answer is about your local files, says so, and is at most `PARTIAL`.

## Cost

The size of every answer is measured in characters. The token figure next to it is an estimate from that size (about four characters a token). It is not a number from a model provider. `orgtomo ask stats` shows the size per accepted answer.

Work that only makes an answer nicer (the source line of each fact) is left out when a budget says so, and the answer names what was left out. The checks of the facts are never left out.

## Limits

- The answer is as good as the map. Read [ORG-MAP.md](ORG-MAP.md) for what the map reads and what it cannot.
- Questions are read with simple rules in English. A question it cannot place is answered with what the component is and who uses it.
- No org was read by this service in the test suite of 0.4 other than the stand-in. See [VERIFICATION.md](VERIFICATION.md).
