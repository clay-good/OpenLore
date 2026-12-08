# analyzer spec delta

## ADDED Requirements

### Requirement: HttpClientCallsAreReadFromSyntax

JavaScript and TypeScript `fetch` and axios calls with a literal or template-literal URL SHALL be
read from the syntax tree, with inline options of any depth or a same-file constant object. A
dynamic URL SHALL make no edge. A client written behind a dotted path (`this.$axios`, `$axios`,
`client.axios`) SHALL be read as that client, and `$fetch` SHALL be read as a `fetch` client.
A URL a spread or a computed key could replace SHALL still name the consumer, with the whole call
`UNKNOWN` — a method written after the spread is proven, but stating it beside an unproven URL
would read as a proven call to a path the file does not prove. A URL the config itself rules out
(a non-literal `url` written after the spread) SHALL make NO call: the shadowed literal is dead.
A `fetch` or `$fetch` the file declares itself AT MODULE LEVEL SHALL name the consumer with the
method `UNKNOWN`, because a wrapper's options are not proven to be `RequestInit`; an import of the
name is the client, not a wrapper, and neither is a parameter or a local of some other function in
the same file. The payload reader SHALL resolve the call's receiver across whitespace, a chain a
formatter broke, and optional chaining, and SHALL accept the same global receivers as the
extractor; it SHALL NOT assess the body of a `$fetch` call. A computed key whose value is a static
string SHALL be read as that key. An options object written with `as const` or
`satisfies` SHALL be read. A file the grammar could not fully parse SHALL still yield the calls
that did parse, and the parse failure SHALL be disclosed, because the unparsed region may hold a
call this reader cannot see — the list is a lower bound, never a proven absence.

Not assessed: a config the file itself rules out (a non-literal `url` after the spread), and a
config whose only key is computed and dynamic, make NO call, and there is no per-call channel that
names a call the reader saw and discarded — the per-file degradation channel carries parse and
budget failures only. A dynamic URL has always been silent in the same way.

#### Scenario: Nested headers

- **GIVEN** `fetch('/v1/orders', { method: 'POST', headers: { a: 'b' }, body: JSON.stringify({ sku }) })`
- **WHEN** client calls are extracted
- **THEN** one `POST /v1/orders` call is recorded at its line, and its payload is assessed

#### Scenario: Axios config with nested headers

- **GIVEN** `axios({ url: '/v1/orders', method: 'post', headers: { a: 'b' }, data: { sku } })`
- **WHEN** client calls are extracted
- **THEN** one `POST /v1/orders` call is recorded at its line

#### Scenario: A client behind a dotted path

- **GIVEN** `this.$axios.get('/v1/orders')`, and `$fetch('/v1/orders', { method: 'POST' })`
- **WHEN** client calls are extracted
- **THEN** one `GET /v1/orders` and one `POST /v1/orders` call are recorded

#### Scenario: A config url a spread could replace

- **GIVEN** `axios({ url: '/v1/orders', ...base })`
- **WHEN** client calls are extracted
- **THEN** the call is recorded as `UNKNOWN /v1/orders`: the URL names the consumer and the
  method is not claimed

#### Scenario: A file with a syntax error

- **GIVEN** a file holding a syntax error and `fetch('/v1/orders', { method: 'POST' })`
- **WHEN** client calls are extracted
- **THEN** the `POST /v1/orders` call is recorded and the parse failure is disclosed

### Requirement: HttpClientMethodAndPayloadRules

A call with no options, or options without a method, SHALL be `GET`. Options that cannot be read
SHALL give `UNKNOWN`, which SHALL name a consumer and SHALL NOT create a payload finding. A
shorthand or variable body SHALL be counted as not assessed, never as a missing field. A method
SHALL NOT be read from a name the file binds more than once, counting a loop variable and a catch
parameter, because the object read would not be the object passed. A spread in the options SHALL
drop the keys written before it: the keys after it SHALL be read, and a method missing from such an
object SHALL be `UNKNOWN` rather than the standard's `GET` default.

