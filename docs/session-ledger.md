# Session ledger

While an agent works, other processes change code under it: another agent, a teammate, a
background job. And an agent on a long task can loop, changing a function and changing it back.
The session ledger tells the agent both facts, in plain words, without blocking anything.

| Fact | Where it shows | Example |
|------|----------------|---------|
| A symbol the agent read changed under it | a note on the next tool response; `openlore status` | `Served earlier: parseConfig (src/config.ts) — its body changed since you read it at 14:02.` |
| A symbol returned to an earlier version for the second time | the same note; `openlore status`; the panic layer (`edit_oscillation`) | `parseConfig (src/config.ts) returned to an earlier version twice this session.` |

Serving costs a file read, not a parse: the text the agent was shown is kept in memory (up to
16 MB, never written to disk) and hashed only when the file changes. Each fact is stated once. At most three changed symbols are named, the rest counted. A reformat or
comment edit is not a change: versions are normalized content hashes (whitespace and comments do
not change them). The ledger stores addresses and hashes only, never file contents.

## What is recorded

- **Served:** the symbols `orient`, `get_function_skeleton` (the whole file), `get_subgraph`, and the
  top five `search_code` hits return, and the spec files `orient` names, each with its version when
  served.
- **Edited:** each version a symbol takes. When the MCP server runs the file watcher, every
  re-index batch is recorded. When a shared `openlore serve` daemon runs it instead, versions are
  sampled at each tool call (`editSource: "sampled"`).

### Declarations, not only code

A **declared OpenAPI operation** and an **infrastructure resource** are tracked alongside code
symbols, with the same ids (`openapi.yaml::POST /v1/checkout`, `main.tf::aws_s3_bucket.logs`), so a
teammate's change is named by the element rather than by the file it lives in.

An element model is always narrower than its file, so a declaration file is hashed **both ways**:
one entry per element, and one whole-file entry beside them. The element names the change when it
can; the whole-file entry is the backstop, and it means the worst case is a change named by its
file — never silence.

| Entry | Hash covers | Sees | Does not see |
|---|---|---|---|
| An OpenAPI/Swagger operation | its parsed model: method, path, `operationId`, deprecation, parameters, request body and success response, each with the reader's Merkle hash of the schema it references (even through a local `$ref`) | a changed parameter, required property, schema type, or success-response shape | `security`, non-2xx responses, anything behind an external `$ref`, a path added or removed |
| An infrastructure resource, **Terraform** and **Bicep** | the normalized text of its declared span | any property value in the block | — |
| An infrastructure resource, every other ecosystem (Kubernetes, Helm, CloudFormation, Ansible, Docker, Compose, GitHub Actions, Serverless) | the parsed IaC model: address, type, kind, module, declaration header, deploy binding, references — those extractors do not close a resource's span | a changed image, dependency, or header | a property value inside the block (a replica count, a port, a step's command) |
| The whole file | its whitespace-normalized text | every edit the rows above miss, including an element deleted or renamed, and a specification that stops parsing | a change in a file the specification only `$ref`s |

What each row does not see is covered by the row below it, and the file-level row is reported only
when no element in that file already named the change — one edit is one fact. Unlike the
code-symbol hash, a resource's span hash is text-level: a comment added inside the block reads as a
change.

A session is one MCP server process. Its ledger is
`.openlore/session-ledger/<pid>.json`, removed when the server exits.

## The agent's own edits

