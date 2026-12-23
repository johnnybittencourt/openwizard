# License and legal notices

OpenWizard is released under the **MIT License** (`LICENSE` at the root of the repository).

- `THIRD_PARTY_NOTICES.md` credits the code adapted from other projects, the fonts and the logos.
- Every build writes `licenses.txt` (`scripts/licenses.mjs`): our license, those notices and the full license text of each npm package in that exact build. It ships inside every distribution, and the app shows it in Settings → About → Open source licenses.

## Rules

1. A dependency needs a permissive license. The build fails on any license that is not in the list of `scripts/licenses.mjs`: no GPL, LGPL or AGPL.
2. Code adapted from another project needs a permissive license and a credit in `THIRD_PARTY_NOTICES.md`. Never copy from a source-available or noncommercial project, not even a few lines.
3. Never use another product's name or logo as ours, or suggest that it endorses us.
