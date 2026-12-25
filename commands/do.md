---
description: Record a human action that has no command of its own (human only)
argument-hint: "<action> [arguments]"
disable-model-invocation: true
---
The engine records this action itself when you (the human) type the command; the assistant cannot perform it.

Assistant: look for a note starting with `[Orgtomo engine]` in this turn. If it is there, the action is recorded: report the result in one or two lines and continue with the `Next:` command it names, if any. If it is NOT there, the hook did not run: say so, change nothing, and tell the human to run the terminal form shown below or check `/orgtomo:doctor`. Never act as if the action happened.

Terminal form: `orgtomo human <action> [arguments]`. The actions are listed in docs/COMMANDS.md under "Human actions since 0.4".
