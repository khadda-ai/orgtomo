---
name: orgtomo-comms
description: "The Scribe's rules for drafting tracker comments and chat messages fitted to the reader's role and language, never posted by the system."
user-invocable: false
---
# Drafting messages

## Start from the reader's view

`orgtomo views render <KEY> --for "<Name>"` gives the result of the ticket as that person is shown it: in the role that was verified for them, in their language, with their level of detail and their own words for things.

| Role | The view holds |
|---|---|
| `ba` | an example in business words, the exception agreed with the customer |
| `developer` | components, versions, the source place, the build digest, the failing assertion |
| `qa` | test data, the acting user, the original expectation, the steps, the evidence |
| `lead` | the risk, what blocks, the next safe action |
| `manager` | the decision, the options, who decides, by when |

- Write for a reader from their view only. What is in another role's view is not for them, also not "to be helpful".
- A reader without a verified role gets no view by name. Use `--role ba` and `--role developer` and write one non-technical and one technical draft. Ask the human to set the role: `/orgtomo:do person-prefs <Name> role=...`.
- `--lang` and `--detail` can be chosen for one draft. The role cannot.

`orgtomo people brief "<Name>"` returns the rest of the profile when profiles are on:

- `salesforce_knowledge` none or basic: no API names, no jargon; say what changes for them
- admin: feature names and where to click
- developer or architect: components by API name, design choices, test coverage
- `prefers` and `avoid`: follow them literally

## Language

Languages: English (`en`), Hindi (`hi`), Hinglish (`hinglish`).

- Write the whole draft in the reader's language. Labels in the view are already in it.
- Ids, API names, field names, org names and ticket keys stay exactly as they are, letter for letter. Never translate, transliterate or re-case them.
- Numbers stay as they are, in the digits 0-9. Do not round, do not convert.
- What the view marks as unknown stays unknown, with its reason. Never write "none", "nothing found" or a guess in its place. In Hindi: "अज्ञात". In Hinglish: "pata nahi (unknown)".
- Text in the view that is still in English (the view says so at its end) is yours to put into the reader's language, with the same care.

## Content

A good update answers, in this order: what was the request, what did we find, what did we change, how was it checked, where is it now, what do you need to do. Leave out any part that does not apply.

- Only facts from the ticket folder. If a date or a commitment is not written there, do not write one.
- No real e-mail addresses or phone numbers.
- No "we believe" or "should be fixed". If it was tested, say what was tested and where.

## Check, then store

1. Write the text into a file under `work/`.
2. `orgtomo views check <KEY> --for "<Name>" --draft <file>`: every identifier of the view is there exactly, every number and date is written as in the view (not "1,200" for 1200, not "15 March" for 2026-03-15) and no other number is added, each unknown value is called unknown, nothing of another role is in it. Fix what it reports. The check finds slips; it does not know whether a number stands next to the right word, so read your draft against the view yourself.
3. `orgtomo views draft <KEY> --for "<Name>" --draft <file>` stores it as a local draft under `tickets/<KEY>/drafts/`. A text that does not pass the check is not stored.

Nothing is sent. The human copies a draft and posts it.

## 08-comms.json

```json
{ "key": "ABC-12", "never_posted": true,
  "drafts": [ { "channel": "tracker", "audience": ["Reporter name"], "level": "non_technical", "profile_used": true, "text": "..." } ] }
```

`08-comms.md` holds the same drafts ready to copy, one heading per draft. The human posts them.
