# mcp-handlers spec delta

## ADDED Requirements

### Requirement: ReturnTypeChangesAreClassifiedByPosition

A wider return type SHALL be breaking. A narrower return type SHALL NOT be breaking for a function
or class method, and SHALL be breaking for a member of an interface or abstract class. `unknown`
and `any` SHALL count as the widest types.

#### Scenario: A wider return type

- **GIVEN** an exported function changes from `string` to `string | null`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `return-type-widened`

#### Scenario: A narrower return type

- **GIVEN** an exported function changes from `Promise<unknown>` to `Promise<{ total: number }>`
- **WHEN** its signature change is classified
- **THEN** it is non-breaking

#### Scenario: An interface member narrows

- **GIVEN** an exported interface method changes from `string | number` to `string`
- **WHEN** its signature change is classified
- **THEN** it is breaking

#### Scenario: An interface member widens

- **GIVEN** an exported interface method changes from `string` to `string | null`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `return-type-widened`

### Requirement: ASignatureIsParsedAsWrittenOrNotAtAll

A signature SHALL be split into parameters and a return type with string and template literals
skipped, exactly as the extractor that stores it skips them: a `)`, `,` or `<` inside `')'` is not
a bracket. A parameter group that belongs to the declaration's TYPE ANNOTATION
(`const f: (q: string) => T = …`) SHALL NOT be read as the declaration's own — unless the
declaration is an arrow function, whose parameters are written plainly after the `=`. A leading
decorator's argument list SHALL NOT be read as the parameter list. A function-type alias's return
type SHALL be read after its arrow; any other alias body SHALL be reported unparsed. An arrow
function's one-line body SHALL NOT be stored as its return type, and where SEVERAL top-level
arrows could be the body separator — an unparenthesized function-type return, a curried body — the
signature SHALL be reported unparsed rather than cut at a guess. A `${…}` hole in a template is
code and SHALL NOT end the template; a `//` comment, whose extent a one-line signature does not
record, SHALL make the signature unparsed.

Where several top-level arrows could be the body separator, or the body is a type alias this
reader does not model, the PARAMETERS SHALL still be compared and only the return type withheld —
and a change behind that withholding SHALL be disclosed, never passed over as no change. The
declaration's own TYPE ANNOTATION SHALL be compared: a change to it is unprovable, because the
named type is not resolved here, but it SHALL NOT be invisible.

Two signatures that are equal SHALL report no change, marked or not: equal text is not evidence of
a change, and a reason here would record a surface change for a byte-identical signature. A
signature stored only up to a cut SHALL instead be disclosed on the confidence boundary.

Mutual containment SHALL be the same type unless exactly one of the two proofs leans on `any`, in
which case the other names the direction: `any` to `unknown` is a widening, breaking for a caller,
while the reverse and two spellings of one type are the same type. Unsoundness through a writable
container is SYMMETRIC and SHALL NOT be read as a direction — reading it as one reported `any[]` to
`unknown[]` as the same type. For a PARAMETER, a
narrowing SHALL be breaking however its containment was proven; the soundness rule is a
return-position rule. A rest parameter SHALL absorb the positional parameters from its own index
on, so none of them is reported removed, and its element type SHALL NOT be compared against a
positional type.

Not assessed, each the behaviour before this change and not fixed here: the members of an exported
interface are not themselves compared — only the interface's own declaration line is — so a change
to a member produces no change at all; an exported type alias is not part of the compared surface
at all; and a property's getter and setter share one node id, so only the later of the two is
stored and a change to the other reads as no change.

#### Scenario: A parameter removed behind a string-literal default

- **GIVEN** `function wrap(close: string = ')', extra: number): string` loses `extra`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `param-removed`

#### Scenario: A hardening edit from any

- **GIVEN** an exported function's return type changes from `any` to `unknown`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `return-type-widened`

#### Scenario: Two spellings of one type

- **GIVEN** a parameter changes from `Array<string>` to `string[]`
- **WHEN** its signature change is classified
- **THEN** it is non-breaking, and the version bump is not withheld

#### Scenario: A return type that could be read two ways

- **GIVEN** `const f = (a: number, c: number): (x: number) => void => cb` loses `c`
- **WHEN** its signature change is classified
- **THEN** it is breaking with code `param-removed`, and the unread return type is disclosed as not assessed

#### Scenario: A declared type replaced

- **GIVEN** `const handler: RequestHandler = (req, res) =>` becomes `const handler: ErrorRequestHandler = (req, res) =>`
- **WHEN** its signature change is classified
- **THEN** it is potentially-breaking, with code `signature-unprovable`

#### Scenario: A hardening edit inside an array

