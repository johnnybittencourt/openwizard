# Third-party notices

What OpenWizard took from other projects. The license of every npm package in the app comes after this page in `licenses.txt`.

## Adapted code

T3 Code, Copyright (c) 2026 T3 Tools Inc., MIT License:

- the Word, Excel and PowerPoint viewer (`ui/src/office/`)
- keys sent to a page without taking the person's keyboard (`desktop/browserCdp.cjs`)
- telling public internet addresses from private ones (`shared/routineNotify.ts`)
- the prompt of the pull request reading guide (`engine/pullGuide.ts`)
- finding the pull requests that a command opened (`shared/pullRequests.ts`)
- parts of the stage drawing (`ui/src/StageArt.tsx`) and of the code block (`ui/src/MarkdownCodeBlock.tsx`)
- splitting Markdown that is still arriving into finished blocks (`shared/chat/markdownStreamBlocks.ts`) and test cases adapted with it (`shared/chat/markdownRenderer.test.ts`, `tests/office.test.ts`)
- the website's layout, legal pages, 404 page, sitemap, and SEO and language helpers (`site/src/`)

opencode, Copyright (c) 2025 opencode, MIT License:

- the document engines of that viewer, which T3 Code had adapted (`ui/src/office/LICENSE.opencode`)

Orca, Copyright (c) 2026 Lovecast Inc., MIT License:

- giving the focus back to the person after each click of an agent (`desktop/browserCdp.cjs`)
- finding the pull requests that a command opened (`shared/pullRequests.ts`)
- leaving code and quotes out when looking for mentions (`shared/chat/mentions.ts`)

The MIT License, for the three projects above:

> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Fonts

- Geist (`ui/public/fonts/`): Copyright (c) 2023 Vercel, in collaboration with basement.studio. SIL Open Font License 1.1, in the file next to the font.
- KaTeX fonts, part of the `katex` package: Copyright (c) 2009-2010 Design Science, Inc., Copyright (c) 2014-2018 Khan Academy. SIL Open Font License 1.1.
- The fonts of the Office viewer, in the `@betteroffice/fonts` packages: SIL Open Font License 1.1, one text per family below.

## Logos

The service logos on the Connectors page (`ui/src/brandIcons.ts`) are from simple-icons 13.21.0, https://simpleicons.org, CC0 1.0 Universal. Each logo is a trademark of its owner and only identifies the service a person connects to.

The logos of the AIs (`ui/src/providerLogos.ts`) come from the icons of the Agent Client Protocol registry, Apache License 2.0, and from T3 Code, MIT License. Each logo is a trademark of its owner, only identifies the AI a person uses, and does not mean that its owner endorses OpenWizard.

## Electron

The desktop app runs on Electron (MIT License) and Chromium. Their licenses ship beside the program in `LICENSE.electron.txt` and `LICENSES.chromium.html`.
