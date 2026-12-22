#!/usr/bin/env node
// GitHub CI entry for §10 portable documents: read-only `knowledge impact`
// check. Base ref comes from --base <ref> or KNOWLEDGE_IMPACT_BASE (the CI
// workflow supplies the PR base sha, a non-zero push "before" sha or HEAD).
import { runKnowledgeImpactCheck } from '../../skills/agent-new/assets/lib/coordination/meta/knowledge-impact/index.js';

function baseFrom(argv, env) {
  const index = argv.indexOf('--base');
  if (index !== -1) return argv[index + 1];
  return env.KNOWLEDGE_IMPACT_BASE;
}

process.exitCode = runKnowledgeImpactCheck(process.cwd(), baseFrom(process.argv.slice(2), process.env));
