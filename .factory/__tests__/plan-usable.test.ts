import { isLayerByLayer, layerOf, parsePlan, renderPlanSummary, stubPlan } from '../plan';

const phase = (over: Record<string, unknown> = {}) => ({
  name: 'Auth', goal: 'People can log in', files: ['src/auth.ts', 'src/auth.test.ts'],
  automated_checks: ['npm test'], manual_checks: [], ...over
});
const plan = (...phases: unknown[]) => ({ ...stubPlan(), phases });
const parsed = (...phases: unknown[]) => { const r = parsePlan(plan(...phases)); if (!r.ok) throw new Error(r.error); return r.plan; };

describe('what a person can try at the end of a phase', () => {
  it('is kept when the plan says it, trimmed, and the plan is still valid without it', () => {
    expect(parsed(phase({ try_it: '  Open /login and sign in with a test account  ' })).phases[0].try_it).toBe('Open /login and sign in with a test account');
    expect(parsed(phase()).phases[0].try_it).toBeUndefined();
    expect(parsed(phase({ try_it: '   ' })).phases[0].try_it).toBeUndefined();
  });
  it('must be a short string', () => {
    for (const bad of [42, ['x'], 'x'.repeat(301)]) {
      const r = parsePlan(plan(phase({ try_it: bad })));
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain('phases[0].try_it');
    }
  });
  it('is shown to the approver, and a phase without it is flagged', () => {
    const text = renderPlanSummary(parsed(phase({ try_it: 'curl localhost:3000/health' }), phase({ name: 'Second' })));
    expect(text).toContain('   - Try it: curl localhost:3000/health');
    expect(text.match(/Nothing a person can run, see or query is named for the end of this step/g)).toHaveLength(1);
  });
});

describe('a plan cut by layer', () => {
  const data = phase({ name: 'Tables', files: ['prisma/schema.prisma', 'src/db/users.test.ts'] });
  const api = phase({ name: 'Endpoints', files: ['src/routes/users.ts', 'src/routes/users.test.ts'] });
  const ui = phase({ name: 'Screens', files: ['src/lib/components/UserList.svelte', 'src/lib/components/UserList.test.ts'] });

  it('knows which layer a file is in, and says nothing for shared code', () => {
    expect(layerOf('prisma/schema.prisma')).toBe('data');
    expect(layerOf('db/migrations/001_users.sql')).toBe('data');
    expect(layerOf('src/routes/users.ts')).toBe('api');
    expect(layerOf('src/server.ts')).toBe('api');
    expect(layerOf('src/lib/components/Card.svelte')).toBe('ui');
    expect(layerOf('src/routes/+page.svelte')).toBe('ui');
    expect(layerOf('src/lib/core/invoice.ts')).toBeNull();
    expect(layerOf('package.json')).toBeNull();
  });
  it('is flagged when three phases each stay in one layer', () => {
    const p = parsed(data, api, ui);
    expect(isLayerByLayer(p)).toBe(true);
    expect(renderPlanSummary(p)).toContain('Layer by layer: every phase stays inside one layer');
  });
  it('is not flagged for a vertical slice, a short plan, or phases with shared code', () => {
    const slice = phase({ name: 'Slice', files: ['prisma/schema.prisma', 'src/routes/users.ts', 'src/lib/components/UserList.svelte', 'src/users.test.ts'] });
    expect(isLayerByLayer(parsed(slice, slice, slice))).toBe(false);
    expect(isLayerByLayer(parsed(data, api))).toBe(false);
    const shared = phase({ name: 'Core', files: ['src/lib/core/invoice.ts', 'src/lib/core/invoice.test.ts'] });
    expect(isLayerByLayer(parsed(data, shared, ui))).toBe(false);
    expect(renderPlanSummary(parsed(slice, slice, slice))).not.toContain('Layer by layer');
  });
  it('is not flagged when all phases are in the same layer', () => {
    expect(isLayerByLayer(parsed(api, api, api))).toBe(false);
  });
});