#### Scenario: A bare call

- **GIVEN** `fetch('/v1/orders')`
- **WHEN** client calls are extracted
- **THEN** the method is `GET`

#### Scenario: Options from a parameter

- **GIVEN** `fetch('/v1/orders', opts)` where `opts` is a parameter
- **WHEN** client calls are extracted and the operation adds a required field
- **THEN** the method is `UNKNOWN`, the call is a consumer, and no missing-field finding is made

#### Scenario: A loop variable shadowing a module constant

- **GIVEN** `const payload = { method: 'POST' }` and, in a `for (const payload of all)` body, `fetch('/v1/orders', payload)`
- **WHEN** client calls are extracted
- **THEN** the method is `UNKNOWN`

#### Scenario: A method written after a spread

- **GIVEN** `fetch('/v1/orders', { ...base, method: 'POST' })`
- **WHEN** client calls are extracted
- **THEN** the method is `POST`, and with no `method` written after the spread it is `UNKNOWN`

#### Scenario: A shorthand body

- **GIVEN** `fetch('/v1/orders', { method: 'POST', body })`
- **WHEN** the payload check runs
- **THEN** the call is counted as not assessed

### Requirement: SignaturesAreNeverTruncated

A stored signature SHALL be read from the declaration node with balanced brackets. A signature
that must be shortened, or that the reader could not cut with every bracket closed, SHALL be marked
and SHALL NOT be compared — two sides cut at the same point compare equal, which would report a
real break as no change at all. A type comparison that cannot be proven SHALL show both complete
types. A `'` that opens a lifetime rather than a character literal, and a regular-expression
literal holding a quote or a brace, SHALL NOT be read as a string. A `;` written immediately past
the declaration's own span SHALL be kept, because it is the only record that the declaration has no
body. An `=` or a `:` that belongs to a NAME (a Scala or Ruby setter), to a DEFAULT VALUE, or to a
constructor's initializer list SHALL NOT be read as the body separator. A `,` SHALL be read as
opening a type only while a type-argument list is open: at the outer level it is a trailing
where-clause comma, and reading the brace after it as a type stored the whole body as the
signature. A declaration that ends at a where-clause comma, or at a C or C++ pointer return type with no
type-argument list left open, SHALL NOT be marked — it is complete, and the mark would stop every
reader comparing it forever. An arrow function's EXPRESSION body SHALL NOT be stored: the body
separator is read from whether a return annotation was written, and a declaration where neither
reading settles it keeps no more than the inner parameter list.
A declaration stored
WITHOUT a body SHALL hold no body text: a brace that opens a body is
not read as a type because a keyword, an arrow, or a postfix `?` precedes it; a language whose
body has no opening brace SHALL be cut at the end of its declaration line or at its first
top-level `;`; and a body that follows a separator rather than a brace — a Kotlin or Scala `=`, a
C# `=>`, an endless Ruby `def` — SHALL be cut at that separator. A rule written for one language's
syntax SHALL be applied to that language only.

#### Scenario: An object type inside a generic

- **GIVEN** an exported function that returns `Promise<{ total: number }>`
- **WHEN** the repository is analyzed
- **THEN** the stored return type is `Promise<{ total: number }>`

#### Scenario: A Rust lifetime in a parameter

- **GIVEN** `fn f(s: &'static str) -> usize { … }`
- **WHEN** the repository is analyzed
- **THEN** the stored declaration is `fn f(s: &'static str) -> usize`, without any of the body

#### Scenario: A body that follows a separator

- **GIVEN** `fun total(a: Int, b: Int): Int = a + b`
- **WHEN** the repository is analyzed
- **THEN** the stored declaration is `fun total(a: Int, b: Int): Int`, and it is not marked

#### Scenario: A name a parameter shares with the client

