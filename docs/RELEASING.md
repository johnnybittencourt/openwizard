# Releasing OpenWizard

Only final versions (`v1.1.0`, `v1.1.1`, `v1.1.3`, ...) reach users. `-alpha` and `-beta` tags stay internal and never trigger a public release. Windows and macOS ship together on the same update channel (`https://downloads.openwizard.site/`): the desktop app reads `latest.yml` on Windows and `latest-mac.yml` on macOS.

## Signed updates

Every installed app only accepts an update signed with a key that you alone hold. Someone who breaks into the download host still cannot push an update to people's computers. The app carries the public half (`desktop/update-keys.json`); the private half is one small file that stays with you. **While `desktop/update-keys.json` is `[]`, installed apps refuse every update.**

### Once, before the first public version

1. Plug in a USB stick (here it is drive `E:`). The key file must not be inside the project folder; the command refuses that.
2. Open a terminal in the project folder and run:
   ```bash
   npm run build
   node scripts/update-signing.mjs create-key "E:/openwizard/update-key.pem"
   ```
   It creates `update-key.pem` on the stick and adds its public half to `desktop/update-keys.json`.
3. Copy `update-key.pem` to a second safe place (another USB stick or your password manager). Never put it in the project, in GitHub, in an e-mail or in a chat.
4. Commit `desktop/update-keys.json`. That file is public, there is no secret in it.

Only versions built **after** step 4 can update themselves. `1.0.19` does not know about signatures and still updates to the first signed version.

### On every release

Nothing extra to remember: step 5 below asks for the key file and signs before uploading. Without the key, nothing is uploaded.

### If something happens to the key

- **Lost, no copy left:** installed apps can no longer update by themselves. Create a new key, publish, and ask people to download the new version from the site. This is why step 3 matters.
- **Someone else may have it, or you want to change it:** run step 2 again with another file name (the file now has two lines) and publish one version signed with the **old** key, because installed apps only know that one. Then delete the old line from `desktop/update-keys.json` and publish the next version signed with the **new** key. Wait a few weeks between the two: someone who skipped the first one cannot update by themselves anymore and has to download from the site. If the key leaked, do both on the same day and ask people to update.

## Release steps

1. **Bump version and tag**: drop the `-alpha.<N>` suffix in `package.json` (e.g. `1.1.0`), commit, then run:
   ```bash
   git tag v1.1.0
   git push origin v1.1.0
   ```
   The workflow refuses a tag that does not match `package.json`.
2. **Wait for CI**: `.github/workflows/release.yml` builds macOS (Apple Silicon + Intel) and Windows, verifies the macOS ad-hoc signature, startup, and zip update, and keeps the build artifacts on the run.
3. **Create the GitHub release**: `gh release create v1.1.0 --verify-tag --title v1.1.0 --notes-file notes.md`. The notes are in English first (`New` / `Improved` / `Fixed`), followed by a collapsible `Português (Brasil)` section with the same notes:
   ```markdown
   ### New
   - ...

   ### Improved
   - ...

   ### Fixed
   - ...

   <details>
   <summary>Português (Brasil)</summary>

   ### Novidades
   - ...

   ### Melhorias
   - ...

   ### Correções
   - ...

   </details>
   ```
   Keep the embedded notes in `shared/releaseNotes.ts` in sync for major releases so users upgrading from older versions (such as `1.0.19`) see the same "What's new" summary on first launch.
4. **Dry run**:
   ```bash
   npm run build && node scripts/release.mjs v1.1.0 --dry-run
   ```
   Downloads the CI artifacts (`gh run download`, requires `gh` to be logged in) into `release/ci-v1.1.0/` and prints the files and `latest*.yml` feeds without uploading. It says `NOT SIGNED` unless you also pass `--key` as in step 5.
5. **Publish to `downloads.openwizard.site`**:
   ```bash
   node scripts/release.mjs v1.1.0 --key "E:/openwizard/update-key.pem"
   ```
   Signs the two feeds on your machine with your key file, checks every file against them, then uploads. Installers, zips, and blockmaps upload first; the two `latest*.yml` feeds upload last. Credentials are read only from `~/openwizard-r2.env`.
6. **Front page**: update the version in the download links of `README.md` and `README.pt-BR.md`, then open each one. They point to the files of step 5, so they only work after it.
7. **Website**: set the same version in `site/package.json`, run `npm run site:build` and put the site online again. Then open the download page of [openwizard.site](https://openwizard.site/download), check the version it shows and try each button. Without this step the site keeps offering the previous version.

## The website

`site/` is a static site (`npm run site:build` writes `site/dist/`). Its download buttons and the version on the download page come from `version` in `site/package.json`, and nothing changes them after the build. So every release ends with the site: step 7 above. It must come after step 5, because the buttons point to the files of that step.

The first time, upload the film too (next section) before the site goes live.

## The film on the front page

Neither video is committed. The website has the whole film; the GitHub page has the 23 second video:

1. **The website** plays the film inside the page, from the download host. Upload it to the bucket as `openwizard-film.mp4`, with the content type `video/mp4`.
2. **Both READMEs** link their poster to the short video, a file of the `v1.1.0` GitHub release that is under 10 MB:
   ```bash
   gh release upload v1.1.0 openwizard-short.mp4 --clobber
   ```

Then check what the texts say about it:

| Written in | Length | Size | Poster |
|---|---|---|---|
| `README.md` and `README.pt-BR.md` | the poster's `alt` and the caption under it | the caption | `docs/images/film-poster.jpg` |
| `site/src/i18n/en.ts` and `pt-BR.ts` | `filmLabel` and `filmCaption` | not shown | `site/src/assets/film-poster.webp` |

### A player in the README

GitHub offers the link of the poster as a download. It does not play a repository or release file inside a page. To have a player in the README:

1. Use the same `openwizard-short.mp4` (at most 10 MB, H.264). GitHub's limit for videos depends on the plan of the account that owns the repository: 10 MB on the free plan, 100 MB on a paid one.
2. On github.com, open `README.md`, choose **Edit** and drag the copy into the text. GitHub uploads it and writes an address that starts with `https://github.com/user-attachments/assets/`. If the editor does not accept the file, drag it into a comment box on an issue of the public repository and copy the address from there.
3. Leave that address alone on its line, with an empty line before and after, in place of the poster's `<p>`. Remove the small caption under the poster too: it says that the click downloads the video. Repeat in `README.pt-BR.md` with the same address, look at the preview and commit.

If the player does not appear, keep the poster and its caption.

## Test builds

To run a test build without tagging, trigger **Run workflow** on `release` (`workflow_dispatch`). Artifacts stay on the workflow run and are never published by `scripts/release.mjs`, which only accepts final `vX.Y.Z` tags.

## Before the repository becomes public

Run `node scripts/privacy-scan.mjs --all` over the exact history that will be published. Deleting a file from the current tree does not take it out of the history: publish only a history the scan finds clean.
