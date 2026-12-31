// Pure catalog data for external MCP connectors (no UI or engine imports).

export const CONNECTOR_CATEGORIES = [
  'Produtividade',
  'Desenvolvimento',
  'Design',
  'Negócios',
  'Comunicação',
] as const

export type ConnectorCategory = (typeof CONNECTOR_CATEGORIES)[number]

/** Valid brand icon keys matching ui/src/brandIcons.ts without importing UI modules. */
export const CONNECTOR_BRANDS = [
  'gmail',
  'jira',
  'atlassian',
  'github',
  'gitlab',
  'notion',
  'slack',
  'googledrive',
  'linear',
  'figma',
  'sentry',
  'stripe',
  'supabase',
  'trello',
  'clickup',
  'canva',
  'vercel',
  'zapier',
  'intercom',
  'miro',
  'dropbox',
  'cloudflare',
  'calendly',
  'hubspot',
  'airtable',
  'todoist',
  'posthog',
  'asana',
  'confluence',
  'discord',
  'obsidian',
  'netlify',
  'render',
  'railway',
  'postman',
  'webflow',
  'wordpress',
  'shopify',
  'microsoft365',
  'datadog',
  'make',
  'typeform',
  'evernote',
  'wix',
] as const

export type BrandId = (typeof CONNECTOR_BRANDS)[number]

export type CatalogConnect =
  | { readonly kind: 'oauth'; readonly url: string }
  | { readonly kind: 'cli'; readonly url: string; readonly cli: 'gh' }
  | { readonly kind: 'local'; readonly url: string }
  /** A local server run by command that signs in by itself (one browser sign-in, kept by the server on this computer). */
  | { readonly kind: 'app'; readonly command: string; readonly args: readonly string[] }
  | { readonly kind: 'manual' }

/** Its texts (description, about, prompts) are in shared/i18n/e5/library.ts, under conn.item.<id>. */
export interface CatalogEntry {
  readonly id: string
  /** The product's own name; the few that translate come from catalogName (ui/src/Connectors.tsx). */
  readonly name: string
  readonly creator: string
  readonly brand?: BrandId
  readonly category: ConnectorCategory
  readonly connect: CatalogConnect
  readonly site?: string
  readonly privacy?: string
  /** Something the service needs from the person or limits; shown before connecting, from conn.item.<id>.note. */
  readonly note?: true
}

