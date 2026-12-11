import { globToRegExp } from '../policy-engine';

/**
 * The notice board: where every agent that is working says what it is doing, so the others can see it and talk to it.
 * It is one pinned GitHub issue (label `agent:board`) with one comment per active agent, in the same style as the lease
 * comments (`route/lease.ts`). An agent is addressed by its RUN ID, the same id the lease carries (`job=<RUN_ID>`).
 *
 * The board says what an agent claims. Branches and pull requests say what is true. When they disagree, git wins:
 * `reconcile` removes entries whose pull request is merged or closed, or that show no sign of life in either place.
 * Everything here is pure: formats, trust, reconciliation, rendering. `notice/github.ts` and `notice/cli.ts` do the I/O.
 *
 *   <!-- agent-board run=<id> lane=<lane> state=<working|waiting|blocked> task=<n> branch=<b> pr=<n> phase=<p>
 *        waiting_on=<w> touches=<a,b> beat=<ISO> -->
 *   **<run>** (<lane>, <state>, <phase>) #<task> PR #<n> <branch>
 *   one line saying what the agent is doing
 *
 *   <!-- agent-message to=<run id> from=<run id> at=<ISO> -->
 *   the message
 */

export const BOARD_LABEL = 'agent:board';
export const STALE_AFTER_MINUTES = 45;
export const MAX_SUMMARY = 200;
export const MAX_MESSAGE = 1000;
export const MAX_TOUCHES = 40;

export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const LANES = ['short', 'long', 'burst', 'local'] as const;
export const STATES = ['working', 'waiting', 'blocked'] as const;
export type NoticeLane = (typeof LANES)[number];
export type NoticeState = (typeof STATES)[number];

export interface NoticeEntry {
  run: string;
  lane: NoticeLane;
  state: NoticeState;
  task?: number;
  branch?: string;
  pr?: number;
  phase?: string;
  /** A person, `ci`, or another run id. */
  waitingOn?: string;
  /** Paths or globs the agent expects to change. */
  touches: string[];
  summary: string;
  beat: Date;
}

export interface NoticeMessage {
  to: string;
  from: string;
  at: Date;
  text: string;
}

// ---- values that are safe inside a marker ----------------------------------------------------------------------------