A change the agent made is not a background change. OpenLore learns of the agent's edits from the
harness's after-edit hook, which appends each edited file's path and time to
`.openlore/session-ledger/agent-edits.jsonl`. For Claude Code, `openlore install` in the repository
wires one (the [`after-tools` moment](install.md#agent-loop-hooks)); the opt-in
`openlore setup --check-edit-hook claude` records edits too.

Until an after-edit hook reports an edit in a session, background-change notes are withheld,
because an edit cannot be told apart from another process's. `openlore status` says so. Edit loops
do not depend on the hook.

## Test runs

The `after-tools` hook also records the session's test runs (see
[agent-loop hooks](install.md#agent-loop-hooks)) in
`.openlore/session-ledger/test-runs/<session>.json`: the files edited, each run's time, command,
and exit status, and the symbol hashes at the last run. The `before-stop` receipt names what was
edited after that run.

## Hook runs and finding outcomes

Two more records, written by the agent-loop hooks (change: `hook-reliability`). Both stay in
`.openlore/session-ledger/`; nothing is sent anywhere.

| File | One entry per | Holds |
|------|---------------|-------|
| `hook-runs.jsonl` | hook run that reached the hook | time, moment, whole-process time, outcome (`ok`, `error`, `overrun`), findings shown, the client that ran it when known (`claude-code`, `codex`, `pi`), and for an `error` its reason (one line, 160 characters at most). Cut to its newest half past 1 MB; a reader takes at most its last 2 MB and drops any line with a field it does not know |
| `codex-hook-commands.json` | repository (written by `openlore install`) | per Codex hook moment: a SHA-256 of the installed command (never the command), when it was first written, and whether it replaced another one. `openlore doctor` reads it to say when Codex must review a hook again |
| `hook-delivered/<session>.json` | harness session | each finding shown, by identity (code, subject, proof): who saw it, and its state |
| `hook-delivered/last-session.json` | repository (never pruned) | the newest session's HEAD and decision-ledger size at its last record write, and the session before it: the base of the next session's catch-up |
| `hook-delivered/.<session>.catch-up.{start,json}` | harness session | the catch-up worker's claim and its result lines (change: `add-session-catch-up-briefing`); pruned with the records after 7 days |
| `stop-notices.json` | repository (replaced each stop) | the last stop's notices with no action — what it did not fully assess, and what it did not observe. `openlore status` shows them; they are not on the stop's own line (change: `make-stop-quiet-and-fast`) |

What happened to a finding the hooks showed, as `openlore status` counts it:

| State | Rule |
|-------|------|
| `fixed` | after an agent edit to its file, the same check ran to completion on that file and did not report it; or, for a finding handed back at stop, a later stop's receipt ran its check fully (not failed, timed out, capped, or with a file skipped: `checksIncomplete`), was not cut by its item cap, and did not report it |
| `decided` | a decision that is not rejected cites its id (`f:1a2b3c4d`) in its title, rationale, or consequences; joined when `openlore status` runs |
| `open` | the session's stop receipt still reported it (a handed-back finding is reported to you once, in the block reason) |
| `not assessed` | none of the above: the check did not run again |

Each session record also holds `dirtyAtStart`: the content hash of every file that was already
dirty at the session's first hook, which is the only hook that may take it, and never a stop. The
paths are the repository's, so a monorepo project below the repository root sees them with its
prefix. At stop, the session's own changes are the files whose content differs from that record,
plus the commits made since; a shell or `git apply` edit counts. A submodule pointer is recorded as
`gitlink`: whether its own contents moved is a question about another repository.

A finding is withheld from the stop only when it names a file that was dirty at the start and has
not moved since — somebody else's change, not the agent's — AND its check is one whose finding is
caused by that file's own content: a secret, a hand-edited generated file, a relaxed check, a
changed declaration or surface. A finding a change elsewhere can cause is always reported, whoever
last wrote the file it names: deleting a module reports in the files that import it, even one that
was already dirty.

With no record what changed is not known, and the stop reports everything it computes. That is the
case when the session's first hook IS a stop — the tree it could record already holds the session's
work, and keeping that record would make the baseline of the next stop hold it too — and when git
cannot be asked, when the tree holds more than 2,000 dirty paths, or when the comparison passes its
own 3-second limit.

When nothing changed and nothing is open, the stop prints nothing and does not open the index. The
run is still recorded, so `openlore status` counts it.

A finding the before-stop hook handed back to the agent records when (`handedBackAt`).
`openlore status` also counts those alone, as fixed, decided, or still open (`hookOutcomes.handedBack`
in `--json`), so you can see whether a hand-back was acted on.

Limits: without a harness `session_id` nothing is recorded per session. A check that failed or timed
out proves nothing, so the finding stays not assessed. A decision that does not cite the id is not
counted. OpenLore cannot read the agent's final message: `open` means the stop receipt, which you
see, still listed it. One problem found by two checks (for example a phantom import after an edit and
`verify_change` at stop) is two findings. A crash before the hook code loads is not counted.

## Evidence yield

The same `hook-delivered/<session>.json` record also keeps each pushed line that names a file, a
symbol, or a test path (change: `add-pushed-evidence-yield`): its moment, its kind, what it names,
and when. Never its text. A line is **followed by use** the first time, later in the same session,
the agent reads (the `Read` tool, where the `after-read` hook is wired) or edits a file it names, runs a shell command whose text names a test path it names (as a
whole path: after the repository's absolute path, or bare or after `./` from the directory the
command runs in: its working directory, moved by leading `cd <dir> &&` steps; a command that changes
directory any other way, such as a later or quoted `cd`, `pushd`, `-C`, `--prefix`, or `--filter`,
counts only the absolute path), or `orient` or `recall` in this worktree serves a symbol it names (their lease
tokens record what they served; other tools record nothing). A before-edit line that names the file being edited is not
followed by that same edit, only by a later one.

| Moment | Kinds |
|--------|-------|
| `prompt-submitted` | `briefing-function`, `briefing-files`, `call-profile`, `log-origin` |
| `before-edit`, `after-tools` | `generated-file` (names the source it prints, when that is a file; a lockfile line names none), `pending-reference`, `phantom-reference`, `check-weakening`, `background-change`, `edit-loop`, `peer-change`, `log-origin` (`after-tools` only, a failing command; names the emitting file) |
| `before-stop` | `phantom-reference`, `check-weakening`, `test-evidence`, `public-surface`, `service-contract`, `test-runs` (the test files it names) |
| `after-compact` | `handoff-touched`, `handoff-tests` (only a test named by its file path) |

`openlore status` prints one line per moment and kind for the last 7 days (pushed, followed, share),
and a `Cut candidates` line naming each kind pushed 20 times or more and never followed. Nothing is
turned off for you. `--json` carries the same numbers as `evidenceYield`; with no recorded line it is
absent.

Limits: "followed by use" is a proxy, not "helped": the agent can act on a line by not editing, and
can edit a named file for another reason, so the share is an upper bound and a zero is the strong
signal. Reads are not observed yet (no hook sees them), so a line the agent only reads after is
counted as not followed. A serve is matched through the worktree's lease tokens, so an `orient` or
`recall` from another session in the same worktree (or `openlore orient` in a terminal there)
counts too. A shell
command that only names a test path (`git add src/f.test.ts`) counts like one that runs it. The
`before-stop` lines measure what was done after the stop: a line handed back to the agent, or one
shown to you. Only the kinds above are recorded: the prompt briefing's call-neighbour, team-memory,
and spec-domain lines, the stop receipt's other items (`structural_diff`, `blast_radius`, and the
rest), and the handoff's open-change and in-scope lines are not. A line that names nothing (a notice, the slim
digest, a disclosure) is not recorded either, and neither is the `subagent-start` briefing: Claude Code
does not document that a sub-agent's tool calls carry the parent's `session_id`. Only sessions whose
hooks send a `session_id` are measured. A record git tracks came with the repository and is not
counted; a record copied in some other way (an archive) cannot be told from your own, so read the
yield of a repository you did not create with care.

## Log origins

A failed command or a prompt often holds a printed log line, such as
`payment 84c2 failed after 3 retries`. The source holds a template
(`` logger.error(`payment ${id} failed after ${n} retries`) ``), so a text search for the line finds
nothing. OpenLore states the line's emitter instead (change: `add-log-anchor-conclusions`).

**The facts.** `openlore analyze` records each logging call and each `throw` / `raise` with a string
or template literal in `.openlore/analysis/log-templates.json`: the message's ordered constant parts,
its file and lines, and the enclosing function when the call graph has one for it (a function inside
an object literal is not named). The records ride the per-file facts, so at `analyze` an edited file
re-extracts only its own templates, with no extra parse; the file watcher re-extracts a saved file to
keep the index live. Every part is a verbatim piece of the
source: an interpolation, an escape, a `str.format` field, a non-literal operand, or a printf
placeholder where the runtime formats it (Python's `%` operator; Node and Python `logging` only when
arguments follow the message, and only their own conversions) is a gap between parts. A message with no constant part (`logger.info(buildMessage(ctx))`) is
counted per file as unmatchable.

**The match.** A template matches a line when all its parts appear in the line, in order. Matches
rank by total constant length. A template with fewer than 12 constant characters (whitespace
excluded) is never matched. Each file's templates are bound to the hash of the text they came from:
before a match is stated, the file is read again, and an origin is stated only when the file still has
that hash (so its line, function, and callee are exactly as recorded) and the parts are on the
recorded lines. An edit not yet re-indexed makes that file's origins silent.

| Moment | When | What is added |
|--------|------|---------------|
| `after-tools` | a shell command exits non-zero (Claude Code `PostToolUseFailure`, or a Codex result with a non-zero exit); the last 32,768 characters of its output, last 200 lines | per matched line, at most three per call: `file:line`, the enclosing function, the logger or error, and the matched parts |
| `prompt-submitted` | the prompt holds a matching line | the same, as a `Log origins` block after the task block, inside the same token budget |
| `verify_claim` kind `log-origin` | you ask (subject: the line) | `confirmed` when exactly one template matches, its file is unchanged since it was indexed, and no file was cut at the 2,000-template cap; else `unverifiable`, with the candidates or the counts |

Each origin is stated once per session, across both moments (marked only once it is printed), and
is advisory: it never blocks. The printed line is shown with credentials redacted. A
command that exits zero runs no matching. Nothing is tailed, stored, or sent: only the text the hook
already received is read.

Limits: TypeScript, JavaScript, and Python files only; other languages, and scripts inside `.vue`,
`.svelte`, or HTML files, yield no templates and no counts (they are analyzed as blanked script
text, which is not the file on disk). A sub-agent's task gets no origins.
Loggers are found through a closed table (`console`, `logger`, `log`, `logging`, `winston`, `pino`,
`bunyan`, `consola`, `signale`, `loglevel`, or a receiver ending in `logger`, with a method such as
`error`, `warn`, `info`, `debug`); a custom wrapper is missed. The hooks state one origin, or up to
three tied ones with the tie named; with more they stay silent, and the claim kind gives the count.
Code analyze does not index (dependencies, `node_modules`, `vendor`, build output, excluded files)
may print the same line: an origin names the indexed template that matches, and `confirmed` means
the only indexed one. A line printed by another version of the code may match a different line or
nothing. A message
split across printed lines (an embedded newline) is not matched. A source line in the output (a
code frame, a grep hit) is skipped, since it is not a printed message.

## Lease tokens

`orient` and `recall` return a `leaseToken` (`lt_` and 20 hex characters) naming the functions and
files they served, with a hash of their exact text at that moment, stored in
`.openlore/session-ledger/tokens/` for 12 hours. Issuing reads the files and the cached index only
(no parsing). Any process on the clone can pass it to `verify_claim` with kind `lease-current`:
confirmed when everything has the same text, refuted naming each changed or removed entry, and
unverifiable when a file cannot be read. An edit to an unserved function, or an edit above a served
one, does not change the lease; a reformatted Markdown, YAML, or JSON file does not either.
Whitespace inside a served function does. A served name the index cannot locate (a class) is
listed as not covered; call paths and insertion points are not part of a lease. A lease covers
functions and files: a declared operation the `contracts` briefing named is tracked by the ledger
but is not part of a lease, so `lease-current` says nothing about it either way.

## Reading it from another process

`openlore status --json` has a `session` block: `counts` (served, edited, untracked, dropped),
`changeKinds` (how the agent's edits changed the session's elements, first version against latest:
`bodyOnly`, `signatureChanged`, `unclassified` — a declaration line missing or one the parser may
have cut, such as an arrow function — `firstSeenAfterEdit` — the first version seen was already
the agent's edit — `contractElementsChanged` and `iacResourcesChanged` — a declaration has no
declaration line to compare, so it is counted as what it is — are disjoint; `exportsChanged` counts
the changed exported ones; counts only, no percentage or threshold; present only when an after-edit
hook reports the agent's edits; JSON only),
`backgroundChanges[]`, `editOscillation[]` (with each symbol's recent hash cycle), `editSource`, and
`withheld` when a fact is withheld. When the panic layer is on (`panicResponse.mode` `advisory` or
`experimental_blocking`), the `panic-check` hook adds `sessionLedger` with the same two lists to its
JSON output when they are not empty.

These read the ledger of the one live MCP server for the worktree. With none, or with several, the
facts are withheld and the reason is given: OpenLore never picks a session.

## Limits

- When versions are sampled at tool calls, an agent edit any time since the previous version makes
  the new version the agent's own. Two
  agents editing the same worktree, each with an after-edit hook, cannot be told apart: one agent's
  edit counts as the other's own, so it is withheld, never misreported. Give each agent its own
  worktree.
- A watcher batch of more than 20 files (a branch switch, a stash, a formatter run) is not an edit:
  it records no versions, its files are counted as `untracked`, and `bulkBatches` counts it.
- A symbol that was never served starts at the first version observed after an edit, so its loop is
  reported one return later than a served symbol's.
- A served file whose kept text is dropped at the 16 MB bound is counted in `dropped` and
  `untracked`; a change to it is not named until it is served again.
- The agent's own edit is matched to the watcher's version when the hook's report lies up to 30
  seconds before it (or 5 seconds after); a later version by another process is still named.

- A file OpenLore cannot hash (an unsupported language, over 1 MB) is counted as `untracked`, never
  treated as unchanged. A declaration file is always hashed as a whole as well, so an element its
  model cannot see is still reported by file — see the table above for which part sees what.
- The ledger keeps 2,000 entries per list; older ones are dropped and counted in `dropped`.
- An oscillation is two returns to an earlier version (A → B → A → B). One return (A → B → A) is
  not reported. There is no score and no threshold beyond that count; only the existing opt-in
  `experimental_blocking` panic mode can turn the signal into a block.
