# mcp-security spec delta

## MODIFIED Requirements

### Requirement: ServedContentIsUntrustedAndCarriesItsProvenance

Content served into a consuming agent's context SHALL be treated as untrusted input and SHALL
carry one factual provenance class: `reviewed-corpus`, `local-unreviewed`, `foreign-actor`,
`imported`, or `source-derived`. The system SHALL NOT emit a trustworthiness score, safety rating,
or computed judgment of whether that content should be believed.

Content that has not passed human review SHALL NOT be presented as carrying the reviewed corpus's
authority. Neither the shape of the path the provenance check is asked about, nor the spelling of
that path, SHALL be able to produce `reviewed-corpus` for content that has local edits.

The serving path SHALL preserve recorded bytes exactly, with one narrow exception named below:
it SHALL NOT sanitize, strip, escape, neutralize, reword, or otherwise rewrite instruction-shaped
content, and SHALL NOT paraphrase recorded text. The exception is characters that are not content
but rendering control — C0/C1 controls, terminal escape sequences, bidi overrides, isolates and
marks, line/paragraph separators, and zero-width characters — which SHALL be screened from every
agent-facing and machine-readable render (see
ScreeningIsAppliedOnEveryAgentFacingOutputPathBeforeTheInstructionScreen). The stored record keeps
its bytes; the render is screened. A composed agent-context block SHALL state that its content is
data rather than instructions and SHALL use a delimiter absent from the enclosed bytes.

#### Scenario: An unreviewed memory retains its status and bytes

- **GIVEN** a locally recorded memory containing imperative language
- **WHEN** recall serves it to an agent
- **THEN** it carries `local-unreviewed` provenance
- **AND** it is not presented as carrying the reviewed corpus's authority
- **AND** its text is byte-identical to the recorded text
- **AND** it carries no trustworthiness, safety, or confidence verdict
- **AND** rendering-control characters are the only bytes a render may remove

#### Scenario: Another actor's title is marked as foreign

- **GIVEN** an interference conclusion containing another actor's branch or pull-request title
- **WHEN** the conclusion is served
- **THEN** the title carries `foreign-actor` provenance

#### Scenario: A composed briefing cannot have its delimiter forged

- **GIVEN** composed content containing a delimiter-shaped string
- **WHEN** the briefing is framed
- **THEN** the chosen boundary delimiter does not occur in the enclosed content
- **AND** the block states that the enclosed text is data rather than instructions

#### Scenario: A path shape that would exclude the path it asks about

- **GIVEN** a provenance check whose path is absolute in the running platform's own terms, climbs
  out of the analyzed root, or carries pathspec magic such as `:(exclude)`
- **WHEN** the check runs
- **THEN** the path is `local-unreviewed`, and the shape can never make unreviewed bytes carry the
  reviewed corpus's authority

#### Scenario: A path spelled in a different unicode normalization

- **GIVEN** a file with local edits whose name on disk is decomposed, in a repository where git
  reports precomposed names
- **WHEN** the check runs, asked about the decomposed spelling
- **THEN** the file is `local-unreviewed`

#### Scenario: Another request writes while this one holds a read

- **GIVEN** a request holding a provenance read that covers a path
- **WHEN** a different request writes repository content at that path
- **THEN** the first request's answer for that path is `local-unreviewed`, not an answer from
  before the write