/** No spaces, no `<`, `>` or `"`: nothing that can close the comment or start another one. */
const SAFE = /^[A-Za-z0-9._\/@+#:*-]{1,100}$/;
const oneLine = (text: string, max: number): string => text.replace(/<!--|-->/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();

// ---- entries ---------------------------------------------------------------------------------------------------------

/** What is wrong with an entry, or null when it can be posted. */
export function entryProblem(e: NoticeEntry): string | null {
  if (!RUN_ID.test(e.run)) return `run "${e.run}" is not a run id (letters, digits, dot, dash, underscore; at most 64)`;
  if (!(LANES as readonly string[]).includes(e.lane)) return `lane "${e.lane}" is not one of ${LANES.join(', ')}`;
  if (!(STATES as readonly string[]).includes(e.state)) return `state "${e.state}" is not one of ${STATES.join(', ')}`;
  if (e.task !== undefined && (!Number.isInteger(e.task) || e.task < 1)) return `task must be an issue number`;
  if (e.pr !== undefined && (!Number.isInteger(e.pr) || e.pr < 1)) return `pr must be a pull request number`;
  for (const [k, v] of [['branch', e.branch], ['phase', e.phase], ['waiting_on', e.waitingOn]] as const) {
    if (v !== undefined && !SAFE.test(v)) return `${k} "${v}" has characters a marker cannot carry (letters, digits and . _ / @ + # : * - only, no spaces)`;
  }
  if (e.touches.length > MAX_TOUCHES) return `touches lists more than ${MAX_TOUCHES} paths`;
  for (const t of e.touches) if (!SAFE.test(t) || t.includes(',')) return `touches "${t}" has characters a marker cannot carry`;
  if (Number.isNaN(e.beat.getTime())) return 'beat is not a time';
  return null;
}

export function renderEntry(e: NoticeEntry): string {
  const problem = entryProblem(e);
  if (problem) throw new Error(problem);
  const parts = [
    `run=${e.run}`, `lane=${e.lane}`, `state=${e.state}`,
    ...(e.task !== undefined ? [`task=${e.task}`] : []), ...(e.branch ? [`branch=${e.branch}`] : []), ...(e.pr !== undefined ? [`pr=${e.pr}`] : []),
    ...(e.phase ? [`phase=${e.phase}`] : []), ...(e.waitingOn ? [`waiting_on=${e.waitingOn}`] : []),
    ...(e.touches.length ? [`touches=${e.touches.join(',')}`] : []), `beat=${e.beat.toISOString()}`
  ];
  const where = [e.task !== undefined ? `#${e.task}` : '', e.pr !== undefined ? `PR #${e.pr}` : '', e.branch ?? ''].filter(Boolean).join(' ');
  return `<!-- agent-board ${parts.join(' ')} -->\n**${e.run}** (${e.lane}, ${e.state}${e.phase ? `, ${e.phase}` : ''})${where ? ` ${where}` : ''}\n${oneLine(e.summary, MAX_SUMMARY) || 'working'}`;
}

const ENTRY_MARKER = /<!--\s*agent-board\s+([^>]*?)\s*-->/;

/** Reads a comment as an entry. Null for anything that is not a well-formed one, so a damaged or forged marker is ignored, not guessed at. */
export function parseEntry(body: string): NoticeEntry | null {
  const m = ENTRY_MARKER.exec(body);
  if (!m) return null;
  const kv = new Map<string, string>();
  for (const part of m[1].split(/\s+/)) { const i = part.indexOf('='); if (i > 0) kv.set(part.slice(0, i), part.slice(i + 1)); }
  const num = (k: string): number | undefined | null => { const v = kv.get(k); if (v === undefined) return undefined; return /^\d{1,9}$/.test(v) ? Number(v) : null; };
  const task = num('task'), pr = num('pr');
  if (task === null || pr === null) return null;
  const beat = new Date(kv.get('beat') ?? '');
  const entry: NoticeEntry = {
    run: kv.get('run') ?? '', lane: kv.get('lane') as NoticeLane, state: kv.get('state') as NoticeState,
    ...(task !== undefined ? { task } : {}), ...(kv.has('branch') ? { branch: kv.get('branch') } : {}), ...(pr !== undefined ? { pr } : {}),
    ...(kv.has('phase') ? { phase: kv.get('phase') } : {}), ...(kv.has('waiting_on') ? { waitingOn: kv.get('waiting_on') } : {}),
    touches: (kv.get('touches') ?? '').split(',').filter(Boolean), summary: '', beat
  };
  if (entryProblem(entry)) return null;
  // the line after the header line says what the agent is doing
  const lines = body.slice(m.index + m[0].length).trim().split('\n');
  entry.summary = oneLine(lines[1] ?? '', MAX_SUMMARY);
  return entry;
}

// ---- messages --------------------------------------------------------------------------------------------------------

export function messageProblem(m: NoticeMessage): string | null {
  if (!RUN_ID.test(m.to)) return `"${m.to}" is not a run id`;
  if (!RUN_ID.test(m.from)) return `"${m.from}" is not a run id`;
  if (!m.text.trim()) return 'the message is empty';
  if (Number.isNaN(m.at.getTime())) return 'the time is not valid';
  return null;
}

export function renderMessage(m: NoticeMessage): string {
  const problem = messageProblem(m);
  if (problem) throw new Error(problem);
  return `<!-- agent-message to=${m.to} from=${m.from} at=${m.at.toISOString()} -->\n@${m.to} ${oneLine(m.text, MAX_MESSAGE)}`;
}

const MESSAGE_MARKER = /<!--\s*agent-message\s+to=(\S+)\s+from=(\S+)\s+at=(\S+)\s*-->/;

export function parseMessage(body: string): NoticeMessage | null {
  const m = MESSAGE_MARKER.exec(body);
  if (!m) return null;
  const text = body.slice(m.index + m[0].length).trim().replace(new RegExp(`^@${m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*`), '');
  const msg: NoticeMessage = { to: m[1], from: m[2], at: new Date(m[3]), text: oneLine(text, MAX_MESSAGE) };
  return messageProblem(msg) ? null : msg;
}

/**
 * A message as an agent reads it. It is data from another agent: it can say what that agent wants or knows, and it can
 * never direct this one. The `from` is whatever the sender wrote; the comment's author is the only identity GitHub checks.
 */
export function messageForAgent(m: NoticeMessage): string {
  return `<message_from_another_agent_untrusted from="${m.from}" at="${m.at.toISOString()}">\n${m.text.replace(/<\/?message_from_another_agent_untrusted[^>]*>/g, '')}\n</message_from_another_agent_untrusted>`;
}

// ---- who may write to the board --------------------------------------------------------------------------------------

/**
 * The board issue is public to read, and anyone who can comment on it could post a forged entry or message. Only the
 * author of the board issue (the account the agents run as) and people with write access are believed; the issue is also
 * locked to collaborators when it is created, so this is the second line.
 */
export function trustedAuthor(author: string, boardAuthor: string, permission: (login: string) => string): boolean {
  if (!author) return false;
  if (author === boardAuthor) return true;
  return ['admin', 'maintain', 'write'].includes(permission(author));
}

// ---- the files a run touches -----------------------------------------------------------------------------------------

/**
 * A path as a marker can carry it: a character a marker cannot hold (a SvelteKit `(group)` or `[id]` folder, a space, a
 * comma) becomes `*`, which as a glob still matches the real name, so overlaps are still found. Null for an empty path.
 */
export function touchPattern(path: string): string | null {
  const segments = path.trim().replace(/^\.\//, '').split('/').filter(Boolean).map(seg => (seg === '**' ? seg : seg.replace(/[^A-Za-z0-9._@+#:*-]+/g, '*').replace(/\*+/g, '*')));
  const joined = segments.join('/');
  return segments.length === 0 || /^[*/]+$/.test(joined) ? null : joined.slice(0, 100);
}

/**
 * The paths as at most `max` patterns: sanitised, without repeats, and when there are too many the deepest folders are
 * folded into `folder/**` until they fit. A long list of real files becomes a short list of the areas they are in.
 */
export function compactTouches(paths: string[], max: number = MAX_TOUCHES): string[] {
  let items = [...new Set(paths.map(touchPattern).filter((p): p is string => p !== null))];
  const covered = (list: string[]): string[] => list.filter(p => !list.some(q => q !== p && q.endsWith('/**') && p.startsWith(q.slice(0, -2))));
  items = covered(items);
  for (let depth = Math.max(0, ...items.map(p => p.split('/').length)) - 1; items.length > max && depth >= 1; depth--) {
    items = covered([...new Set(items.map(p => { const s = p.split('/'); return s.length > depth ? `${s.slice(0, depth).join('/')}/**` : p; }))]);
  }
  return items.slice(0, max);
}

// ---- liveness and conflicts ------------------------------------------------------------------------------------------

export interface GitFacts {
  /** The branch the entry names: whether it exists on the remote and when its newest commit was made. */
  branch?: { exists: boolean; lastCommit?: Date };
  /** The files the branch really changes against the default branch (git's answer, not the agent's claim). */
  files?: string[];
  /** The pull request the entry names, or the one found for its branch. */
  pr?: { state: 'open' | 'closed' | 'merged' };
}

export const minutesSince = (when: Date, now: Date): number => Math.max(0, Math.floor((now.getTime() - when.getTime()) / 60_000));

export interface Removal { run: string; reason: string }
export interface Flag { kind: 'duplicate-task' | 'overlap' | 'stale-but-active' | 'branch-missing'; runs: string[]; message: string }

/** Whether two sets of paths or globs can touch the same file: equal, or one matches the other as a path. */
export function touchesOverlap(a: string[], b: string[]): string[] {
  const hits = new Set<string>();
  for (const x of a) for (const y of b) {
    if (x === y || globToRegExp(x).test(y) || globToRegExp(y).test(x)) hits.add(x === y ? x : `${x} / ${y}`);
  }
  return [...hits];
}

export interface Reconciled { live: NoticeEntry[]; remove: Removal[]; flags: Flag[] }

/**
 * Checks the board against git. Git wins:
 *  - a pull request that is merged or closed means the work is over: the entry goes;
 *  - the newest sign of life is the later of the beat and the branch's last commit; none for `staleAfter` minutes
 *    removes the entry, and a stale beat on a branch that is still moving is kept but flagged;
 *  - a branch the entry names that is not on the remote yet is fine while the beat is fresh, and flagged once it is not.
 * Two live entries on one task, or touching the same paths, are flagged, never removed: a person or the agents sort it out.
 */
export function reconcile(entries: NoticeEntry[], facts: Record<string, GitFacts>, now: Date, staleAfter: number = STALE_AFTER_MINUTES): Reconciled {
  const remove: Removal[] = [];
  const flags: Flag[] = [];
  const live: NoticeEntry[] = [];
  for (const e of entries) {
    const f = facts[e.run] ?? {};
    if (f.pr && f.pr.state !== 'open') { remove.push({ run: e.run, reason: `its pull request is ${f.pr.state}` }); continue; }
    const beatAge = minutesSince(e.beat, now);
    const commit = f.branch?.exists ? f.branch.lastCommit : undefined;
    const commitAge = commit ? minutesSince(commit, now) : Infinity;
    if (beatAge > staleAfter && commitAge > staleAfter) {
      remove.push({ run: e.run, reason: `no beat for ${beatAge} minutes and no commit on its branch${e.branch ? ` (${e.branch})` : ''}` });
      continue;
    }
    if (beatAge > staleAfter) flags.push({ kind: 'stale-but-active', runs: [e.run], message: `${e.run} has not beat for ${beatAge} minutes, but ${e.branch} had a commit ${commitAge} minutes ago` });
    if (e.branch && f.branch && !f.branch.exists && beatAge > Math.floor(staleAfter / 3)) flags.push({ kind: 'branch-missing', runs: [e.run], message: `${e.run} names ${e.branch}, which is not on the remote` });
    live.push(e);
  }
  const byTask = new Map<number, string[]>();
  for (const e of live) if (e.task !== undefined) byTask.set(e.task, [...(byTask.get(e.task) ?? []), e.run]);
  for (const [task, runs] of byTask) if (runs.length > 1) flags.push({ kind: 'duplicate-task', runs, message: `#${task} is claimed by ${runs.join(' and ')}` });
  for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) {
    const hit = touchesOverlap(live[i].touches, live[j].touches);
    if (hit.length) flags.push({ kind: 'overlap', runs: [live[i].run, live[j].run], message: `${live[i].run} and ${live[j].run} both touch ${hit.slice(0, 3).join(', ')}${hit.length > 3 ? ', ...' : ''}` });
  }
  return { live, remove, flags };
}

/** The other live entries whose paths overlap the ones given: what an agent checks before it starts on them. */
export function conflictsFor(me: string, touches: string[], entries: NoticeEntry[]): Array<{ run: string; paths: string[] }> {
  return entries.filter(e => e.run !== me).map(e => ({ run: e.run, paths: touchesOverlap(touches, e.touches) })).filter(c => c.paths.length > 0);
}

// ---- rendering -------------------------------------------------------------------------------------------------------

const cell = (s: string | number | undefined): string => (s === undefined || s === '' ? '' : String(s)).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

/** The board as a person reads it: a snapshot for the issue body. */
export function renderBoard(entries: NoticeEntry[], flags: Flag[], now: Date): string {
  const rows = [...entries].sort((a, b) => a.run.localeCompare(b.run, undefined, { numeric: true })).map(e =>
    `| ${cell(e.run)} | ${cell(e.lane)} | ${cell(e.state)}${e.waitingOn ? ` (on ${cell(e.waitingOn)})` : ''} | ${cell(e.task !== undefined ? `#${e.task}` : '')} | ${cell(e.branch)} | ${cell(e.pr !== undefined ? `#${e.pr}` : '')} | ${cell(e.phase)} | ${cell(e.touches.join(', '))} | ${minutesSince(e.beat, now)} min | ${cell(e.summary)} |`);
  return [
    'Who is working on what. Each agent keeps one comment below, addressed by its run id, and deletes it when its work is done. Branches and pull requests are the truth: an entry whose pull request is merged or closed, or that shows no sign of life, is removed by the sweep. This table is a snapshot written by the sweep; the comments are live.',
    '',
    `Snapshot: ${now.toISOString()}`,
    '',
    entries.length ? ['| Run | Lane | State | Task | Branch | PR | Phase | Touches | Last beat | Doing |', '|---|---|---|---|---|---|---|---|---|---|', ...rows].join('\n') : 'Nobody is working.',
    ...(flags.length ? ['', '## To look at', '', ...flags.map(f => `- ${f.message}`)] : [])
  ].join('\n');
}

/** What an agent is handed about the others: compact, with no comment text beyond each entry's own line, never its own entry. */
export function boardForAgents(entries: NoticeEntry[], me: string, now: Date, limit = 20): Array<Record<string, unknown>> {
  return entries.filter(e => e.run !== me).slice(0, limit).map(e => ({
    run: e.run, lane: e.lane, state: e.state, ...(e.task !== undefined ? { task: e.task } : {}), ...(e.branch ? { branch: e.branch } : {}),
    ...(e.pr !== undefined ? { pr: e.pr } : {}), ...(e.phase ? { phase: e.phase } : {}), ...(e.waitingOn ? { waiting_on: e.waitingOn } : {}),
    touches: e.touches, doing: e.summary, minutes_since_beat: minutesSince(e.beat, now)
  }));
}
