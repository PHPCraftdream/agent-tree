import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Salvaged complete case from the recovered partial original (original lines 148–161).
it('PARTIAL banner no longer claims a re-run delivers the answer', () => {
  // Static guard on the engine source wording. partialConsultBanner now
  // lives in lifecycle/wake/commands.js, not a facade.
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const src = readFileSync(join(repoRoot, 'skills', 'agent-new', 'assets', 'lib', 'lifecycle', 'wake', 'commands.js'), 'utf8');
  assert.ok(!src.includes('re-run the same relay/up to deliver'));
  assert.ok(src.includes('Re-running the same relay/up does NOT deliver'));
});
