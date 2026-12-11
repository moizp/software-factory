import { LANES, NoticeLane, NoticeMessage, RUN_ID, boardForAgents, compactTouches, conflictsFor } from './board';
import { githubBoardApi } from './github';
import { BoardApi, join, leave, readBoard, readMail, say } from './service';

/**
 * How the orchestrator uses the notice board. The pipeline agents have no tools, so the orchestrator does the board's
 * work for them: one row per workflow run, put on the board when the run starts, its phase updated as the stages go by
 * (that is the heartbeat), and taken off when the run stops for any reason (done, failed, or paused for a person: a run
 * waiting for an answer is not working, and it joins again when it resumes).
 *
 * The board must never stop a run. Every call here is wrapped: a failure is reported once through `warn` and the run goes
 * on. The row says which stage the run is in and nothing from the brief, which can be private.
 */

export interface NoticeHook {
  /** The run is starting (or resuming). Sweeps the board first, then adds the run's row. */
  start(info: { task?: number; phase: string }): void;
  /** The run moved to a stage, or is waiting for something. */
  phase(info: { phase: string; waitingOn?: string }): void;
  /** The run stopped. */
  end(): void;
  /** The files the run will change, from its approved plan: the row's claim. */
  claim(files: string[]): void;
  /** The other runs that touch any of these files, for the person approving a plan. Empty when the board cannot be read. */
  conflicts(files: string[]): Array<{ run: string; paths: string[] }>;
  /** What the other runs are doing, as a short list for an agent's input. Empty when the board cannot be read. */
  others(): Array<Record<string, unknown>>;
  /** Posts messages from the run's agents to other runs. Returns how many were posted; one that cannot be is skipped. */
  send(messages: Array<{ to: string; text: string }>): number;
  /** What other runs said to this one. `ack` deletes them: call it once the agents have been handed them. */
  inbox(): { messages: NoticeMessage[]; ack(): void };
}

/** The run id: the one the lease carries when the run is a lane job (`RUN_ID`), otherwise the workflow's own id. */
export function runIdFor(workflowId: string, env: NodeJS.ProcessEnv): string | null {
  const candidate = env.RUN_ID && RUN_ID.test(env.RUN_ID) ? env.RUN_ID : workflowId;
  return RUN_ID.test(candidate) ? candidate : null;
}

export function createNoticeHook(api: BoardApi, o: { run: string; lane?: NoticeLane; now?: () => Date; warn?: (message: string) => void }): NoticeHook {
  const now = o.now ?? (() => new Date());
  let warned = false;
  const safely = (what: string, fn: () => void): void => {
    try { fn(); }
    catch (e) {
      if (!warned) { warned = true; o.warn?.(`The notice board is not available (${what}): ${(e as Error).message.split('\n')[0]}. The run goes on without it.`); }
    }
  };
  return {
    start: info => safely('joining', () => { join(api, o.run, { lane: o.lane ?? 'local', state: 'working', phase: info.phase, summary: `stage ${info.phase}`, ...(info.task !== undefined ? { task: info.task } : {}) }, now()); }),
    phase: info => safely('updating', () => { join(api, o.run, { phase: info.phase, state: info.waitingOn ? 'waiting' : 'working', waitingOn: info.waitingOn ?? '', summary: info.waitingOn ? `waiting for ${info.waitingOn} at ${info.phase}` : `stage ${info.phase}` }, now()); }),
    end: () => safely('leaving', () => { leave(api, o.run); }),
    claim: files => safely('claiming files', () => { join(api, o.run, { touches: compactTouches(files) }, now()); }),
    conflicts: files => { let out: Array<{ run: string; paths: string[] }> = []; safely('reading the board', () => { out = conflictsFor(o.run, compactTouches(files), readBoard(api).entries.map(e => e.entry)); }); return out; },
    others: () => { let out: Array<Record<string, unknown>> = []; safely('reading the board', () => { out = boardForAgents(readBoard(api).entries.map(e => e.entry), o.run, now()); }); return out; },
    send: messages => {
      let posted = 0;
      for (const m of messages) safely('sending a message', () => { say(api, o.run, m.to, m.text, now()); posted++; });
      return posted;
    },
    inbox: () => {
      let mail: ReturnType<typeof readMail> = [];
      safely('reading messages', () => { mail = readMail(api, o.run); });
      return { messages: mail.map(m => m.message), ack: () => safely('clearing messages', () => { for (const m of mail) api.deleteComment(m.commentId); }) };
    }
  };
}

const OFF = /^(0|false|off|no)$/i;
const ON = /^(1|true|on|yes)$/i;

/** On when `FACTORY_NOTICE_BOARD` says so, or by default where there is a repository and a token (the cloud lanes). Off otherwise. */
export function noticeEnabled(env: NodeJS.ProcessEnv): boolean {
  const v = (env.FACTORY_NOTICE_BOARD ?? '').trim();
  if (OFF.test(v)) return false;
  if (ON.test(v)) return true;
  return !!env.GITHUB_REPOSITORY && !!(env.GH_TOKEN || env.GITHUB_TOKEN);
}

/** The hook for a run, or null when the board is off or the run has no usable run id. */
export function noticeHookFor(workflowId: string, env: NodeJS.ProcessEnv, warn?: (m: string) => void, api: BoardApi = githubBoardApi): NoticeHook | null {
  if (!noticeEnabled(env)) return null;
  const run = runIdFor(workflowId, env);
  if (!run) { warn?.(`The notice board is off for this run: "${workflowId}" is not a usable run id`); return null; }
  const lane = (LANES as readonly string[]).includes(env.LANE ?? '') ? (env.LANE as NoticeLane) : 'local';
  return createNoticeHook(api, { run, lane, warn });
}
