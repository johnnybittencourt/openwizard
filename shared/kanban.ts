// The Kanban card format, shared by the Board tab and the agent tools. A card is one note, `kanban/<id>.md`: frontmatter holds the
// fields, the body is the description. The note's mtime is the updated time.
import { isWorker } from "./threadState.js";
import type { ConversationEntry, StateView } from "./views.js";

export const BOARD_FOLDER = "kanban";
export const COLUMNS = [
  { status: "backlog", label: "Backlog" },
  { status: "doing", label: "Doing" },
  { status: "review", label: "Review" },
  { status: "done", label: "Done" },
] as const;
export type CardStatus = (typeof COLUMNS)[number]["status"];

export interface Card {
  readonly path: string;
  readonly title: string;
  readonly status: CardStatus;
  readonly assignee: string;
  readonly threadId: string;
  readonly done?: string | undefined;
  readonly order: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Vault-relative paths of the card's images (attachments/...). */
  readonly images: ReadonlyArray<string>;
  /** The hash this card was listed with: what a save is checked against. */
  readonly hash: string;
}

/**
 * Under the board folder, in any spelling (a case-insensitive disk keeps an existing "Kanban/"). The folder alone
 * does not make a note a card: `cardFromNote` decides, so a user's own note there is left alone.
 */
export const isCardPath = (path: string): boolean =>
  path.toLowerCase().startsWith(`${BOARD_FOLDER}/`);

const isStatus = (v: unknown): v is CardStatus => COLUMNS.some((c) => c.status === v);
const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
const num = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

export function cardFromNote(note: {
  readonly path: string;
  readonly title: string;
  readonly mtime: number;
  readonly hash?: string | undefined;
  readonly frontmatter?: Record<string, unknown> | undefined;
}): Card | null {
  const fm = note.frontmatter ?? {};
  // A card is a note the board wrote: under kanban/ with the status and created fields every card has. Any other
  // note in that folder is the user's own: it stays in Notes and Graph, and the board never rewrites it.
  if (!isCardPath(note.path) || !isStatus(fm.status) || !Number.isFinite(fm.created)) return null;
  const done = str(fm.done).trim();
  return {
    path: note.path,
    title: note.title,
    status: fm.status,
    assignee: str(fm.assignee).trim(),
    threadId: str(fm.thread).trim(),
    ...(done ? { done } : {}),
    order: num(fm.order, 0),
    createdAt: num(fm.created, note.mtime),
    updatedAt: note.mtime,
    images: Array.isArray(fm.images)
      ? fm.images.filter((p): p is string => typeof p === "string" && p.startsWith("attachments/"))
      : [],
    hash: note.hash ?? "",
  };
}

export interface CardFields {
  readonly title: string;
  readonly status: CardStatus;
  readonly assignee: string;
  readonly threadId: string;
  readonly done?: string | undefined;
  readonly order: number;
  readonly createdAt: number;
  readonly images?: ReadonlyArray<string> | undefined;
}

