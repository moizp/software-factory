import { GitFacts, compactTouches, NoticeEntry, NoticeLane, NoticeMessage, NoticeState, RUN_ID, STALE_AFTER_MINUTES, Flag, conflictsFor, entryProblem, minutesSince, parseEntry, parseMessage, reconcile, renderBoard, renderEntry, renderMessage, trustedAuthor } from './board';

/**
 * What an agent does with the notice board: join (and keep updating its row), leave, say something to another run,
 * read what was said to it, and sweep. The GitHub calls are behind `BoardApi` so all of this is tested without a network.
 */

export interface BoardComment { id: number; body: string; author: string }

export interface BoardApi {
  /** The board issue: found by its label, or created (and locked to collaborators) the first time. */
  boardIssue(): { number: number; author: string };
  listComments(issue: number): BoardComment[];
  postComment(issue: number, body: string): number;
  editComment(id: number, body: string): void;
  deleteComment(id: number): void;
  setBody(issue: number, body: string): void;
  /** Permission of a GitHub login on this repository: admin, maintain, write, triage, read or none. */
  permission(login: string): string;
  /** Undefined when GitHub could not say (a rate limit, a network error): that is no evidence either way. */
  branchFact(branch: string): GitFacts['branch'] | undefined;
  prFact(pr: number | undefined, branch: string | undefined): GitFacts['pr'] | undefined;
  /** The files the branch changes against the default branch. Undefined when GitHub could not say. */
  branchFiles?(branch: string): string[] | undefined;
}

export interface Board {
  issue: number;
  entries: Array<{ entry: NoticeEntry; commentId: number }>;
  messages: Array<{ message: NoticeMessage; commentId: number }>;
  /** Comments that looked like board comments but were written by someone who is not believed. */
  ignored: number;
}

/** Whether a comment's author is believed, remembered per login so a long thread costs one lookup per person. */
function trustCheck(api: BoardApi, boardAuthor: string): (login: string) => boolean {
  const known = new Map<string, boolean>();
  return login => {
    if (!known.has(login)) known.set(login, trustedAuthor(login, boardAuthor, l => api.permission(l)));
    return known.get(login)!;
  };
}

/** The board as it stands: every believed entry and message. A comment from anyone else is ignored, whatever its marker says. */
export function readBoard(api: BoardApi): Board {
  const { number: issue, author: boardAuthor } = api.boardIssue();
  const trusted = trustCheck(api, boardAuthor);
  const board: Board = { issue, entries: [], messages: [], ignored: 0 };
  for (const c of api.listComments(issue)) {
    const entry = parseEntry(c.body);
    const message = entry ? null : parseMessage(c.body);
    if (!entry && !message) continue;
    if (!trusted(c.author)) { board.ignored++; continue; }
    if (entry) board.entries.push({ entry, commentId: c.id });
    else if (message) board.messages.push({ message, commentId: c.id });
  }
  return board;
}

export interface JoinFields {
  lane?: NoticeLane;
  state?: NoticeState;
  task?: number;
  branch?: string;
  pr?: number;
  phase?: string;
  waitingOn?: string;
  touches?: string[];
  summary?: string;
}

export interface JoinResult {
  commentId: number;
  entry: NoticeEntry;
  created: boolean;
  /** Other runs on the same files or the same task, for the agent to read before it goes on. */
  conflicts: Array<{ run: string; paths: string[] }>;
  sameTask: string[];
  /** What the tidy-up before a new row removed. Absent for an update, and when the tidy-up could not run. */
  swept?: SweepReport;
}

/**
 * Puts the run on the board, or updates its row: what is given changes, what is not stays as it was, and the beat is now.
 * Updating is a heartbeat. `waitingOn: ''` clears what the run was waiting on.
 *
 * A new row starts with a sweep, so the heads-up below is about runs that are really there, not ghosts of runs that died.
 * A heartbeat does not sweep (every agent would then look up every row every few minutes). A sweep that cannot run, for
 * any reason, does not stop the join.
 */
