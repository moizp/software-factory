import * as path from 'path';

/**
 * Runtime data lives under FACTORY_DATA_DIR when set (tests, CI), otherwise in the repo.
 * Evaluated lazily so the env var can be set after import.
 */
function root(): string {
  return process.env.FACTORY_DATA_DIR || path.join(__dirname, '..');
}

export const workflowsDir = (): string => path.join(root(), 'workflows');
/** Where a workflow keeps the wiki pages its alignment stage drafted, next to its saved state. */
export const wikiDraftsDir = (workflowId: string): string => path.join(workflowsDir(), `${workflowId}.wiki`);
export const logsDir = (): string => path.join(root(), 'logs');