- **GIVEN** a file holds `function helper(fetch: unknown)` and, elsewhere, `fetch('/v1/orders')`
- **WHEN** client calls are extracted
- **THEN** the call is recorded as `GET /v1/orders`, because a parameter of another function is not the file's own wrapper

#### Scenario: A computed key written as a string

- **GIVEN** `axios({ ['url']: '/v1/orders', method: 'POST' })`
- **WHEN** client calls are extracted
- **THEN** one `POST /v1/orders` call is recorded

#### Scenario: A url the config rules out

- **GIVEN** `axios({ url: '/v1/orders', ...base, url: dyn })`
- **WHEN** client calls are extracted
- **THEN** no call is recorded, because the file proves the path is not `/v1/orders`

#### Scenario: A fetch the file declares itself

- **GIVEN** a file that declares `function fetch(u, o)` and calls `fetch('/v1/orders', { verb: 'POST' })`
- **WHEN** client calls are extracted
- **THEN** the call is recorded with the method `UNKNOWN`, not the standard's `GET` default

#### Scenario: An arrow function's expression body

- **GIVEN** `const arrow = (x: number): number => x + 1;`
- **WHEN** the repository is analyzed
- **THEN** the stored declaration is `const arrow = (x: number): number`, and editing only `x + 1` changes no signature

#### Scenario: A comparison before a generic return type

- **GIVEN** `export function g(a = b > c): Map<string, { x: number }> { … }`
- **WHEN** the repository is analyzed
- **THEN** the whole return type is stored and the signature is not marked

#### Scenario: A client called through a static index

- **GIVEN** `window['fetch']('/v1/orders', { method: 'POST' })`
- **WHEN** client calls are extracted
- **THEN** one `POST /v1/orders` call is recorded; a dynamic index records none

#### Scenario: A binding the file introduces over the call

- **GIVEN** a function whose parameter, catch binding, loop variable or hoisted `var` is named `fetch`, and which calls `fetch('/v1/orders', { method: 'POST' })`
- **WHEN** client calls are extracted
- **THEN** the call's method is `UNKNOWN`, because the callee is a binding the file introduced over the line that calls it

#### Scenario: A brace that follows a where-clause comma

- **GIVEN** `pub fn r<T>(x: T) -> T where T: Clone, { x }`
- **WHEN** the repository is analyzed
- **THEN** the stored declaration is `pub fn r<T>(x: T) -> T where T: Clone,`, it holds no body text, and it is not marked

#### Scenario: A C++ pointer return type

- **GIVEN** `auto a() -> int* { return p; }`
- **WHEN** the repository is analyzed
- **THEN** the stored declaration is `auto a() -> int*` and it is not marked

#### Scenario: A wrapper declared inside the function that calls it

- **GIVEN** one function that declares `const fetch = (u, o) => o` and calls `fetch('/v1/orders', { verb: 'POST' })` in its own body
- **WHEN** client calls are extracted
- **THEN** the call is recorded with the method `UNKNOWN`, because the declaration governs the scope the call sits in

#### Scenario: A declaration that names an existing global

- **GIVEN** `declare const $fetch: …` and `$fetch('/v1/orders', { method: 'POST' })`
- **WHEN** client calls are extracted
- **THEN** the call is recorded as `POST /v1/orders`, because an ambient declaration names a global rather than declaring a wrapper

#### Scenario: An arrow's parameter list, however it is written

- **GIVEN** an arrow function declared with one unparenthesized parameter (`const f = async x => x`), with a type-parameter list holding a generic of its own (`const f = <T extends Map<string, T>>(a: T) => a`), behind a function-typed annotation (`let c: () => number = () => Date.now()`), or with a comment between the `=` and the parameters
- **WHEN** the repository is analyzed
- **THEN** the stored declaration ends at the parameter list in every form, and editing only the body changes no signature

#### Scenario: A curried arrow

