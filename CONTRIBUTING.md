# Contributing to Aves Node

Thank you for contributing!

## Development Workflow

1. Use **npm** (`package-lock.json` is the single lockfile).
2. Install dependencies: `npm ci`
3. Type check: `npm run typecheck`
4. Run unit, property, and integration tests with the 80% coverage threshold: `npm run test:coverage -- --runInBand`
5. Build CJS, ESM, and declarations: `npm run build`
6. Verify native ESM import compatibility before opening a PR.

## Pull Request Standards

- Every security or protocol change must include dedicated regression tests.
- Never use bare `require()` in code compiled to ESM without an ESM-safe fallback (`createRequire`).
- Ensure sensitive fields are redacted before reaching logger outputs.