- **GIVEN** an exported function's return type changes from `any[]` to `unknown[]`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `return-type-widened`

#### Scenario: A changed file in a language the classifier does not read

- **GIVEN** a diff that changes an exported Go function
- **WHEN** the public surface is certified
- **THEN** the verdict is not `non-breaking`, the bump is withheld, and `confidenceBoundary.complete` is false

#### Scenario: A narrowed array parameter

- **GIVEN** a parameter changes from `(string | number)[]` to `string[]`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `param-type-narrowed`

#### Scenario: Positional parameters replaced by a rest parameter

- **GIVEN** `f(a: number, b: number)` becomes `f(...args: number[])`
- **WHEN** its signature change is classified
- **THEN** no parameter is reported removed, and the rest-parameter change is disclosed as unprovable

### Requirement: APayloadVerdictNeedsAProvenOperation

A client call whose HTTP method the reader withholds matches every method declared on its path, so
the operation it was paired with is not proven to be the one it calls. Its request body SHALL NOT
be read against that operation's requirements, and the site SHALL be disclosed as not assessed.
The stated reason SHALL name the READER's limit, not a shape of the source: the method is withheld
for several different causes, and a reason naming only one of them told the agent to make the
method a literal where it already was one.

Not assessed: a call whose url is not a literal, and a call through a wrapper the file defines or a
client this reader does not know, are not counted among the call sites at all. The stated note
SHALL say so — the list of call sites is a lower bound on the calls that exist, never a proven
absence. The plain-text rendering SHALL carry the not-assessed sites and the boundary, so the
findings never read as the whole answer.

#### Scenario: A call through the file's own wrapper

- **GIVEN** a file declares `fetch` itself and calls `fetch('/orders', { verb: 'POST' })`, and the specification declares `GET /orders` and `POST /orders`
- **WHEN** the service contract is certified
- **THEN** no payload finding is made, and the site is listed as not assessed because the reader does not read that call's method as a literal

### Requirement: TestBriefingsCoverOnlyCode

The line that says no test asserts on a file's symbols SHALL count only code symbols. A file that
holds only contract or infrastructure declarations SHALL NOT produce the line.

#### Scenario: An API specification

- **GIVEN** an agent is about to edit `openapi.yaml`
- **WHEN** the before-edit hook runs
- **THEN** it prints no line about tests that assert on its symbols

## MODIFIED Requirements

### Requirement: PublicSurfaceRuleCodesAndSuggestedBump

Every breaking or potentially-breaking change, and every added export, produced by
`certify_public_surface` in diff mode SHALL carry stable rule codes from a closed, documented set
(`export-removed`, `export-renamed`, `export-visibility-reduced`, `export-added`, `param-removed`,
`param-required-added`, `param-became-required`, `param-type-narrowed`, `return-type-narrowed`,
`return-type-widened`, `signature-unprovable`), in addition to its human-readable reasons; a
non-breaking change with no contract effect carries none. The nine breaking-classed codes and
`signature-unprovable` SHALL be registered in `FINDING_CODE_REGISTRY` with source `public-surface`
and default class `advisory`, and the diff verdict SHALL include one governance finding per such
code per changed export — severity `error` for a breaking-classed code and `warning` for
`signature-unprovable` — so the caller that runs the tool can gate an individual rule with an
`enforcement.policy`. The `potentially-breaking` class SHALL keep its meaning:
`signature-unprovable` SHALL NOT be a breaking-classed code. The verdict SHALL include a
`suggestedBump`: `major` when any change is `breaking`; otherwise withheld (`null`, with a reason)
when any change is `potentially-breaking` or any changed code file is in a language whose
signatures are not classified; otherwise `minor` when an export was added, else `patch`. The
consumer disclosure SHALL state that only in-repo consumers were checked and SHALL NOT claim that
sibling repositories are checked.

#### Scenario: A removed export carries its rule code and a finding

- **GIVEN** a diff that removes an exported symbol
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the change carries rule code `export-removed` alongside its reason
- **AND** the verdict's findings include an `export-removed` finding of severity `error`

#### Scenario: Per-rule gating

- **GIVEN** an `enforcement.policy` mapping `export-removed` to `blocking` and nothing else
- **WHEN** a diff both removes an export and narrows a parameter type
- **THEN** only the `export-removed` finding resolves to blocking; `param-type-narrowed` stays
  advisory

#### Scenario: Suggested bump is never unproven-safe

- **GIVEN** a diff whose only surface change is a newly added export
- **WHEN** the verdict is assembled
- **THEN** `suggestedBump` is `minor`, and a diff with any breaking change yields `major`
- **AND** a diff with a `potentially-breaking` change and no breaking change withholds the bump
  and emits a `signature-unprovable` finding of severity `warning`

