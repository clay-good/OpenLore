# analyzer spec delta

## ADDED Requirements

### Requirement: HttpClientCallsAreReadFromSyntax

JavaScript and TypeScript `fetch` and axios calls with a literal or template-literal URL SHALL be
read from the syntax tree, with inline options of any depth or a same-file constant object. A
dynamic URL SHALL make no edge.

#### Scenario: Nested headers

- **GIVEN** `fetch('/v1/orders', { method: 'POST', headers: { a: 'b' }, body: JSON.stringify({ sku }) })`
- **WHEN** client calls are extracted
- **THEN** one `POST /v1/orders` call is recorded at its line, and its payload is assessed

#### Scenario: Axios config with nested headers

- **GIVEN** `axios({ url: '/v1/orders', method: 'post', headers: { a: 'b' }, data: { sku } })`
- **WHEN** client calls are extracted
- **THEN** one `POST /v1/orders` call is recorded at its line

### Requirement: HttpClientMethodAndPayloadRules

A call with no options, or options without a method, SHALL be `GET`. Options that cannot be read
SHALL give `UNKNOWN`, which SHALL name a consumer and SHALL NOT create a payload finding. A
shorthand or variable body SHALL be counted as not assessed, never as a missing field.

#### Scenario: A bare call

- **GIVEN** `fetch('/v1/orders')`
- **WHEN** client calls are extracted
- **THEN** the method is `GET`

#### Scenario: Options from a parameter

- **GIVEN** `fetch('/v1/orders', opts)` where `opts` is a parameter
- **WHEN** client calls are extracted and the operation adds a required field
- **THEN** the method is `UNKNOWN`, the call is a consumer, and no missing-field finding is made

#### Scenario: A shorthand body

- **GIVEN** `fetch('/v1/orders', { method: 'POST', body })`
- **WHEN** the payload check runs
- **THEN** the call is counted as not assessed

### Requirement: SignaturesAreNeverTruncated

A stored signature SHALL be read from the declaration node with balanced brackets. A signature
that must be shortened SHALL be marked shortened and SHALL NOT be compared. A type comparison that
cannot be proven SHALL show both complete types.

#### Scenario: An object type inside a generic

- **GIVEN** an exported function that returns `Promise<{ total: number }>`
- **WHEN** the repository is analyzed
- **THEN** the stored return type is `Promise<{ total: number }>`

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
