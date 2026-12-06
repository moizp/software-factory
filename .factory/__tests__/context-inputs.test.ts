import { createAgentPrompt } from '../claude-bridge';
import { CONTEXT_ORDER, PRECEDENCE, restrictToInputs } from '../context';
import { AGENT_CONTRACTS, AGENT_NAMES, AgentName } from '../pipeline';
import { FactoryOrchestrator } from '../orchestrator';
import { retryConfig } from './fixtures';

jest.mock('../mission', () => ({ ...jest.requireActual('../mission'), missionForAgents: () => ({ m: 1 }) }));
jest.mock('../lookfeel', () => ({ ...jest.requireActual('../lookfeel'), lookFeelForAgents: () => ({ l: 1 }) }));
jest.mock('../character', () => ({ ...jest.requireActual('../character'), characterForAgents: () => ({ c: 1 }) }));
jest.mock('../language', () => ({ ...jest.requireActual('../language'), languageForAgents: () => ({ g: 1 }) }));
jest.mock('../stack', () => ({ ...jest.requireActual('../stack'), stackForAgents: () => ({ s: 1 }) }));
jest.mock('../uirules', () => ({ ...jest.requireActual('../uirules'), uiRulesForAgents: () => ({ u: 1 }) }));
jest.mock('../model', () => ({ ...jest.requireActual('../model'), modelForAgents: () => ({ d: 1 }) }));

const inputsOf = (a: AgentName): readonly string[] => AGENT_CONTRACTS[a].inputs;

describe('the inputs in each agent\'s contract', () => {
  it('are named once, in the fixed order of the context pack', () => {
    for (const a of AGENT_NAMES) {
      const inputs = inputsOf(a);
      expect([a, new Set(inputs).size]).toEqual([a, inputs.length]);
      expect([a, inputs.filter(k => !CONTEXT_ORDER.includes(k))]).toEqual([a, []]);
    }
    const used = new Set(AGENT_NAMES.flatMap(a => [...inputsOf(a)]));
    expect(CONTEXT_ORDER.filter(k => !used.has(k) && k !== 'humanAnswers')).toEqual([]);
  });
  it('are all an agent is handed, and what a person decided for its phase', () => {
    const everything = Object.fromEntries([...CONTEXT_ORDER, 'extra'].map(k => [k, { k }]));
    for (const a of AGENT_NAMES) {
      const { kept, dropped } = restrictToInputs(a, everything);
      expect([a, Object.keys(kept).sort()]).toEqual([a, [...inputsOf(a), 'humanAnswers'].sort()]);
      expect(dropped).toContain('extra');
    }
    expect(restrictToInputs('analyzer', { brief: 'b', architectOutput: {}, humanAnswers: [1] })).toEqual({ kept: { brief: 'b', humanAnswers: [1] }, dropped: ['architectOutput'] });
  });
  it('are not enforced on a name that is not an agent', () => {
    expect(restrictToInputs('somebody', { a: 1 })).toEqual({ kept: { a: 1 }, dropped: [] });
  });
  it('keep the original request from the agents that work from the plan', () => {
    expect(inputsOf('backend-engineer')).not.toContain('brief');
    expect(inputsOf('reviewer')).not.toContain('brief');
    expect(inputsOf('reviewer')).toContain('planCheck');
  });
});

describe('what the orchestrator builds', () => {
  it('holds nothing outside the contract, even with every optional input present', () => {
    const o: any = new FactoryOrchestrator((async () => ({})) as any, false, undefined, retryConfig);
    const state: any = {
      id: 'wf', issueBrief: 'brief', artifacts: [], phases: [], humanRequests: [],
      mission: {}, lookfeel: {}, character: {}, language: {}, stack: {}, uiRules: {}, model: {}
    };
    for (const a of AGENT_NAMES) {
      const base = o.buildBaseInput(state, a);
      const outside = Object.keys(base).filter(k => !inputsOf(a).includes(k));
      expect([a, outside]).toEqual([a, []]);
      expect(Object.keys(o.buildInput(state, a)).filter(k => !inputsOf(a).includes(k) && k !== 'humanAnswers')).toEqual([]);
    }
  });
  it('warns, and hands nothing over, when the input builder offers more than the contract lists', () => {
    const o: any = new FactoryOrchestrator((async () => ({})) as any, false, undefined, retryConfig);
    const warn = jest.spyOn(o.logger, 'warn').mockImplementation(() => {});
    jest.spyOn(o, 'buildBaseInput').mockReturnValue({ brief: 'b', stack: {}, secret: 'x' });
    const input = o.buildInput({ humanRequests: [] }, 'analyzer');
    expect(input.secret).toBeUndefined();
    expect(input.brief).toBe('b');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Input for analyzer held secret'));
  });
});

describe('the order in which sources win', () => {
  it('is in every agent\'s prompt', () => {
    expect(PRECEDENCE).toMatch(/later source wins: the approved plan over the design, the design over the requirements, the requirements over the original request/);
    expect(PRECEDENCE).toMatch(/code you are shown over any document/);
    for (const a of AGENT_NAMES) {
      const prompt = createAgentPrompt({ instructions: `# ${a}` } as never, { brief: 'x' });
      expect([a, prompt.includes(PRECEDENCE)]).toEqual([a, true]);
    }
  });
});