#### Scenario: Changed code the classifier does not read withholds the bump

- **GIVEN** a diff that changes a Go, Vue, or shell file (tracked, untracked, or renamed away)
- **WHEN** the verdict is assembled
- **THEN** `suggestedBump` is withheld with a reason, even if the TypeScript part alone would be
  `minor` or `patch`; a changed test, Terraform, or config file does not withhold it

#### Scenario: A widened return type carries its own rule code

- **GIVEN** a diff that widens an exported function's return type
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the change carries rule code `return-type-widened`, registered in
  `FINDING_CODE_REGISTRY` as a breaking-classed `public-surface` code

#### Scenario: An ambient declaration has no implementer

- **GIVEN** a diff that narrows the return type of `declare function f(): string | number;`
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the change is `non-breaking` and carries no rule code, because an ambient declaration
  describes code that already exists and has no implementer to break

#### Scenario: An optional parameter admits undefined

- **GIVEN** a diff that rewrites `f(x: number | undefined)` as `f(x?: number)`
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the change is `non-breaking`: an optional parameter's type IS `T | undefined`, so
  every existing call site still compiles

#### Scenario: A narrowing that cannot be called safe

- **GIVEN** a diff that narrows a return type away from `any`, or narrows the element type of a
  mutable array, or narrows a `Generator`'s third type argument
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** each is `potentially-breaking` with rule code `signature-unprovable`, never
  `non-breaking`: a caller may already assign an `any` result anywhere, a holder may write into an
  array, and `Generator`'s `TNext` is a parameter of `next`
- **AND** the same holds inside a covariant generic: `Promise<any>` to `Promise<number>` is
  `potentially-breaking`, because the comparison descends there and the check must too
- **AND** an `any` that did NOT change does not make an unrelated narrowing unprovable:
  `Record<string, any> | undefined` to `Record<string, any>` stays a plain narrowing

#### Scenario: A rest parameter is its own contract

- **GIVEN** a diff that turns `f(...rest: number[])` into `f(rest?: number[])`, or the reverse
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** it is `potentially-breaking` with rule code `signature-unprovable` and a reason
  naming the rest parameter, never a change reported to have no observable effect

#### Scenario: A changed member the compared set does not hold

- **GIVEN** a diff that changes a class, interface or abstract member declaration
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the verdict is not `non-breaking`: the count of changed member declarations is stated,
  the suggested bump is withheld, and the answer says their compatibility was not assessed

#### Scenario: The counts line beside a withheld verdict

- **GIVEN** a verdict driven by something not assessed rather than by a counted change
- **WHEN** the certificate is printed
- **THEN** the not-assessed count is stated beside the breaking, potentially-breaking and
  non-breaking counts, so a non-zero verdict never appears over three zeros

#### Scenario: The surface listing and what it did not read

- **GIVEN** a repository holding code in a language whose exports are not read, for example Go,
  C++ or Lua
- **WHEN** the public surface is listed
- **THEN** the answer is not complete, and names how many files hold exports it did not read
- **AND** a name written more than once in one file, such as an overload head above its
  implementation, is listed once

#### Scenario: A member change nobody can act on

- **GIVEN** a diff that adds a private member, changes a member of a class the file does not
  export, or only reformats a member declaration
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** nothing is counted as not assessed, and the bump is suggested as usual: the member
  count covers members of exported owners, read past their formatting

#### Scenario: An owner this reader cannot prove private

- **GIVEN** a class exported only through a barrel (`export { Client } from './c.js'`), whose
  method loses a required parameter
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the change is counted and the verdict is not an all-clear: a name absent from a file's
  own export set is not thereby private
- **AND** reading past formatting never erases a difference inside a string literal, and a member
  named `private` is not read as a private member

#### Scenario: Every reason the bump is withheld

- **GIVEN** a diff where more than one gap fires at once
- **WHEN** the bump is withheld
- **THEN** the reason names every firing cause, and the not-assessed count is named by unit —
  files, symbols and member declarations counted apart

#### Scenario: A listing that shows its own boundary

- **GIVEN** a public surface listing that is not complete
- **WHEN** it is printed by the CLI, not only as JSON
- **THEN** each reason it is incomplete is printed with it

#### Scenario: A definition that moves behind a re-export

- **GIVEN** an exported symbol whose definition moves to another file, while the original module
  path keeps exporting the name (`export { x }` or `export { x } from './b.js'`)
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the move is non-breaking and is not reported as a rename, because no consumer's import
  changed
- **AND** where the original path re-exports with `export *`, which this reader does not follow,
  the verdict is withheld rather than called breaking or called safe
- **AND** a symbol that is genuinely gone from the surface is still breaking
