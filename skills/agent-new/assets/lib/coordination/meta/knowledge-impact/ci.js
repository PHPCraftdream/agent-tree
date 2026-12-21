// knowledge-impact/ci.js — read-only GitHub CI entry logic for the
// `knowledge impact` check. A clean clone has no snapshot or passports, which
// is fine by construction: the impact path never reads the snapshot. No
// writes, no model, no agents are ever started. A project without an
// installed `.agents` tree is skipped (exit 0); structural errors exit 1;
// warnings alone stay at 0; a missing or unresolvable base is an explicit
// failure. Test seam: always resolve `lstatSync`/`cmdKnowledge` through
// `knowledgeImpactCiDeps` AT CALL TIME, not the import bindings.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { EngineDie } from '../../../foundation/state.js';
import { cmdKnowledge } from './command.js';

export const knowledgeImpactCiDeps = { lstatSync, cmdKnowledge };

export function hasAgentsTree(projectRoot) {
  // lstat so a symlink or plain file at `.agents` is NOT skipped; only a
  // missing entry means there is no installed tree here.
  try {
    knowledgeImpactCiDeps.lstatSync(join(projectRoot, '.agents'));
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

export function runKnowledgeImpactCheck(projectRoot, base, { output = console.log, errorOutput = console.error } = {}) {
  if (!hasAgentsTree(projectRoot)) {
    output('Portable memory check: no .agents tree; skipped');
    return 0;
  }
  try {
    knowledgeImpactCiDeps.cmdKnowledge({
      parsedArgs: { _: ['impact'], base },
      root: join(projectRoot, '.agents'),
      repoRoot: projectRoot,
      output,
    });
    return 0;
  } catch (error) {
    if (!(error instanceof EngineDie)) throw error;
    if (error.message) errorOutput(error.message);
    return error.code;
  }
}
