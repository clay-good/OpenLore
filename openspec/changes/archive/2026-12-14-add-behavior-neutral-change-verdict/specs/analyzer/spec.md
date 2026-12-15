# analyzer spec delta

## ADDED Requirements

### Requirement: CommentsAndLineBreaksThatAreSyntaxAreHashed

The normalized symbol content hash SHALL treat as code every comment that the language's run time
or tools read, with its text: a Rust doc comment, a PHP docblock, a JSDoc type tag in a JavaScript
file, and every comment of a Go file that imports `"C"`. For Kotlin, Scala and Swift the hash SHALL
include whether a line break lies between two tokens of one expression.

#### Scenario: A doc comment the run time reads is code

- **WHEN** only the text of a Rust doc comment or a PHP docblock changes
- **THEN** a hash of the file changes, and an ordinary comment in the same place changes none

#### Scenario: A directive after other comment text is code

- **WHEN** a Python comment gains `# noqa` or `# type: ignore` after other text
- **THEN** the hash of its symbol changes

#### Scenario: A line break that can end a statement is code

- **WHEN** a Kotlin `return a + b` is re-wrapped so that `+ b` starts the next line
- **THEN** the hash of the function changes, and a re-indent of the same statement does not change it