/** The card id: its file name without .md. */
export const cardIdOf = (path: string): string => path.slice(BOARD_FOLDER.length + 1, -3);
/** Short stable 4-hex-char id derived from the card's immutable path. */
export function cardShortId(path: string): string {
  let h = 2166136261;
  for (let i = 0; i < path.length; i++) {
    h ^= path.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `#${((h >>> 0) % 0x10000).toString(16).padStart(4, "0")}`;
}
/** A task row returned by GET /api/brain/tasks across every project scope + 'geral'. */
export interface BrainTask {
  readonly scope: string;
  readonly projectName: string | null;
  readonly path: string;
  readonly id: string;
  readonly title: string;
  readonly status: CardStatus;
  readonly assignee: string;
  readonly threadId: string;
  readonly done: string;
  readonly order?: number;
  readonly createdAt: number;
  readonly mtime: number;
}
/** The note path of a card id; undefined when the id could not be a card file name. */
export const cardPathOf = (id: string): string | undefined =>
  /^[\w-]{1,80}$/.test(id) ? `${BOARD_FOLDER}/${id}.md` : undefined;

const quote = (s: string) => JSON.stringify(s.replace(/[\r\n]+/g, " "));

/** The note text for a card: frontmatter, then the description. */
export function serializeCard(fields: CardFields, description: string): string {
  const done = fields.done?.trim();
  const lines = [
    "---",
    `title: ${quote(fields.title.trim())}`,
    `status: ${fields.status}`,
    ...(fields.assignee.trim() ? [`assignee: ${quote(fields.assignee.trim())}`] : []),
    ...(fields.threadId ? [`thread: ${quote(fields.threadId)}`] : []),
    ...(done ? [`done: ${quote(done)}`] : []),
    `order: ${fields.order}`,
    `created: ${fields.createdAt}`,
    ...(fields.images?.length
      ? [`images: [${fields.images.map((p) => quote(p)).join(", ")}]`]
      : []),
    "---",
  ];
  return `${lines.join("\n")}\n${description.replace(/^\s*\n/, "")}`;
}

/**
 * Cards of one column: by order. Two cards can end up with the same order (two quick drops at
 * the end of a column), so ties are settled by what never changes, creation time then path;
 * settling them by last edit made tied cards swap places whenever one was edited.
 */
function sortCards(cards: ReadonlyArray<Card>): Card[] {
  return [...cards].sort(
    (a, b) =>
      a.order - b.order ||
      a.createdAt - b.createdAt ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
}

export function groupByStatus(cards: ReadonlyArray<Card>): Record<CardStatus, Card[]> {
  const groups: Record<CardStatus, Card[]> = { backlog: [], doing: [], review: [], done: [] };
  for (const card of sortCards(cards)) groups[card.status].push(card);
  return groups;
}

/**
 * The order value for dropping `moving` into `status` before the card `beforePath` (null: at the end).
 * Orders are fractions between the neighbours, so only the moved card is rewritten.
 */
export function orderForDrop(
  cards: ReadonlyArray<Card>,
  moving: string,
  status: CardStatus,
  beforePath: string | null,
): number {
  const column = groupByStatus(cards)[status].filter((c) => c.path !== moving);
  const at = beforePath === null ? -1 : column.findIndex((c) => c.path === beforePath);
  if (at === -1) return (column.at(-1)?.order ?? 0) + 1;
  const next = column[at]!.order;
  const prev = column[at - 1]?.order;
  return prev === undefined ? next - 1 : (prev + next) / 2;
}

/** A fresh card path; the id never collides in practice and never needs the title. */
export function newCardPath(now = Date.now(), random = Math.random()): string {
  return `${BOARD_FOLDER}/card-${now.toString(36)}-${Math.floor(random * 36 ** 4)
    .toString(36)
    .padStart(4, "0")}.md`;
}

/** The text of a card moved to `status` at `order`, built from the note as it is now; null when it is not a card. */
export function movedCardText(
  note: Parameters<typeof cardFromNote>[0] & { readonly content: string },
  status: CardStatus,
  order: number,
): string | null {
  const card = cardFromNote(note);
  return card === null
    ? null
    : serializeCard({ ...card, status, order }, descriptionOf(note.content));
}

/** Splits note text into its frontmatter-free description. */
export function descriptionOf(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
}

/** How the chat linked to a card is, with the tasks it handed out. `at`: since when (working, stuck) or until when (resting). */
export interface CardLive {
  readonly state?: "waiting" | "failed" | "stuck" | "stopped" | "resting" | "queued" | "working" | "ready";
  readonly at?: number;
  readonly sameFile?: NonNullable<ConversationEntry["sameFile"]>;
}
type Lives = Readonly<Record<string, CardLive>>;

/** The live state of each linked chat, read from the list of chats the app already keeps. A chat that is gone has none. */
export function chatLives(
  threadIds: Iterable<string>,
  s: Pick<StateView, "conversations" | "agents" | "providers">,
  now: number,
): Record<string, CardLive> {
  const byId = new Map(s.conversations.map((c) => [c.id, c]));
  const tasks = new Map<string, ConversationEntry[]>();
  for (const c of s.conversations) {
    if (c.archived || !isWorker(c)) continue;
    const of = (JSON.parse(c.channel!) as { worker_of: string }).worker_of;
    tasks.set(of, [...(tasks.get(of) ?? []), c]);
  }
  const out: Record<string, CardLive> = {};
  for (const id of new Set(threadIds)) {
    const own = byId.get(id);
    if (!own) continue;
    if (own.archived) {
      out[id] = {};
      continue;
    }
    const all = new Set([own]); // a Set also visits what is added on the way
    for (const c of all) for (const x of tasks.get(c.id) ?? []) all.add(x);
    out[id] = { ...stateOf(own, [...all], s, now), ...(own.sameFile && { sameFile: own.sameFile }) };
  }
  return out;
}

function stateOf(
  own: ConversationEntry,
  all: readonly ConversationEntry[],
  s: Pick<StateView, "agents" | "providers">,
  now: number,
): CardLive {
  if (all.some((c) => c.pendingAttention > 0)) return { state: "waiting" };
  const busy = all.filter((c) => c.activeTurn);
  if (busy.length) {
    const quiet = busy.map((c) => c.activeTurn!.quietSince);
    if (quiet.every((q) => q != null)) return { state: "stuck", at: Math.max(...quiet) };
    const since = busy.flatMap((c) => c.turnStartedAt ?? []);
    return { state: "working", ...(since.length && { at: Math.min(...since) }) };
  }
  // Only a chat a limit stopped is resting; one that finished before it is not.
  const held = all.filter((c) => c.queued > 0 || (c === own && c.lastTurn === "failed"));
  const until = held.flatMap((c) => {
    const agent = s.agents.find((a) => a.id === c.agentId);
    const account = c.accountId ?? agent?.accountId ?? null;
    return (s.providers.find((p) => p.id === (c.provider ?? agent?.provider))?.rests ?? [])
      .filter((r) => r.until > now && (r.accountId ?? null) === account && ["limit", "billing", "rate"].includes(r.reason))
      .map((r) => r.until);
  });
  if (until.length) return { state: "resting", at: Math.min(...until) };
  if (held.some((c) => c.queued > 0)) return { state: "queued" };
  if (own.lastTurn) return { state: own.lastTurn };
  return own.previewAuthor === "agent" ? { state: "ready" } : {};
}

/** What of it a card in this column says: a finished one no longer waits for a review, one not started delivered nothing. */
export function shownLive(status: CardStatus, live: CardLive | undefined): CardLive {
  if (!live) return {};
  if (status === "done") return live.state === "waiting" || live.state === "working" ? { state: live.state, ...(live.at && { at: live.at }) } : {};
  if (status !== "backlog" || live.state !== "ready") return live;
  return live.sameFile ? { sameFile: live.sameFile } : {};
}

const NEEDS: ReadonlyArray<CardLive["state"]> = ["waiting", "failed", "stuck", "stopped"];
/** A column's cards as shown: those that need the person first, the rest by their order; finished ones newest first. */
export function columnView<T extends Card>(sorted: ReadonlyArray<T>, status: CardStatus, lives: Lives): T[] {
  if (status === "done") return [...sorted].reverse();
  const rank = (c: T) => {
    const live = lives[c.threadId];
    const at = NEEDS.indexOf(live?.state);
    return at >= 0 ? at : live?.sameFile ? NEEDS.length : NEEDS.length + 1;
  };
  return [...sorted].sort((a, b) => rank(a) - rank(b));
}

/** The card a drop goes before in the saved order, for one let go above `before` on screen: finished ones are shown upside down. */
export function dropBefore(shown: ReadonlyArray<Card>, status: CardStatus, moving: string, before: string | null): string | null {
  if (status !== "done" || before === null) return before;
  const rest = shown.filter((c) => c.path !== moving);
  return rest[rest.findIndex((c) => c.path === before) - 1]?.path ?? null;
}
