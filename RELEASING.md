# Releasing dsh-deferred-approvals

Maintainer notes for publishing this package to npm and pushing the source to GitHub.
Written from the 0.3.6 release (2026-11-24); the pitfalls at the bottom are real.

## 1. Version + changelog

- Bump `version` in `package.json` (must be greater than the current `npm view <pkg> version`).
- Add a CHANGELOG entry. Keep `CHANGELOG.md` and both README files (`README.md` carries the
  Chinese and English text; `README.en.md` is the standalone English copy) in sync.
- A behaviour change to a default (e.g. `interruptOnDecision` defaulting to `model`) is
  **breaking**: mark the commit `feat!:`, state `BREAKING CHANGE:` in the body, and say in
  the CHANGELOG what an existing profile must set to keep the old behaviour.

## 2. Verify

```sh
node --check index.js && node --check approvals.js && node --check timed.js
node test/run.mjs          # exit code 0 = all pass (51 assertions as of 0.3.6)
npm publish --dry-run --access public
```

`--dry-run` only prints the file list — **it does not validate credentials**.

## 3. Publish to npm

```sh
npm whoami                                    # must print the account name; 401/ENEEDAUTH = bad or missing token
npm publish --access public
sleep 45 && npm view dsh-deferred-approvals version dist-tags --json   # registry needs a few minutes
```

The token lives in `~/.npmrc` as `//registry.npmjs.org/:_authToken=…`. Failures:

- `E401 Unauthorized` (also for `npm whoami`) → token expired; replace it.
- `E404 Not Found - PUT …` → the token is valid but has no publish rights for this package
  (npm answers 404 instead of 403 to avoid leaking package existence).

## 4. Push the source to GitHub

`git push` over HTTPS is unreliable on this machine (connection reset / 40s timeouts to
`github.com:443`). Use the **GitHub REST API (Git Data API)** instead — one commit per
release, four requests:

1. `GET /repos/{owner}/{repo}/git/ref/heads/main` → parent sha
2. `POST /repos/{owner}/{repo}/git/blobs` for every changed file (`encoding: utf-8`,
   normalized to LF)
3. `POST /repos/{owner}/{repo}/git/trees` with `base_tree` = the parent tree
4. `POST /repos/{owner}/{repo}/git/commits` (parents = the old ref) and
   `PATCH /repos/{owner}/{repo}/git/refs/heads/main` (no `force`)

A ready-to-run PowerShell implementation is in
`D:\Workspaces\DSH\docs\上传GitHub与发布npm-操作指南.md` (a machine-local path; it also
explains where the tokens are kept).

## Checklist

- [ ] version bumped, CHANGELOG + README (CN + EN) updated
- [ ] `node test/run.mjs` green, `npm publish --dry-run` file list correct
      (README/CHANGELOG/LICENSE included, no temp files)
- [ ] `npm publish` done and `npm view … version` confirms `latest`
- [ ] GitHub commit via API carries the same content (UTF-8, LF); tag if the release is big
- [ ] no temp clone or `.tmp-*` files left behind

## Pitfalls

1. `Get-Content | Set-Content -NoNewline` collapses a multi-line config file into one line —
   it silently broke `~/.npmrc` and produced `ENEEDAUTH`. Write config files with
   `[System.IO.File]::WriteAllText($p, ($lines -join "`r`n") + "`r`n", UTF8(no BOM))`.
2. `npm publish --dry-run` passing does not mean you can publish.
3. npm 401 vs 404 mean different things (see above).
4. A token on the Desktop may be the good one while `~/.npmrc` still holds a dead one;
   always probe with `npm whoami` before blaming the package.
5. Do not spend more than one attempt on `git push`; switch to the API immediately.
6. Always add `CHANGELOG.md` to `package.json` `files`, otherwise the npm page loses it.
