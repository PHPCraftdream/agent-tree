import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINE_FORMAT_VERSION, MIGRATION_STEPS } from '../../skills/agent-new/assets/lib/coordination/format.js';
import { COMMAND_FLAGS, GLOBAL_FLAGS } from '../../skills/agent-new/assets/lib/foundation/state/args.js';
import { leafFlags, leafText } from '../../skills/agent-new/assets/commands/help/help.js';
import { HELP } from '../../skills/agent-new/assets/commands/help/specs.js';
import { SentinelAgentTree } from '../../installer/lib/sentinel.js';
import { ALL_SKILLS } from '../../installer/lib/source.js';
import { NPM_SCRIPTS, PRIVATE_PATH_LINES } from './artifacts-allowlist.js';

const DISPATCHER = 'skills/agent-new/assets/commands/dispatch.js';
const HELP_SOURCE = 'skills/agent-new/assets/commands/help/specs.js';
const COMMAND_REFERENCE = 'skills/agent/references/commands.md';
export const SKILL_MAX_BYTES = 8192;
const FORMAT_SOURCE = 'skills/agent-new/assets/lib/coordination/format.js';
const CHANGELOG = 'dev/docs/CHANGELOG.md';
const INSTALLER_SOURCE = 'installer/lib/source.js';
const PACKAGE_JSON = 'package.json';
const TABLE_HEADER = '| Command | Purpose / input |';

export const KTAV_VENDOR_DIR = 'skills/agent-new/assets/ktav/vendor/ktav-0.9.0';
const KTAV_PROVENANCE = `${KTAV_VENDOR_DIR}/PROVENANCE.json`;
const KTAV_HEADER = {
  package: '@ktav-lang/ktav',
  version: '0.9.0',
  entry: '@ktav-lang/ktav/pure',
  license: 'MIT OR Apache-2.0',
  hash: 'sha256 of LF-normalized UTF-8 bytes',
  shippedTransform: 'strip trailing sourceMappingURL line',
};

// Drive paths and user-home paths. Windows system-directory paths are exempt.
const DRIVE_PATH = /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/;
const USER_HOME = /(?<![A-Za-z0-9._~])[\\/]+(?:home|Users)[\\/]+[A-Za-z0-9]/;
const ENCODED_HOME = /(?<![A-Za-z0-9])[A-Za-z]--Users-[A-Za-z]/;
const SYSTEM_DIRECTORY = /[A-Za-z]:[\\/]+Windows\b/g;

const finding = (file, line, message) => ({ file, line, message });
export const formatFinding = ({ file, line, message }) => `${file}:${line}: ${message}`;
const lineOf = (text, needle) => {
  const index = text.split('\n').findIndex((line) => line.includes(needle));
  return index < 0 ? 1 : index + 1;
};
const lineCountOf = (text) => (text ? text.split('\n').length - Number(text.endsWith('\n')) : 0);

// Markdown lines with fenced code and inline code spans blanked (same width).
function proseLines(text) {
  let fenced = false;
  return text.split('\n').map((line) => {
    if (/^\s*```/.test(line)) { fenced = !fenced; return ''; }
    return fenced ? '' : line.replace(/`[^`]*`/g, (span) => ' '.repeat(span.length));
  });
}

export function directoriesOf(files) {
  const dirs = new Set();
  for (const file of files) {
    for (let dir = posix.dirname(file); dir !== '.' && !dirs.has(dir); dir = posix.dirname(dir)) dirs.add(dir);
  }
  return dirs;
}

// Relative links must resolve to tracked files or folders. A #L10-L20 range must lie inside
// the file. Heading anchors and URLs are not checked.
export function checkDeadLinks(file, text, { tracked, dirs, lineCount }) {
  const out = [];
  proseLines(text).forEach((line, index) => {
    const targets = [...line.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((m) => m[1]);
    const reference = line.match(/^\s*\[[^\]]+\]:\s*(\S+)/);
    if (reference) targets.push(reference[1]);
    for (const raw of targets) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(raw)) continue;
      const [rawPath, anchor = ''] = raw.replace(/^<|>$/g, '').split('#');
      let path;
      try { path = posix.normalize(posix.join(posix.dirname(file), decodeURIComponent(rawPath))); } catch { path = rawPath; }
      if (!tracked.has(path) && !dirs.has(path)) {
        out.push(finding(file, index + 1, `link "${raw}" does not resolve to a tracked file or folder`));
        continue;
      }
      const range = anchor.match(/^L(\d+)(?:-L(\d+))?$/);
      if (!range) continue;
      if (!tracked.has(path)) { out.push(finding(file, index + 1, `line range "#${anchor}" points at a folder`)); continue; }
      const start = Number(range[1]);
      const end = range[2] ? Number(range[2]) : start;
      const count = lineCount(path);
      if (start < 1 || end < start || end > count) {
        out.push(finding(file, index + 1, `line range "#${anchor}" is outside ${path} (${count} lines)`));
      }
    }
  });
  return out;
}

