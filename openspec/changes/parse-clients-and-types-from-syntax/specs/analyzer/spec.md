# analyzer spec delta

## ADDED Requirements

### Requirement: HttpClientCallsAreReadFromSyntax

JavaScript and TypeScript `fetch` and axios calls with a literal or template-literal URL SHALL be
read from the syntax tree, with inline options of any depth or a same-file constant object. A
dynamic URL SHALL make no edge. A client written behind a dotted path (`this.$axios`, `$axios`,
`client.axios`) SHALL be read as that client, and `$fetch` SHALL be read as a `fetch` client.
A URL a spread could replace SHALL still name the consumer, with the method `UNKNOWN`. An options object written with `as const` or
`satisfies` SHALL be read. A file the grammar could not fully parse SHALL still yield the calls
that did parse, and the parse failure SHALL be disclosed, because the unparsed region may hold a
call this reader cannot see — the list is a lower bound, never a proven absence.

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
body. A declaration stored WITHOUT a body SHALL hold no body text: a brace that opens a body is
not read as a type because a keyword, an arrow, or a postfix `?` precedes it, and a language whose
body has no opening brace SHALL be cut at the end of its declaration line or at its first
top-level `;`. A rule written for one language's syntax SHALL be applied to that language only.

Not assessed: a declaration whose body is an EXPRESSION with no separator the reader knows — an
endless Ruby method, a Kotlin or Scala `=` body, a C# `=>` body — still stores its expression,
which is body text. That is the behaviour before this change and is not fixed here.

#### Scenario: An object type inside a generic

- **GIVEN** an exported function that returns `Promise<{ total: number }>`
- **WHEN** the repository is analyzed
- **THEN** the stored return type is `Promise<{ total: number }>`

#### Scenario: A Rust lifetime in a parameter

- **GIVEN** `fn f(s: &'static str) -> usize { … }`
- **WHEN** the repository is analyzed
- **THEN** the stored declaration is `fn f(s: &'static str) -> usize`, without any of the body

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