export const CONNECTOR_CATALOG: readonly CatalogEntry[] = [
  // --- Signs in by itself (local server run on demand) --------------------------------------------
  {
    id: 'microsoft365',
    name: 'Microsoft 365',
    creator: 'Microsoft',
    brand: 'microsoft365',
    category: 'Produtividade',
    connect: { kind: 'app', command: 'npx', args: ['-y', '@microsoft/workiq', 'mcp'] },
    site: 'https://learn.microsoft.com/microsoft-365/copilot/extensibility/work-iq/cli',
    privacy: 'https://privacy.microsoft.com',
  },

  // --- OAuth (hosted Streamable HTTP MCP) -------------------------------------------------------
  {
    id: 'notion',
    name: 'Notion',
    creator: 'Notion',
    brand: 'notion',
    category: 'Produtividade',
    connect: { kind: 'oauth', url: 'https://mcp.notion.com/mcp' },
    site: 'https://www.notion.so',
    privacy: 'https://www.notion.so/privacy',
  },
  {
    id: 'linear',
    name: 'Linear',
    creator: 'Linear',
    brand: 'linear',
    category: 'Desenvolvimento',
    connect: { kind: 'oauth', url: 'https://mcp.linear.app/mcp' },
    site: 'https://linear.app',
    privacy: 'https://linear.app/privacy',
  },
  {
    id: 'atlassian',
    name: 'Jira e Confluence',
    creator: 'Atlassian',
    brand: 'jira',
    category: 'Produtividade',
    connect: { kind: 'oauth', url: 'https://mcp.atlassian.com/v2/mcp' },
    site: 'https://www.atlassian.com',
    privacy: 'https://www.atlassian.com/legal/privacy-policy',
    note: true,
  },
  {
    id: 'gitlab',
    name: 'GitLab',
    creator: 'GitLab',
    brand: 'gitlab',
    category: 'Desenvolvimento',
    connect: { kind: 'oauth', url: 'https://gitlab.com/api/v4/mcp' },
    site: 'https://about.gitlab.com',
    privacy: 'https://about.gitlab.com/privacy/',
    note: true,
  },
  {
    id: 'sentry',
    name: 'Sentry',
    creator: 'Sentry',
    brand: 'sentry',
    category: 'Desenvolvimento',
    connect: { kind: 'oauth', url: 'https://mcp.sentry.dev/mcp' },
    site: 'https://sentry.io',
    privacy: 'https://sentry.io/privacy/',
  },
  {
    id: 'stripe',
    name: 'Stripe',
    creator: 'Stripe',
    brand: 'stripe',
    category: 'Negócios',
    connect: { kind: 'oauth', url: 'https://mcp.stripe.com' },
    site: 'https://stripe.com',
    privacy: 'https://stripe.com/privacy',
  },
  {
    id: 'supabase',
    name: 'Supabase',
    creator: 'Supabase',
    brand: 'supabase',
    category: 'Desenvolvimento',
    connect: { kind: 'oauth', url: 'https://mcp.supabase.com/mcp' },
    site: 'https://supabase.com',
    privacy: 'https://supabase.com/privacy',
  },
  {
    id: 'trello',
    name: 'Trello',
    creator: 'Atlassian',
    brand: 'trello',
    category: 'Produtividade',
    connect: { kind: 'oauth', url: 'https://mcp.trello.com/v1' },
    site: 'https://trello.com',
    privacy: 'https://www.atlassian.com/legal/privacy-policy',
  },
  {
    id: 'clickup',
    name: 'ClickUp',
    creator: 'ClickUp',
    brand: 'clickup',
    category: 'Produtividade',
    connect: { kind: 'oauth', url: 'https://mcp.clickup.com/mcp' },
    site: 'https://clickup.com',
    privacy: 'https://clickup.com/privacy',
  },
  {
    id: 'canva',
    name: 'Canva',
    creator: 'Canva',
    brand: 'canva',
    category: 'Design',
    connect: { kind: 'oauth', url: 'https://mcp.canva.com/mcp' },
    site: 'https://www.canva.com',
    privacy: 'https://www.canva.com/policies/privacy-policy/',
  },
  {
    id: 'vercel',
    name: 'Vercel',
    creator: 'Vercel',
    brand: 'vercel',
    category: 'Desenvolvimento',
    connect: { kind: 'oauth', url: 'https://mcp.vercel.com' },
    site: 'https://vercel.com',
    privacy: 'https://vercel.com/legal/privacy-policy',
  },
  {
    id: 'zapier',
    name: 'Zapier',
    creator: 'Zapier',
    brand: 'zapier',
    category: 'Produtividade',
    connect: { kind: 'oauth', url: 'https://mcp.zapier.com/api/v1/connect' },
    site: 'https://zapier.com',
    privacy: 'https://zapier.com/privacy',
    note: true,
  },
  {
    id: 'intercom',
    name: 'Intercom',
    creator: 'Intercom',
    brand: 'intercom',
    category: 'Comunicação',
    connect: { kind: 'oauth', url: 'https://mcp.intercom.com/mcp' },
    site: 'https://www.intercom.com',
    privacy: 'https://www.intercom.com/legal/privacy',
    note: true,
  },
  {
    id: 'miro',
    name: 'Miro',
    creator: 'Miro',
    brand: 'miro',
    category: 'Design',
    connect: { kind: 'oauth', url: 'https://mcp.miro.com/' },
    site: 'https://miro.com',
    privacy: 'https://miro.com/legal/privacy-policy/',
  },
  {
    id: 'dropbox',
    name: 'Dropbox',
    creator: 'Dropbox',
    brand: 'dropbox',
    category: 'Produtividade',
    connect: { kind: 'oauth', url: 'https://mcp.dropbox.com/mcp' },
    site: 'https://www.dropbox.com',
    privacy: 'https://www.dropbox.com/privacy',
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    creator: 'Cloudflare',
    brand: 'cloudflare',
    category: 'Desenvolvimento',
    connect: { kind: 'oauth', url: 'https://mcp.cloudflare.com/mcp' },
    site: 'https://www.cloudflare.com',
    privacy: 'https://www.cloudflare.com/privacypolicy/',
    note: true,
  },
  {
    id: 'calendly',
    name: 'Calendly',
    creator: 'Calendly',
    brand: 'calendly',
    category: 'Produtividade',
    connect: { kind: 'oauth', url: 'https://mcp.calendly.com' },
    site: 'https://calendly.com',
    privacy: 'https://calendly.com/privacy',
  },
  {
    id: 'todoist',
    name: 'Todoist',
    creator: 'Doist',
    brand: 'todoist',
    category: 'Produtividade',
    connect: { kind: 'oauth', url: 'https://ai.todoist.net/mcp' },
    site: 'https://todoist.com',
    privacy: 'https://doist.com/privacy',
  },

  // --- CLI (GitHub CLI) -------------------------------------------------------------------------
  {
    id: 'github',
    name: 'GitHub',
    creator: 'GitHub',
    brand: 'github',
    category: 'Desenvolvimento',
    connect: { kind: 'cli', url: 'https://api.githubcopilot.com/mcp/', cli: 'gh' },
    site: 'https://github.com',
    privacy: 'https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement',
  },

  // --- Local HTTP -------------------------------------------------------------------------------
  {
    id: 'figma',
    name: 'Figma',
    creator: 'Figma',
    brand: 'figma',
    category: 'Design',
    connect: {
      kind: 'local',
      url: 'http://127.0.0.1:3845/mcp',
    },
    site: 'https://www.figma.com',
    privacy: 'https://www.figma.com/privacy/',
    note: true,
  },

  // --- OAuth, added later (hosted MCP with dynamic registration) ------------------------------------------------------------------
  {
    id: 'airtable',
    name: 'Airtable',
    creator: 'Airtable',
    brand: 'airtable',
    category: 'Produtividade',
    connect: { kind: 'oauth', url: 'https://mcp.airtable.com/mcp' },
    site: 'https://www.airtable.com',
    privacy: 'https://www.airtable.com/company/privacy',
  },
  {
    id: 'netlify',
    name: 'Netlify',
    creator: 'Netlify',
    brand: 'netlify',
    category: 'Desenvolvimento',
    connect: { kind: 'oauth', url: 'https://netlify-mcp.netlify.app/mcp' },
    site: 'https://www.netlify.com',
    privacy: 'https://www.netlify.com/privacy/',
  },
  {
    id: 'railway',
    name: 'Railway',
    creator: 'Railway',
    brand: 'railway',
    category: 'Desenvolvimento',
    connect: { kind: 'oauth', url: 'https://mcp.railway.com' },
    site: 'https://railway.com',
    privacy: 'https://railway.com/legal/privacy',
  },
  {
    id: 'postman',
    name: 'Postman',
    creator: 'Postman',
    brand: 'postman',
    category: 'Desenvolvimento',
    connect: { kind: 'oauth', url: 'https://mcp.postman.com/mcp' },
    site: 'https://www.postman.com',
    privacy: 'https://www.postman.com/legal/privacy-policy/',
  },
  {
    id: 'webflow',
    name: 'Webflow',
    creator: 'Webflow',
    brand: 'webflow',
    category: 'Design',
    connect: { kind: 'oauth', url: 'https://mcp.webflow.com/mcp' },
    site: 'https://webflow.com',
    privacy: 'https://webflow.com/legal/privacy',
  },
  {
    id: 'wordpress',
    name: 'WordPress',
    creator: 'WordPress',
    brand: 'wordpress',
    category: 'Negócios',
    connect: { kind: 'oauth', url: 'https://public-api.wordpress.com/wpcom/v2/mcp/v1' },
    site: 'https://wordpress.org',
    privacy: 'https://wordpress.org/about/privacy/',
    note: true,
  },
  {
    id: 'monday',
    name: 'monday.com',
    creator: 'monday.com',
    category: 'Produtividade',
    connect: { kind: 'oauth', url: 'https://mcp.monday.com/mcp' },
    site: 'https://monday.com',
    privacy: 'https://monday.com/l/privacy/privacy-policy/',
    note: true,
  },
  {
    id: 'posthog',
    name: 'PostHog',
    creator: 'PostHog',
    brand: 'posthog',
    category: 'Desenvolvimento',
    connect: { kind: 'oauth', url: 'https://mcp.posthog.com/mcp' },
    site: 'https://posthog.com',
    privacy: 'https://posthog.com/privacy',
  },
  {
    id: 'neon',
    name: 'Neon',
    creator: 'Neon',
    category: 'Desenvolvimento',
    connect: { kind: 'oauth', url: 'https://mcp.neon.tech/mcp' },
    site: 'https://neon.com',
    privacy: 'https://www.databricks.com/legal/privacynotice',
  },
  {
    id: 'datadog',
    name: 'Datadog',
    creator: 'Datadog',
    brand: 'datadog',
    category: 'Desenvolvimento',
    connect: { kind: 'oauth', url: 'https://mcp.datadoghq.com/v1/mcp' },
    site: 'https://www.datadoghq.com',
    privacy: 'https://www.datadoghq.com/legal/privacy/',
    note: true,
  },
  {
    id: 'make',
    name: 'Make',
    creator: 'Make',
    brand: 'make',
    category: 'Produtividade',
    connect: { kind: 'oauth', url: 'https://mcp.make.com/v2' },
    site: 'https://www.make.com',
    privacy: 'https://www.make.com/privacy-notice',
  },
  {
    id: 'pipedrive',
    name: 'Pipedrive',
    creator: 'Pipedrive',
    category: 'Negócios',
    connect: { kind: 'oauth', url: 'https://mcp.pipedrive.ai/mcp' },
    site: 'https://www.pipedrive.com',
    privacy: 'https://www.pipedrive.com/en/privacy',
  },
  {
    id: 'typeform',
    name: 'Typeform',
    creator: 'Typeform',
    brand: 'typeform',
    category: 'Negócios',
    connect: { kind: 'oauth', url: 'https://api.typeform.com/mcp' },
    site: 'https://www.typeform.com',
    privacy: 'https://www.typeform.com/legal/privacy-policy/',
  },
  {
    id: 'evernote',
    name: 'Evernote',
    creator: 'Evernote',
    brand: 'evernote',
    category: 'Produtividade',
    connect: { kind: 'oauth', url: 'https://mcp.evernote.com/mcp' },
    site: 'https://evernote.com',
    privacy: 'https://evernote.com/privacy/policy',
  },
  {
    id: 'wix',
    name: 'Wix',
    creator: 'Wix',
    brand: 'wix',
    category: 'Design',
    connect: { kind: 'oauth', url: 'https://mcp.wix.com/mcp' },
    site: 'https://www.wix.com',
    privacy: 'https://www.wix.com/about/privacy',
  },
  {
    id: 'granola',
    name: 'Granola',
    creator: 'Granola',
    category: 'Comunicação',
    connect: { kind: 'oauth', url: 'https://mcp.granola.ai/mcp' },
    site: 'https://www.granola.ai',
    privacy: 'https://docs.granola.ai/help-center/policies/privacy-policy',
  },
  {
    id: 'custom',
    name: 'Personalizado',
    creator: 'OpenWizard',
    category: 'Desenvolvimento',
    connect: { kind: 'manual' },
  },
] as const