// `npm run <name>` and `npm test` in docs must name a package.json script.
export function checkNpmScripts(file, text, scripts, allowed = []) {
  const out = [];
  text.split('\n').forEach((line, index) => {
    for (const m of line.matchAll(/\bnpm (?:run|run-script) ([A-Za-z0-9:_.-]+)|\bnpm (test)(?![A-Za-z0-9:_-])/g)) {
      const name = (m[1] ?? m[2]).replace(/\.+$/, '');
      if (!name || scripts.includes(name)) continue;
      if (allowed.some((entry) => entry.file === file && entry.script === name)) continue;
      out.push(finding(file, index + 1, `npm script "${name}" is not defined in package.json`));
    }
  });
  return out;
}

// Tracked agent memory (.agents/<cell>/...). Task briefs are historical router messages: the prose
// rules (npm names, relative links, #L ranges) skip them. Charters and notes are living documentation:
// those rules apply. The machine-specific path rule applies to every tracked file, briefs included.
// A cell named "tasks" keeps its charter (charter.md is never a brief).
export const isBrief = (file) => /^\.agents\/(?:[^/]+\/)*tasks\/(?:[^/]+\/)*[^/]+$/.test(file) && !/(?:^|\/)charter\.md$/.test(file);

// Prose rules for one markdown file; task briefs are exempt (see isBrief).
export function checkProse(file, text, ctx) {
  if (isBrief(file)) return [];
  return [...checkDeadLinks(file, text, ctx), ...checkNpmScripts(file, text, ctx.scripts, ctx.npmAllowed)];
}

// No machine-specific absolute path: a drive path or a user-home path, in any tracked text file.
export function checkPrivatePaths(file, text, allowed = []) {
  const out = [];
  text.split('\n').forEach((line, index) => {
    if (allowed.some((entry) => entry.file === file && line.includes(entry.text))) return;
    const visible = line.replace(SYSTEM_DIRECTORY, ' ');
    if (DRIVE_PATH.test(visible) || USER_HOME.test(visible) || ENCODED_HOME.test(visible)) {
      out.push(finding(file, index + 1, 'machine-specific absolute path (drive or user home); use a placeholder or %USERPROFILE%'));
    }
  });
  return out;
}

