#!/usr/bin/env node
import { LANES, NoticeLane, NoticeState, STATES, boardForAgents, messageForAgent, minutesSince } from './board';
import { githubBoardApi } from './github';
import { BoardApi, JoinFields, inbox, join, leave, readBoard, say, sweep } from './service';

/**
 * The notice board (docs/NOTICE-BOARD.md). An agent is addressed by its run id (`--run`, or RUN_ID from the environment).
 *
 *   join   [--lane L] [--state S] [--task N] [--branch B] [--pr N] [--phase P] [--waiting-on W|-] [--touches a,b] [--doing "text"]
 *          put this run on the board, or update its row; run it again as a heartbeat. A new row starts with a sweep. Prints who else is on its files.
 *   leave  take this run off the board (its work is done)
 *   list   [--json]   who is working on what, now
 *   say    <run id> "<text>"   leave a message for another run, on its pull request (else its issue)
 *   inbox  [--ack]   what was said to this run; --ack deletes the messages once read
 *   sweep  check every row against its branch and pull request, remove what is over, rewrite the issue's snapshot
 *
 * Needs GITHUB_REPOSITORY and GH_TOKEN (or a logged-in gh).
 */

const USAGE = 'usage: board join|leave|list|say|inbox|sweep [options] (see docs/NOTICE-BOARD.md)';

function parse(argv: string[]): { positional: string[]; flags: Map<string, string | true> } {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { flags.set(a.slice(2), next); i++; } else flags.set(a.slice(2), true);
    } else positional.push(a);
  }
  return { positional, flags };
}

const int = (v: string | true | undefined, name: string): number | undefined => {
  if (v === undefined) return undefined;
  if (v === true || !/^\d{1,9}$/.test(v)) throw new Error(`--${name} needs a number`);
  return Number(v);
};
const text = (v: string | true | undefined, name: string): string | undefined => {
  if (v === undefined) return undefined;
  if (v === true) throw new Error(`--${name} needs a value`);
  return v;
};

export function run(argv: string[], api: BoardApi, env: NodeJS.ProcessEnv, out: (line: string) => void, now: Date = new Date()): number {
  const [cmd, ...rest] = argv;
  const { positional, flags } = parse(rest);
  const me = text(flags.get('run'), 'run') ?? env.RUN_ID ?? '';
  const needRun = (): string => { if (!me) throw new Error('say which run this is: --run <run id>, or set RUN_ID'); return me; };

  switch (cmd) {
    case 'join': {
      const lane = text(flags.get('lane'), 'lane') ?? env.LANE;
      const state = text(flags.get('state'), 'state');
      if (lane !== undefined && !(LANES as readonly string[]).includes(lane)) throw new Error(`--lane must be one of ${LANES.join(', ')}`);
      if (state !== undefined && !(STATES as readonly string[]).includes(state)) throw new Error(`--state must be one of ${STATES.join(', ')}`);
      const waiting = text(flags.get('waiting-on'), 'waiting-on');
      const touches = text(flags.get('touches'), 'touches');
      const fields: JoinFields = {
        ...(lane ? { lane: lane as NoticeLane } : {}), ...(state ? { state: state as NoticeState } : {}),
        task: int(flags.get('task'), 'task'), pr: int(flags.get('pr'), 'pr'),
        ...(flags.has('branch') ? { branch: text(flags.get('branch'), 'branch') } : {}), ...(flags.has('phase') ? { phase: text(flags.get('phase'), 'phase') } : {}),
        ...(waiting !== undefined ? { waitingOn: waiting === '-' ? '' : waiting } : {}),
        ...(touches !== undefined ? { touches: touches.split(',').map(t => t.trim()).filter(Boolean) } : {}),
        ...(flags.has('doing') ? { summary: text(flags.get('doing'), 'doing') } : {})
      };
      for (const k of Object.keys(fields) as Array<keyof JoinFields>) if (fields[k] === undefined) delete fields[k];
      const r = join(api, needRun(), fields, now);
      for (const x of r.swept?.removed ?? []) out(`tidied up: removed ${x.run} (${x.reason})`);
      out(`${r.created ? 'joined' : 'updated'} the board as ${r.entry.run}`);
      for (const c of r.conflicts) out(`heads up: run ${c.run} also touches ${c.paths.join(', ')}; message it with: board say ${c.run} "<text>"`);
      if (r.sameTask.length) out(`heads up: run ${r.sameTask.join(', ')} has also claimed #${r.entry.task}`);
      return 0;
    }
    case 'leave':
      out(`removed ${leave(api, needRun())} row(s) for ${me}`);
      return 0;
    case 'list': {
      const board = readBoard(api);
      const entries = board.entries.map(e => e.entry);
      if (flags.has('json')) { out(JSON.stringify(boardForAgents(entries, me, now, 100), null, 2)); return 0; }
      if (entries.length === 0) out('Nobody is working.');
      for (const e of entries) out(`${e.run}${e.run === me ? ' (you)' : ''}  ${e.lane}  ${e.state}${e.waitingOn ? ` on ${e.waitingOn}` : ''}  ${[e.task !== undefined ? `#${e.task}` : '', e.pr !== undefined ? `PR #${e.pr}` : '', e.branch ?? '', e.phase ?? ''].filter(Boolean).join(' ')}  ${minutesSince(e.beat, now)} min ago  ${e.summary}${e.touches.length ? `  [${e.touches.join(', ')}]` : ''}`);
      if (board.ignored) out(`${board.ignored} board comment(s) from people who are not believed were ignored`);
      return 0;
    }
    case 'say': {
      const [to, ...words] = positional;
      if (!to || words.length === 0) { out('usage: board say <run id> "<text>"'); return 2; }
      const sent = say(api, needRun(), to, words.join(' '), now);
      out(`left a message for ${to} on #${sent.issue}`);
      return 0;
    }
    case 'inbox': {
      const messages = inbox(api, needRun(), flags.has('ack'));
      if (messages.length === 0) out('No messages.');
      for (const m of messages) out(messageForAgent(m));
      return 0;
    }
    case 'sweep': {
      const r = sweep(api, now);
      for (const x of r.removed) out(`removed ${x.run}: ${x.reason}`);
      for (const f of r.flags) out(`look at: ${f.message}`);
      out(`${r.live} on the board, ${r.removed.length} removed, ${r.messagesRemoved} message(s) removed${r.touchesRefreshed ? `, ${r.touchesRefreshed} row(s) updated from git` : ''}${r.ignored ? `, ${r.ignored} comment(s) ignored` : ''}`);
      return 0;
    }
    default:
      out(USAGE);
      return 2;
  }
}

if (require.main === module) {
  try { process.exit(run(process.argv.slice(2), githubBoardApi, process.env, l => console.log(l))); }
  catch (e) { console.error((e as Error).message); process.exit(1); }
}