export function join(api: BoardApi, run: string, fields: JoinFields, now: Date): JoinResult {
  if (!RUN_ID.test(run)) throw new Error(`"${run}" is not a run id`);
  let board = readBoard(api);
  let swept: SweepReport | undefined;
  if (!board.entries.some(e => e.entry.run === run)) {
    try { swept = sweep(api, now); board = readBoard(api); } catch { /* the join goes on without the tidy-up */ }
  }
  const mine = board.entries.filter(e => e.entry.run === run);
  const previous = mine.length ? mine[mine.length - 1] : null;
  const base: NoticeEntry = previous?.entry ?? { run, lane: 'local', state: 'working', touches: [], summary: '', beat: now };
  const entry: NoticeEntry = {
    ...base, run, beat: now,
    ...(fields.lane ? { lane: fields.lane } : {}), ...(fields.state ? { state: fields.state } : {}),
    ...(fields.task !== undefined ? { task: fields.task } : {}), ...(fields.branch !== undefined ? { branch: fields.branch || undefined } : {}),
    ...(fields.pr !== undefined ? { pr: fields.pr } : {}), ...(fields.phase !== undefined ? { phase: fields.phase || undefined } : {}),
    ...(fields.waitingOn !== undefined ? { waitingOn: fields.waitingOn || undefined } : {}),
    ...(fields.touches ? { touches: fields.touches } : {}), ...(fields.summary !== undefined ? { summary: fields.summary } : {})
  };
  const problem = entryProblem(entry);
  if (problem) throw new Error(problem);
  const body = renderEntry(entry);
  let commentId: number;
  if (previous) { commentId = previous.commentId; api.editComment(commentId, body); }
  else commentId = api.postComment(board.issue, body);
  // a second row for the same run (a retried post) is removed, so the run has one
  for (const extra of mine.slice(0, -1)) api.deleteComment(extra.commentId);
  const others = board.entries.filter(e => e.entry.run !== run).map(e => e.entry);
  return {
    commentId, entry, created: !previous,
    conflicts: conflictsFor(run, entry.touches, others),
    sameTask: entry.task === undefined ? [] : others.filter(o => o.task === entry.task).map(o => o.run),
    ...(swept ? { swept } : {})
  };
}

/** Takes the run off the board (every row it has). Returns how many were removed. */
export function leave(api: BoardApi, run: string): number {
  const board = readBoard(api);
  const mine = board.entries.filter(e => e.entry.run === run);
  for (const m of mine) api.deleteComment(m.commentId);
  return mine.length;
}

/**
 * Where a message for a run goes: on its pull request if its row names one, else on its task issue, else on the board
 * issue. It lands next to the work, where the people reviewing it see it too, and the run reads its own.
 */
export function mailboxOf(entry: NoticeEntry, boardIssue: number): number {
  return entry.pr ?? entry.task ?? boardIssue;
}

/**
 * Posts a message to a run that is on the board. A message to a run that is not there would never be read, so it is
 * refused. Returns the issue or pull request it was posted on.
 */
export function say(api: BoardApi, from: string, to: string, text: string, now: Date): { issue: number; commentId: number } {
  const message: NoticeMessage = { to, from, at: now, text };
  const body = renderMessage(message);
  const board = readBoard(api);
  const target = board.entries.filter(e => e.entry.run === to).pop();
  if (!target) throw new Error(`nobody with run id ${to} is on the board`);
  const issue = mailboxOf(target.entry, board.issue);
  return { issue, commentId: api.postComment(issue, body) };
}

export interface Mail { message: NoticeMessage; commentId: number }

/**
 * The messages for a run, oldest first, from the board issue and from its own pull request and task issue, each read only
 * if its author is believed. A message is for the run it is addressed to and nobody else, wherever it was posted.
 */
