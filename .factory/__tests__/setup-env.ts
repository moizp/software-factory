import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Keep test runs from reading or writing the repo's real workflows/logs/metrics
process.env.FACTORY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-test-'));
// Plan approval is on by default for real runs. Tests that do not exercise it run straight through; the ones that do set it themselves.
process.env.FACTORY_PLAN_APPROVAL = '0';
// A model is required for a project with a user-facing feature. Tests that do not exercise that run without one; the ones that do set it themselves.
process.env.FACTORY_REQUIRE_MODEL = '0';
// The alignment stage questions a person before the architect, and the concept is confirmed. Tests that do not exercise them run straight through; the ones that do set them themselves.
process.env.FACTORY_NOTICE_BOARD = '0';
process.env.FACTORY_ALIGNMENT = '0';
process.env.FACTORY_CONCEPT_APPROVAL = '0';
