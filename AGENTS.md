# Project

- This repository is `Inalia-App/inalia-cli`; the npm package and CLI command remain `inalia`.
- `inalia` is the CLI for using and setting up `slidev-addon-inalia` from [Inalia](https://inalia.app).
- `inalia` and `slidev-addon-inalia` are separate packages, not aliases. The addon owns the Slidev runtime integration and Vite plugin; this package owns the CLI.

Never touch the README unless the user explicitly requests it.

## Documentation

- The CLI and addon documentation lives in [Inalia-App/inalia](https://github.com/Inalia-App/inalia), under `apps/inalia.app/content/docs/knowledge-base/`.
- Keep documentation accurate, not exhaustive. A user-facing change does not automatically require a documentation change.
- Document only what users need to understand a concept or accomplish a task. Skip self-explanatory UI behavior, cosmetic changes, and implementation details.
- When updating an article, make the smallest useful change. Do not expand it with related details, edge cases, or troubleshooting unless necessary for the task.
- Describe the current product, not change history, legacy behavior, or backward compatibility unless explicitly requested.
- Add an article only for a distinct user need not already covered; maintain the index when adding, renaming, or removing articles.
- When a documentation update is needed, include it in the same task. If it requires a separate pull request in `Inalia-App/inalia`, link that pull request.