export function readMail(api: BoardApi, run: string): Mail[] {
  const board = readBoard(api);
  const mine = board.entries.filter(e => e.entry.run === run).pop()?.entry;
  const trusted = trustCheck(api, api.boardIssue().author);
  const mail: Mail[] = board.messages.filter(m => m.message.to === run).map(m => ({ message: m.message, commentId: m.commentId }));
  for (const issue of [...new Set([mine?.pr, mine?.task].filter((n): n is number => n !== undefined))]) {
    for (const c of api.listComments(issue)) {
      const message = parseMessage(c.body);
      if (message && message.to === run && trusted(c.author) && !mail.some(m => m.commentId === c.id)) mail.push({ message, commentId: c.id });
    }
  }
  return mail.sort((a, b) => a.message.at.getTime() - b.message.at.getTime());
}

/** What was said to this run, oldest first. With `ack` the messages are deleted once read: they are done. */
export function inbox(api: BoardApi, run: string, ack: boolean): NoticeMessage[] {
  const mail = readMail(api, run);
  if (ack) for (const m of mail) api.deleteComment(m.commentId);
  return mail.map(m => m.message);
}

export interface SweepReport { removed: Array<{ run: string; reason: string }>; flags: Flag[]; messagesRemoved: number; live: number; ignored: number; touchesRefreshed: number }

/**
 * Checks every row against its branch and pull request, removes what git says is over, deletes messages that are old or
 * addressed to a run that is gone, and rewrites the issue body as a snapshot. Git wins; a fact GitHub could not give is
 * no evidence, so nothing is removed on a failed lookup alone.
 *
 * It also brings each live row's `touches` up to what its branch really changes: the files an agent claimed, plus the files
 * git shows, folded into folders when there are too many. The beat is not touched: only the agent says it is alive.
 */
export function sweep(api: BoardApi, now: Date, staleAfter: number = STALE_AFTER_MINUTES, messageMaxHours = 24): SweepReport {
  const board = readBoard(api);
  const facts: Record<string, GitFacts> = {};
  for (const { entry } of board.entries) {
    const f: GitFacts = {};
    if (entry.branch) {
      const b = api.branchFact(entry.branch);
      if (b) f.branch = b;
      if (b?.exists && api.branchFiles) { const files = api.branchFiles(entry.branch); if (files) f.files = files; }
    }
    if (entry.pr !== undefined || entry.branch) { const p = api.prFact(entry.pr, entry.branch); if (p) f.pr = p; }
    facts[entry.run] = f;
  }
  // what git shows is folded into each row's claim before the rows are compared with each other
  const refreshed = new Map<number, NoticeEntry>();
  const entries = board.entries.map(({ entry, commentId }) => {
    const actual = facts[entry.run]?.files;
    if (!actual || actual.length === 0) return entry;
    const touches = compactTouches([...entry.touches, ...actual]);
    if (touches.length === entry.touches.length && touches.every((t, i) => t === entry.touches[i])) return entry;
    const next = { ...entry, touches };
    refreshed.set(commentId, next);
    return next;
  });
  const result = reconcile(entries, facts, now, staleAfter);
  const removedRuns = new Set(result.remove.map(r => r.run));
  let touchesRefreshed = 0;
  for (const [commentId, entry] of refreshed) {
    if (removedRuns.has(entry.run)) continue;
    try { api.editComment(commentId, renderEntry(entry)); touchesRefreshed++; } catch { /* the row keeps what it had */ }
  }
  for (const e of board.entries) if (removedRuns.has(e.entry.run)) api.deleteComment(e.commentId);
  const liveRuns = new Set(result.live.map(e => e.run));
  let messagesRemoved = 0;
  for (const m of board.messages) {
    const old = minutesSince(m.message.at, now) > messageMaxHours * 60;
    if (old || !liveRuns.has(m.message.to)) { api.deleteComment(m.commentId); messagesRemoved++; }
  }
  api.setBody(board.issue, renderBoard(result.live, result.flags, now));
  return { removed: result.remove, flags: result.flags, messagesRemoved, live: result.live.length, ignored: board.ignored, touchesRefreshed };
}