- **GIVEN** `const curried = (a: number) => (b: number) => (c: number) => a + b + c;`
- **WHEN** the repository is analyzed
- **THEN** every parameter list is stored, so changing `(b: number)` to `(b: string)` is a change; a lone parenthesized group with no further arrow after it is an expression body and is dropped

#### Scenario: An expression body rewritten as a block body

- **GIVEN** `const f = (x: number): number => x;` rewritten as `const f = (x: number): number => { return x; }`
- **WHEN** the repository is analyzed
- **THEN** both forms store the same declaration, so the rewrite changes no signature

#### Scenario: Two functions declared in one statement

- **GIVEN** `const f = (a: number) => a, g = (b: string, c: string) => b + c;`
- **WHEN** the repository is analyzed
- **THEN** each declarator stores its own parameter list, so removing `c` from `g` is a change rather than silence

#### Scenario: A comparison in a C++ default value

- **GIVEN** `auto f(int a = b < c) -> int* { return 0; }`
- **WHEN** the repository is analyzed
- **THEN** the declaration is stored whole and is not marked: a `<` inside the parameter list is not an open type-argument list

#### Scenario: A var hoisted no further than its function

- **GIVEN** `namespace Inner { var fetch = wrap; }` or `class C { static { var fetch = wrap; } }`, and a call to `fetch('/v1/orders', { method: 'POST' })` outside it
- **WHEN** client calls are extracted
- **THEN** the call is recorded as `POST /v1/orders`: a namespace body and a `static {}` block each bound the hoist

#### Scenario: A Lua declaration

- **GIVEN** `local function helper(a, b) local t = a + b return t end`
- **WHEN** the repository is analyzed
- **THEN** the stored declaration is `local function helper(a, b)`: a body closed with `end`, not a brace, is not part of the declaration

#### Scenario: An inner parameter list with async, a comment or a return type

- **GIVEN** `const f = (a: number) => async (b: number) => a + b;` or `… => (b: number): number => a + b;`
- **WHEN** the repository is analyzed
- **THEN** the inner parameter list is stored too, so changing it is a change

#### Scenario: Text past the parameter list that the parser did not read

- **GIVEN** two signatures that differ only in text the signature parser does not read, such as a curried arrow's further parameter lists
- **WHEN** the change is classified
- **THEN** the verdict is `potentially-breaking` with `signature-unprovable`, never `non-breaking`

#### Scenario: Several names declared in one export statement

- **GIVEN** `export const f = (a: number) => a, g = (b: string, c: string) => b + c;`
- **WHEN** the file's exported names are read
- **THEN** both `f` and `g` are exported, so a break on either reaches the public surface; a comma inside an initializer declares nothing

#### Scenario: A default value in a type-parameter list

- **GIVEN** `export function c19<T = (a: string) => number>(fn: T): T { … }`
- **WHEN** the declaration is stored and its signature is read
- **THEN** the parameter list is `(fn: T)`: a parenthesis group inside an unclosed type-parameter
  list is a default value's type, not the declaration's parameters

#### Scenario: A Lua comment before the parameter list

- **GIVEN** `local function f --[[ (x) ]] (a, b) … end`
- **WHEN** the declaration is stored
- **THEN** the stored text is `local function f (a, b)`: a group written inside a Lua comment,
  long or short, is not the parameter list

#### Scenario: A complete C++ trailing pointer return type

- **GIVEN** `auto f() -> std::vector<std::vector<int>>* { … }`
- **WHEN** the declaration is stored
- **THEN** it is not marked: the trailing `*` ends a closed type, so nothing was cut

#### Scenario: A parameter list commented line by line

- **GIVEN** a declaration whose parameters carry `//` (or `#`) comments on their own lines
- **WHEN** the declaration is stored
- **THEN** the comments are blanked before the whitespace is collapsed, so the stored text is
  still readable; a `//` inside a string is not a comment

