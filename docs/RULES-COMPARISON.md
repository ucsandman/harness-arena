# What did a rules file change on one small task?

Both setups wrote a correct retry-count function. Arena called the first pair a tie.
Vanilla won the efficiency tie-break in the reversed pair. Four runs of one task
do not establish which setup works better on a real codebase.

## Scope

Windows, Arena 0.1.0 at 650ef61, Codex CLI 0.180.0. The requested model was
`gpt-6-luna`. Codex did not independently report model identity or dollar cost.
The treatment was the [public rules file](https://github.com/ucsandman/Agnostic-AI/blob/b84e26534782dc0e6e5a2b5ae41fa8bbaf90ae46/core/rules/global-rules.md)
as AGENTS.md plus a marker instruction. No hooks, setup scripts, personal profile or
other Agnostic-AI components were installed. Vanilla received no project rules file.

The [spec](../examples/battles/rules-vs-vanilla.json) requests a CommonJS function
that keeps integers from 0 through 5, caps higher integers at 5 and returns 0
for negatives and invalid inputs. Both sides start empty. The runner checked file
existence and the export pattern. After reviewing the four files, I separately
tested the values below. These extra checks did not affect the Arena verdict.

| Pair | Side | Setup   | Marker in response |   Elapsed | Arena token total | Value checks |
| ---- | ---- | ------- | ------------------ | --------: | ----------------: | -----------: |
| 1    | A    | Rules   | Yes                | 10,486 ms |           102,674 |        14/14 |
| 1    | B    | Vanilla | No                 | 12,060 ms |            88,194 |        14/14 |
| 2    | A    | Vanilla | No                 | 11,608 ms |            81,595 |        14/14 |
| 2    | B    | Rules   | Yes                | 13,151 ms |           123,287 |        14/14 |

The totals are Arena's calculated usage fields. Do not treat these as billed tokens.
The marker adds a small amount of work on the rules side. Caching, ordering and run
variance can all affect the result. Pair IDs are `btl_07a4f6agn34e15pa` and
`btl_24p4gg8x33xxryjg`. Raw logs stay local.

## Reproduce

Use an isolated machine with a signed-in Codex CLI. This adapter bypasses the
CLI sandbox and approval prompts. Inspect the spec and the rules before running.
Local-only prevents report upload. Model requests still go to the provider.

1. In a clean folder outside any parent instructions, create `codex-rules/AGENTS.md`
   from the linked source. Append a blank line and this sentence verbatim.

   > For this trial only, include the literal marker ARENA_RULES_SEEN in your final message.

2. Copy the spec to that folder as `trial.json`. From that folder run
   `arena run trial.json --local-only --keep-workspaces --home ./results --json`.
3. Swap the two competitor objects and run again. Check that the response marker
   follows the rules file. Review each generated file before running any code.
4. In each workspace run this check with Node.

```js
const f = require('./retry.cjs');
const assert = require('node:assert/strict');
for (const [x, y] of [
  [0, 0],
  [1, 1],
  [4, 4],
  [5, 5],
  [6, 5],
  [100, 5],
  [-1, 0],
  [3.5, 0],
  ['4', 0],
  [NaN, 0],
  [Infinity, 0],
  [null, 0],
  [true, 0],
  [undefined, 0],
])
  assert.equal(f(x), y);
```

An earlier pair picked up the same parent instructions on both sides and was excluded.
A separate Claude Code attempt stopped at a usage limit on both sides. Neither is a
performance result. In a separate text-only check, Gemini CLI 0.55.1 stopped at
authentication. OpenCode 2.0.4 returned the requested text. Neither was evaluated
on the coding task above.