const CATALOG_MAP = new Map<string, CatalogEntry>(CONNECTOR_CATALOG.map((e) => [e.id, e]))

export function catalogEntryById(id: string): CatalogEntry | undefined {
  return CATALOG_MAP.get(id)
}

/** Where a connector test stopped: starting the program, the MCP handshake, the account, or listing tools. */
export type ConnectorTestStage = 'spawn' | 'handshake' | 'auth' | 'tools'

export type ConnectorStatus = 'needs_sign_in' | 'error' | 'connected' | 'off'

/** One status for a saved connector, from its sign-in state and its last real check (never green over an error). */
export function connectorStatus(c: {
  enabled: boolean
  auth?: string
  needsSignIn?: boolean
  signedIn?: boolean
  lastTest?: { ok: boolean; error?: string; stage?: ConnectorTestStage }
}): ConnectorStatus {
  const signInAuth = c.auth === 'oauth' || c.auth === 'cli' || c.auth === 'app'
  if (c.needsSignIn || (signInAuth && !c.signedIn)) return 'needs_sign_in'
  const t = c.lastTest
  // Auth failures are cleared by signing in again (needsSignIn above), so they do not keep the row red.
  if (t && !t.ok && t.stage !== 'auth' && t.error !== 'needs_sign_in') return 'error'
  return signInAuth || c.enabled ? 'connected' : 'off'
}