#### Scenario: An ambient declaration's exports

- **GIVEN** `export declare const a = 1, b = 2;` and `export declare function f(x: number): void;`
- **WHEN** the file's exported names are read
- **THEN** every name is exported: `declare` may stand between `export` and the keyword

#### Scenario: A comparison in a parameter's default value

- **GIVEN** `export function clamp(a: number = lo < hi ? 1 : 2, b: string): void`
- **WHEN** the parameter list is split
- **THEN** the `<` is read as a comparison, not as a type-argument opener, so `b` is its own
  parameter; where a `<` counted as an opener is never closed, the split is not proven and no
  verdict is claimed for the signature

#### Scenario: A TypeScript return type that contains an arrow

- **GIVEN** `` export function f(a: number): `x->${string}` `` or `: 'a->b'`
- **WHEN** the return type is read
- **THEN** it is read by the `:` rule, not by Python's `->` rule, so two different return types
  do not collapse to the same fragment

#### Scenario: A declarator after a multi-line initializer

- **GIVEN** `export const cfg = {\n  x: 1,\n}, other = 2;` or `export const f = (a) => { go(); }, g = 2;`
- **WHEN** the file's exported names are read
- **THEN** both names are exported: a `;` or a newline inside the initializer ends nothing

#### Scenario: A Ruby `#` that is not a comment

- **GIVEN** `def f(opts = %w[a#b], b = 1)`
- **WHEN** the declaration is stored
- **THEN** the `#` is kept: a percent, regex or character literal is not read, so blanking from
  the `#` would cut the declaration inside a literal

#### Scenario: One stray angle cancelling another

- **GIVEN** `export function f(a = x<y, b: string, c = p>q)`, and the same with `j>=0`, `j>>1`,
  `j>(k)` or `j>.x` in place of `p>q`
- **WHEN** the parameter list is split
- **THEN** the split is not proven and no verdict is claimed: a type-argument list never holds a
  plain `=`, so a `=` between a `<` and a candidate `>` proves the `<` was a comparison, and no
  later `>` cancels it to make a swallowed comma look accounted for
- **AND** a real list followed by `=`, `(`, `[` or `.` still closes, so `(a: Partial<Foo> = {},
  b: string)` splits into two parameters

#### Scenario: A generic constraint that is itself generic

- **GIVEN** `export function f<T extends Array<string>>(x: T, y: number): void`
- **WHEN** the signature is read
- **THEN** both parameters are read: `>>` closes two type-parameter lists, so the parameter list
  is found

#### Scenario: A cut the reader could not balance

- **GIVEN** a declaration the reader had to cut with a bracket still open
- **WHEN** the signature is stored
- **THEN** it is marked, and no reader compares it

## MODIFIED Requirements

### Requirement: HttpCallValidation

The system SHALL record each outbound HTTP call with an upper-cased method and the client library
that made it (for example fetch, axios, ky, got, requests, httpx, net/http).

#### Scenario: CreateHttpCall
- **GIVEN** a TypeScript, JavaScript, Python, or Go file with an HTTP call whose method and path are static
- **WHEN** The file is parsed
- **THEN** An HttpCall object is created with the call details

#### Scenario: ExtractHttpCallsFromAFile
- **GIVEN** A file with HTTP calls using fetch, axios, ky, or got
- **WHEN** extractHttpCalls is called with the file path
- **THEN** An array of HttpCall objects is returned
- **AND** Each call includes the file path, method, URL, normalized URL, line number, and client
- **AND** a call written inside a string literal or a comment is not recorded, because the calls
  are read from the syntax tree rather than from masked text

#### Scenario: A parameter reason names the parameter it is about

- **GIVEN** two signatures whose parameter lists differ in length, so the same position carries a
  different name on each side
- **WHEN** the signature change is classified
- **THEN** each reason names the position, and both names where they differ, so no reason states
  that a parameter still present was removed or changed
