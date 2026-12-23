import type { APIRoute } from "astro";

import { en } from "../i18n/en";
import { GITHUB_REPOSITORY_URL } from "../lib/site";
import { absoluteUrl } from "../lib/seo";

export const GET: APIRoute = () => {
  const body = `# OpenWizard

> ${en.layout.description}

It works with Claude Code, Codex, Antigravity, OpenCode, Gemini CLI, Cursor, Copilot and Grok, through the person's own accounts.

${Object.values(en.home.features).map((f) => `- ${f.title}: ${f.body}`).join("\n")}

## Links

- [Download](${absoluteUrl("/download")})
- [Help](${absoluteUrl("/help")})
- [Português (Brasil)](${absoluteUrl("/pt-BR")})
- [Source code, MIT License](${GITHUB_REPOSITORY_URL})
- [Privacy](${absoluteUrl("/privacy-policy")})
- [Terms](${absoluteUrl("/terms-of-service")})
- [Security](${absoluteUrl("/security-policy")})
`;
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};
