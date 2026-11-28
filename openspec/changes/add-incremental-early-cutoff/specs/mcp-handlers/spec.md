# mcp-handlers spec delta

## ADDED Requirements

### Requirement: LeaseDistinguishesStructuralMovement

The freshness lease SHALL tell repository movement that changed extracted structure apart from
movement that did not. When HEAD moved, every file the commits changed is indexed at its bytes at
HEAD, and the index's structure fingerprint equals the one taken at orient, the note SHALL state
"repo moved; extracted structure unchanged" with the commit checked, and the state SHALL NOT be
lowered. The note SHALL always state that HEAD moved. Other movement SHALL behave as before.

#### Scenario: A comment-only commit does not degrade freshness

- **WHEN** a session has oriented and a commit of only comment and formatting edits follows
- **THEN** the freshness state stays as it was
- **AND** the note says the repository moved with extracted structure unchanged

#### Scenario: A structural commit still counts

- **WHEN** a session has oriented and a commit that changed one extracted fact follows
- **THEN** `repoMovedSinceOrient` is true and the state moves from `fresh` to `degraded` as before

### Requirement: StructureClaimIsRenewedOrDropped

While the structure-unchanged claim stands, the lease SHALL renew its proof whenever HEAD moves
again and on every check interval, and SHALL drop the claim when the proof fails or cannot be
run. A stale state SHALL NOT carry the claim.

#### Scenario: A later structural commit ends the claim at once

- **WHEN** the claim stands and a commit that changed an extracted fact follows
- **THEN** the next tool call drops the claim and the state moves from `fresh` to `degraded`

#### Scenario: An uncommitted edit after the proof ends the claim

- **WHEN** the claim stands and a changed file is edited structurally without a commit
- **THEN** the next check drops the claim