// Rows of the command table: the first code span of each row after TABLE_HEADER.
export function commandTableRows(text) {
  const lines = text.split('\n');
  const start = lines.indexOf(TABLE_HEADER);
  if (start < 0) return null;
  const rows = [];
  for (let i = start + 2; i < lines.length && lines[i].startsWith('|'); i++) {
    const cell = lines[i].match(/^\|\s*`([^`]+)`/);
    if (cell) rows.push({ line: i + 1, spec: cell[1] });
  }
  return rows;
}

// Every table row must name a dispatcher command, a known subcommand and only flags that command accepts.
export function checkCommandTable(file, text, { commands, commandFlags, globalFlags }) {
  const rows = commandTableRows(text);
  if (!rows) return [finding(file, 1, `command table with header "${TABLE_HEADER}" not found`)];
  const out = [];
  for (const { line, spec } of rows) {
    const tokens = spec.split(/\s+/);
    const name = tokens[0];
    if (!commands.includes(name)) {
      out.push(finding(file, line, `table lists "${name}", which the dispatcher does not implement`));
      continue;
    }
    const flagSpec = commandFlags[name];
    if (flagSpec === undefined) { out.push(finding(file, line, `"${name}" has no entry in COMMAND_FLAGS`)); continue; }
    let scope = name;
    let allowed;
    const sub = tokens[1];
    if (Array.isArray(flagSpec)) {
      allowed = flagSpec;
    } else if (sub && /^[a-z][a-z-]*$/.test(sub)) {
      if (!Object.prototype.hasOwnProperty.call(flagSpec, sub)) {
        out.push(finding(file, line, `table lists "${name} ${sub}", which the dispatcher does not implement`));
        continue;
      }
      scope = `${name} ${sub}`;
      allowed = flagSpec[sub];
    } else {
      allowed = flagSpec[''] ?? [];
    }
    for (const [, flag] of spec.matchAll(/--([a-z][a-z0-9-]*)/g)) {
      if (!allowed.includes(flag) && !globalFlags.includes(flag)) {
        out.push(finding(file, line, `table row "${scope}" shows --${flag}, which the dispatcher does not accept there`));
      }
    }
  }
  return out;
}

export function dispatcherCommands(source) {
  return [...new Set([...source.matchAll(/case '([a-z][a-z-]*)':/g)].map((m) => m[1]))];
}

// Each dispatcher command must appear in a table row of the reference or a SKILL.md, or as `"<ENGINE>" <command>` in an example.
export function checkDispatcherDocumented(commands, skills, dispatcherFile, dispatcherText) {
  const documented = new Set();
  for (const { text } of skills) {
    for (const row of commandTableRows(text) ?? []) documented.add(row.spec.split(/\s+/)[0]);
    for (const m of text.matchAll(/<ENGINE>" ([a-z][a-z-]*)/g)) documented.add(m[1]);
  }
  return commands.filter((command) => !documented.has(command)).map((command) => finding(
    dispatcherFile, lineOf(dispatcherText, `case '${command}':`),
    `dispatcher command "${command}" is not documented in the command reference or a SKILL.md`,
  ));
}

// `--help` must cover every dispatcher command and every subcommand of COMMAND_FLAGS, and name only flags accepted there.
export function checkHelp(file, commands, { help, commandFlags, globalFlags }) {
  const out = [];
  const bad = (message) => out.push(finding(file, 1, message));
  for (const name of commands.filter((command) => !help[command])) bad(`command "${name}" has no --help entry`);
  for (const [name, entry] of Object.entries(help)) {
    if (!commands.includes(name)) { bad(`--help describes "${name}", which the dispatcher does not implement`); continue; }
    const spec = commandFlags[name] ?? [];
    const flat = Array.isArray(spec);
    const subs = entry.subs ?? { '': entry };
    if (!flat) {
      for (const sub of Object.keys(spec).filter((key) => !subs[key])) bad(`"${name} ${sub}" has no --help entry`);
      for (const sub of Object.keys(subs).filter((key) => !spec[key])) bad(`--help describes "${name} ${sub}", which the dispatcher does not implement`);
    } else if (entry.subs) {
      const shown = new Set(Object.values(subs).flatMap((leaf) => leaf.flags ?? spec));
      for (const flag of spec.filter((item) => !shown.has(item))) bad(`no "${name}" --help entry shows --${flag}`);
    }
    for (const [sub, leaf] of Object.entries(subs)) {
      const scope = sub ? `${name} ${sub}` : name;
      const allowed = leafFlags(name, sub, leaf, commandFlags);
      for (const flag of leaf.flags ?? []) {
        if (flat && !spec.includes(flag)) bad(`--help of "${scope}" lists --${flag}, which the dispatcher does not accept there`);
      }
      for (const [, flag] of leafText(leaf).matchAll(/--([a-z][a-z0-9-]*)/g)) {
        if (!allowed.includes(flag) && !globalFlags.includes(flag)) bad(`--help of "${scope}" names --${flag}, which the dispatcher does not accept there`);
      }
    }
  }
  return out;
}

// The dispatcher's "Commands: ..." usage message must list exactly the switch's commands, once each.
export function checkUsageMessage(file, text, commands) {
  const match = text.match(/'Commands: ([^']*)'/);
  if (!match) return [finding(file, 1, 'no "Commands: ..." usage message found')];
  const line = lineOf(text, 'Commands: ');
  const listed = match[1].split(',').map((name) => name.trim());
  const out = [];
  const missing = commands.filter((name) => !listed.includes(name));
  const unknown = listed.filter((name) => !commands.includes(name));
  const repeated = listed.filter((name, i) => listed.indexOf(name) !== i);
  if (missing.length) out.push(finding(file, line, `usage message omits ${missing.join(', ')}`));
  if (unknown.length) out.push(finding(file, line, `usage message lists ${unknown.join(', ')}, which the switch does not handle`));
  if (repeated.length) out.push(finding(file, line, `usage message repeats ${repeated.join(', ')}`));
  return out;
}

// Steps sorted by `from` must start at 0, be contiguous, advance one format each,
// and end at ENGINE_FORMAT_VERSION; the changelog must mention format_version.
export function checkTreeFormat({ steps, engineVersion, formatSource, changelogText }) {
  const out = [];
  const stepsLine = lineOf(formatSource, 'export const MIGRATION_STEPS');
  const versionLine = lineOf(formatSource, 'export const ENGINE_FORMAT_VERSION');
  const sorted = [...steps].sort((a, b) => a.from - b.from);
  if (!sorted.length) {
    out.push(finding(FORMAT_SOURCE, stepsLine, 'MIGRATION_STEPS is empty'));
  } else {
    if (sorted[0].from !== 0) out.push(finding(FORMAT_SOURCE, stepsLine, `the first migration step starts at format ${sorted[0].from}, not 0`));
    sorted.forEach((step, i) => {
      if (step.to !== step.from + 1) out.push(finding(FORMAT_SOURCE, stepsLine, `migration step ${step.from}->${step.to} must advance exactly one format`));
      if (i > 0 && step.from !== sorted[i - 1].to) {
        out.push(finding(FORMAT_SOURCE, stepsLine, `migration step ${step.from}->${step.to} does not continue from format ${sorted[i - 1].to}`));
      }
    });
    const top = Math.max(...sorted.map((step) => step.to));
    if (top !== engineVersion) {
      out.push(finding(FORMAT_SOURCE, versionLine, `ENGINE_FORMAT_VERSION is ${engineVersion} but the highest migration step reaches ${top}`));
    }
  }
  if (!changelogText.includes('format_version')) out.push(finding(CHANGELOG, 1, 'the changelog does not mention format_version'));
  return out;
}

// The installer's ALL_SKILLS must equal the skills/<name>/SKILL.md folders, and each SKILL.md must
// carry the installer's ownership marker, or the installer cannot recognise its own files.
// SKILL.md is loaded on every use: details belong in references/.
export function checkSkillRegistry({ skills, allSkills, marker, sourceText }) {
  const out = [];
  const folders = skills.map(({ file }) => file.split('/')[1]).sort();
  const registered = [...allSkills].sort();
  if (folders.join(' ') !== registered.join(' ')) {
    out.push(finding(INSTALLER_SOURCE, lineOf(sourceText, 'ALL_SKILLS ='),
      `ALL_SKILLS [${registered.join(', ')}] does not match the skills/ folders [${folders.join(', ')}]`));
  }
  for (const { file, text } of skills) {
    if (!text.includes(marker)) out.push(finding(file, 1, 'missing the installer ownership marker from installer/lib/sentinel.js'));
    const bytes = Buffer.byteLength(text);
    if (bytes > SKILL_MAX_BYTES) out.push(finding(file, 1, `SKILL.md is ${bytes} bytes (limit ${SKILL_MAX_BYTES}): move details to references/`));
  }
  return out;
}

export function trackedFiles(root) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 })
    .split('\0').filter(Boolean);
}

// A Windows checkout (autocrlf) stores CRLF; the rules below read LF text, so normalize on read.
export const readTracked = (root, file) => readFileSync(resolve(root, file), 'utf8').replace(/\r\n/g, '\n');

const sha256Text = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

// The shipped @ktav-lang/ktav/pure subset is third-party code: verify its provenance
// manifest, shipped and upstream hashes (upstream = shipped bytes plus the restored
// trailing sourceMappingURL line), both upstream licenses, that every module import
// stays inside the vendored subtree (no bare/node/native/WASM/network specifiers),
// and that no sourceMappingURL reference is shipped.
export function checkKtavVendor({ tracked, required }) {
  const out = [];
  const manifestText = required(KTAV_PROVENANCE);
  if (!manifestText) return out;
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    out.push(finding(KTAV_PROVENANCE, 1, `is not valid JSON: ${error.message}`));
    return out;
  }
  const valid = manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest)
    && Object.entries(KTAV_HEADER).every(([key, value]) => manifest[key] === value)
    && /^[0-9a-f]{64}$/.test(manifest.tarballSha256 ?? '')
    && /^sha512-[A-Za-z0-9+/]+=*$/.test(manifest.tarballSha512Integrity ?? '');
  if (!valid) {
    out.push(finding(KTAV_PROVENANCE, 1,
      'must pin @ktav-lang/ktav@0.9.0 /pure (MIT OR Apache-2.0) with LF sha256 and tarball hashes'));
    return out;
  }
  const expected = new Set([KTAV_PROVENANCE]);
  const runtimeFiles = [];
  for (const section of ['files', 'licenses']) {
    const entries = manifest[section];
    const label = section === 'files' ? 'runtime' : 'license';
    if (entries === null || typeof entries !== 'object' || Array.isArray(entries) || Object.keys(entries).length === 0) {
      out.push(finding(KTAV_PROVENANCE, 1, `must list vendored ${label} files with sha256 hashes`));
      continue;
    }
    if (section === 'licenses' && Object.keys(entries).sort().join(',') !== 'LICENSE-APACHE,LICENSE-MIT') {
      out.push(finding(KTAV_PROVENANCE, 1, 'must list exactly LICENSE-APACHE and LICENSE-MIT'));
    }
    for (const [rel, hash] of Object.entries(entries)) {
      const file = `${KTAV_VENDOR_DIR}/${rel}`;
      expected.add(file);
      const content = required(file);
      if (tracked.has(file) && sha256Text(content) !== hash) {
        out.push(finding(file, 1, 'sha256 does not match the Ktav provenance manifest'));
      }
      if (section === 'files') runtimeFiles.push([file, content]);
    }
  }
  const upstreamFiles = manifest.upstreamFiles;
  if (upstreamFiles === null || typeof upstreamFiles !== 'object' || Array.isArray(upstreamFiles)
    || Object.keys(upstreamFiles).length !== runtimeFiles.length) {
    out.push(finding(KTAV_PROVENANCE, 1, 'must list the upstream sha256 of every vendored runtime file'));
  } else {
    for (const [file, content] of runtimeFiles) {
      const rel = file.slice(KTAV_VENDOR_DIR.length + 1);
      const upstreamHash = upstreamFiles[rel];
      // Split the marker so this executed check never contains a literal source-map directive.
      const trailer = `/${'/'}# sourceMappingURL=${posix.basename(rel)}.map`;
      if (typeof upstreamHash !== 'string' || !/^[0-9a-f]{64}$/.test(upstreamHash)) {
        out.push(finding(file, 1, 'missing a pinned upstream sha256 in PROVENANCE.json'));
      } else if (sha256Text(`${content}${trailer}`) !== upstreamHash) {
        out.push(finding(file, 1, 'restoring the stripped sourceMappingURL line does not match the upstream sha256'));
      }
      if (content.includes('sourceMappingURL')) {
        out.push(finding(file, 1, 'must not contain a sourceMappingURL reference'));
      }
    }
  }
  for (const [file, content] of runtimeFiles) {
    for (const match of content.matchAll(/\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        out.push(finding(file, 1, `imports "${spec}" outside the vendored pure library`));
      } else if (!expected.has(posix.normalize(posix.join(posix.dirname(file), spec)))) {
        out.push(finding(file, 1, `imports missing vendored file "${spec}"`));
      }
    }
  }
  for (const file of tracked) {
    if (file.startsWith(`${KTAV_VENDOR_DIR}/`) && !expected.has(file)) {
      out.push(finding(file, 1, 'unexpected file in the vendored Ktav directory'));
    }
  }
  return out;
}

