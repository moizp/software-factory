import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_MODEL, agentModel, buildCliArgs, modelEnvName } from '../claude-bridge';
import { renderUsageReport, usageByAgent } from '../prompts';

const tmp = (config?: unknown): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-models-'));
  if (config !== undefined) fs.writeFileSync(path.join(d, 'project.config.json'), typeof config === 'string' ? config : JSON.stringify(config));
  return d;
};
const model = (args: string[]): string => args[args.indexOf('--model') + 1];

describe('a model per agent', () => {
  const saved = { ...process.env };
  beforeEach(() => { for (const k of Object.keys(process.env)) if (k.startsWith('FACTORY_AGENT_MODEL')) delete process.env[k]; });
  afterEach(() => { process.env = { ...saved }; jest.restoreAllMocks(); });

  it('stays the default for every agent when nothing is set', () => {
    expect(agentModel('reviewer', tmp())).toBe(DEFAULT_MODEL);
    expect(agentModel(undefined, tmp())).toBe(DEFAULT_MODEL);
    process.env.FACTORY_AGENT_MODEL = 'claude-opus-5-5';
    expect(agentModel('reviewer', tmp())).toBe('claude-opus-5-5');
    expect(agentModel('analyzer', tmp({ agent_models: {} }))).toBe('claude-opus-5-5');
  });
  it('lets an agent name its own in the environment, which wins over the config and the default', () => {
    expect(modelEnvName('software-architect')).toBe('FACTORY_AGENT_MODEL_SOFTWARE_ARCHITECT');
    process.env.FACTORY_AGENT_MODEL = 'claude-opus-5-5';
    process.env.FACTORY_AGENT_MODEL_REVIEWER = 'claude-haiku-5-5';
    const d = tmp({ agent_models: { reviewer: 'claude-sonnet-5-5' } });
    expect(agentModel('reviewer', d)).toBe('claude-haiku-5-5');
    expect(agentModel('analyzer', d)).toBe('claude-opus-5-5');
  });
  it('reads agent_models from project.config.json when the environment is silent', () => {
    const d = tmp({ agent_models: { reviewer: 'claude-haiku-5-5', 'backend-engineer': 'claude-opus-5-5' } });
    expect(agentModel('reviewer', d)).toBe('claude-haiku-5-5');
    expect(agentModel('backend-engineer', d)).toBe('claude-opus-5-5');
    expect(agentModel('analyzer', d)).toBe(DEFAULT_MODEL);
  });
  it('ignores a value that is not a model id, with a warning, and an unreadable config', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.FACTORY_AGENT_MODEL_ANALYZER = 'not a model; rm -rf';
    expect(agentModel('analyzer', tmp())).toBe(DEFAULT_MODEL);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring invalid model'));
    expect(agentModel('reviewer', tmp({ agent_models: { reviewer: 42 } }))).toBe(DEFAULT_MODEL);
    expect(agentModel('reviewer', tmp({ agent_models: ['x'] }))).toBe(DEFAULT_MODEL);
    expect(agentModel('reviewer', tmp('{ not json'))).toBe(DEFAULT_MODEL);
    expect(agentModel('reviewer', tmp({ agent_models: { reviewer: '--tools Bash' } }))).toBe(DEFAULT_MODEL);
  });
  it('puts the agent\'s model in its command line', () => {
    process.env.FACTORY_AGENT_MODEL_E2E_TESTER = 'claude-haiku-5-5';
    expect(model(buildCliArgs('e2e-tester'))).toBe('claude-haiku-5-5');
    expect(model(buildCliArgs('analyzer'))).toBe(DEFAULT_MODEL);
    expect(model(buildCliArgs())).toBe(DEFAULT_MODEL);
  });
  it('shows the model of each agent in the usage report, and says when it was not recorded', () => {
    const u = (model?: string) => ({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 15, costUsd: 0, turns: 1, ...(model ? { model } : {}) });
    const gate = (phase: string, model?: string) => ({ phase, valid: true, timestamp: 't', usage: u(model) });
    const rows = usageByAgent([{ phases: [gate('reviewer', 'claude-haiku-5-5'), gate('analyzer', 'claude-sonnet-5-5'), gate('analyzer')] }] as never);
    expect(rows.find(r => r.agent === 'reviewer')?.models).toEqual(['claude-haiku-5-5']);
    expect(rows.find(r => r.agent === 'analyzer')?.models).toEqual(['claude-sonnet-5-5', 'not recorded']);
    const text = renderUsageReport(rows);
    expect(text.split('\n')[0]).toMatch(/^Agent\s+Model\s+Calls/);
    expect(text).toMatch(/reviewer\s+claude-haiku-5-5/);
    expect(text).toContain('claude-sonnet-5-5, not recorded');
  });
});
