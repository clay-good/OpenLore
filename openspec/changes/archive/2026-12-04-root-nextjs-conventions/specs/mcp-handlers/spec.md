## ADDED Requirements

### Requirement: NextjsConventionFunctionsAreLivenessRoots

The system SHALL treat a function as a liveness root when Next.js calls it by convention: its file
sits where Next.js reads it, its app root has a `next.config.*` file or a `package.json` that depends
on `next`, and the file exports it by a name Next.js calls there, or as its default export where
Next.js calls that. The system SHALL NOT root an unexported function, nor one outside a Next.js app.

#### Scenario: A page's data function is not dead

- **WHEN** `src/pages/users/[id].tsx` in an app whose `package.json` depends on `next` exports `getServerSideProps`
- **THEN** `verify_claim dead` is `refuted`, and `safe-to-change` is `unverifiable` and names the Next.js convention

#### Scenario: The same file outside a Next.js app

- **WHEN** no `next.config.*` file and no `next` dependency is found at the app root
- **THEN** no function in that file is rooted by this rule
