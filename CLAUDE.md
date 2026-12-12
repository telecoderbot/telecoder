# TeleCoder Development Guidelines

## Website and docs (MANDATORY)

**Every change to functionality updates the docs in the same commit.** The docs are the
Markdown pages in `site/src/content/docs/`, built with Astro + Starlight into
telecoder.dev (`cd site && npm run dev` to preview):

- **Commands**: a row in `reference/commands.md`. `npm run build` in `site/` (and the Site
  workflow) fails when a command registered in `src/bot/bot.ts` is missing from that page,
  or the page lists one the bot doesn't register.
- **Features**: `guides/features.md`, plus the guide the feature belongs to.
- **Settings**: `reference/configuration.md`.
- **Links** between pages are relative `.md` paths (`../guides/sharing.md#group-roles`), so
  they work on GitHub too; `site/src/plugins/remark-md-links.mjs` turns them into routes.
  Link files outside `site/` by their full GitHub URL.
- **Contributors**: `about.md` lists everyone with 3+ commits (`git shortlog -sn`) **whose
  GitHub account still exists**; a deleted account is a dead link, so leave it off. The
  credit stays in the git history either way. Verify with
  `curl -o /dev/null -w '%{http_code}' https://github.com/<user>.png` (302 = fine, 404 = gone).

The Site workflow deploys telecoder.dev from `site/` on every push to `main` that touches it.

## Code Style

- TypeScript for all source files
- Functional patterns preferred
- Use existing utilities from `src/utils/` (download, sanitize, file-type)
- Validate external input (URLs, file content) using existing helpers

## Security Checklist

Before committing changes that handle external input:
- [ ] URL validation using `isValidDownloadUrl()` from `src/utils/download.ts` (downloads go through `downloadFileSecure()`)
- [ ] Path sanitization using `sanitizePath()` from `src/utils/sanitize.ts`
- [ ] Error sanitization using `sanitizeError()` before logging (it also redacts bot tokens and API keys; `redactSecrets()` for non-error strings)
- [ ] File content validation using `isValidImageFile()` for images
- [ ] No tokens or secrets in process arguments (download with `downloadFileSecure()`, which uses in-process fetch, not curl)

## Git Workflow

Commit directly to `main`. There's no need for feature branches while one person is working on this project, which is the case for the moment — revisit this if someone else joins.
