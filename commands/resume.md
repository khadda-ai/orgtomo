---
description: Resume a parked ticket, or give a direction after the team stopped (human only)
argument-hint: "[TICKET-KEY] [direction]"
disable-model-invocation: true
---
The engine records this action itself when you (the human) type the command; the assistant cannot perform it.

Assistant: look for a note starting with `[Orgtomo engine]` in this turn. If it is there, the action is recorded: report the result in one or two lines and continue with the `Next:` command it names. If it is NOT there, the hook did not run: say so, change nothing, and tell the human to run the terminal form shown below or check `/orgtomo:doctor`. Never act as if the action happened.

After a stop a direction is required: what should the team do differently. Terminal form: `orgtomo human resume <KEY> <direction>`

One case is refused on purpose: a ticket that has used both of its repairs is not built again by the team, whatever the direction says. Take that ticket over yourself. Only if the requirement itself changed, open a new line of work: `/orgtomo:do new-line <KEY> <what changed>` (terminal: `orgtomo human new-line <KEY> <what changed>`).
