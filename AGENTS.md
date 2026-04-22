# AGENTS.md

## Docs-First

Before writing code, check whether the relevant documentation needs updating. If you're adding a feature, changing behavior, or fixing something that contradicts existing docs, update the docs **in the same commit** as the code change. Stale docs are worse than no docs.

Key docs:
- `CLAUDE.md` — build commands, tree-sitter query patterns, language plugin guide
- `VISION.md` — architecture, design principles, what's built vs. planned
- `docs/adding-a-language.md` — how to add a new language plugin

## Git Discipline

- Always check `git status` before committing.
- Keep commits atomic: stage only the files you changed, by explicit path. Use one command to avoid staging races:
  ```bash
  git add "path/to/file1" "path/to/file2" && git commit -m "type(scope): subject"
  ```
- Quote git paths containing brackets or special characters (e.g., `"src/app/[param]/**"`) so the shell doesn't expand them.
- Never use bare `git rebase -i` — it opens an interactive editor the agent cannot control.
- Never amend commits unless explicitly asked.
- **No destructive git actions** (`git stash`, `git checkout --`, `git restore` on working-tree files, `git reset`, `git clean`, `git push --force`) without explicit approval. If uncommitted changes block you, stop and ask — don't discard them.
- Don't commit changes you didn't make. If `git status` shows unfamiliar modifications, leave them unstaged.