export function runArtifactChecks(root, {
  files = trackedFiles(root),
  read = (file) => readTracked(root, file),
  npmAllowed = NPM_SCRIPTS,
  privateAllowed = PRIVATE_PATH_LINES,
} = {}) {
  const tracked = new Set(files);
  const dirs = directoriesOf(files);
  const cache = new Map();
  const text = (file) => {
    if (!cache.has(file)) cache.set(file, read(file));
    return cache.get(file);
  };
  const findings = [];
  const required = (file) => {
    if (tracked.has(file)) return text(file);
    findings.push(finding(file, 1, 'required artifact is not tracked'));
    return '';
  };
  const lineCount = (file) => lineCountOf(text(file));

  const packageText = required(PACKAGE_JSON);
  const scripts = packageText ? Object.keys(JSON.parse(packageText).scripts ?? {}) : [];
  for (const file of files.filter((name) => name.endsWith('.md'))) {
    findings.push(...checkProse(file, text(file), { tracked, dirs, lineCount, scripts, npmAllowed }));
  }
  for (const file of files) {
    const body = text(file);
    if (!body.includes('\u0000')) findings.push(...checkPrivatePaths(file, body, privateAllowed));
  }

  const dispatcherText = required(DISPATCHER);
  const commands = dispatcherCommands(dispatcherText);
  const skillFiles = files.filter((name) => /^skills\/[^/]+\/SKILL\.md$/.test(name));
  const skills = skillFiles.map((file) => ({ file, text: text(file) }));
  const tables = [{ file: COMMAND_REFERENCE, text: required(COMMAND_REFERENCE) },
    ...skills.filter((skill) => commandTableRows(skill.text))];
  for (const table of tables) {
    findings.push(...checkCommandTable(table.file, table.text, {
      commands, commandFlags: COMMAND_FLAGS, globalFlags: GLOBAL_FLAGS,
    }));
  }
  findings.push(...checkDispatcherDocumented(commands, [...tables, ...skills], DISPATCHER, dispatcherText));
  findings.push(...checkUsageMessage(DISPATCHER, dispatcherText, commands));
  findings.push(...checkHelp(HELP_SOURCE, commands, { help: HELP, commandFlags: COMMAND_FLAGS, globalFlags: GLOBAL_FLAGS }));
  findings.push(...checkTreeFormat({
    steps: MIGRATION_STEPS, engineVersion: ENGINE_FORMAT_VERSION,
    formatSource: required(FORMAT_SOURCE), changelogText: required(CHANGELOG),
  }));
  findings.push(...checkSkillRegistry({
    skills, allSkills: ALL_SKILLS, marker: SentinelAgentTree, sourceText: required(INSTALLER_SOURCE),
  }));
  findings.push(...checkKtavVendor({ tracked, required }));

  return findings.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
}

export function reportArtifacts(root, logger = console, options = {}) {
  const findings = runArtifactChecks(root, options);
  for (const item of findings) logger.error(formatFinding(item));
  if (findings.length) {
    logger.error(`${findings.length} artifact finding(s)`);
    return 1;
  }
  logger.log('Artifacts OK: skills, docs, installer and tree format agree with the engine');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = reportArtifacts(fileURLToPath(new URL('../..', import.meta.url)));
}
