// local.js — the bridge between passports and local.ktav address sections:
// overlay local settings onto a read passport, and decide (at write time)
// which §1 fields split out of passport.json into local.ktav on a format-7
// Ktav tree. Pure decisions here; the writes themselves go through
// writeLocalSection under the config mutex (see meta/impl.js writeMeta).
import { AGENTS_ROOT } from '../../foundation/state.js';
import {
  isKtavSettingsTree, readLocalSection, extractLocalSection,
  stripLocalSection, mergeLocalSections, applyLocalSection,
} from '../../work/profiles/local-settings.js';

const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// Canonical JSON for plain JSON values (objects/arrays/scalars): object keys
// sorted recursively so key order never fakes a difference.
const canonicalJson = (value) => {
  if (plain(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalJson(value[key]);
    return JSON.stringify(out);
  }
  return JSON.stringify(value ?? null);
};

// Read-side overlay: fold the address's local.ktav section (if any) onto the
// passport-shaped meta, failing closed on any disagreement (applyLocalSection
// refuses). No-lock, read-only; no local.ktav (legacy tree) returns meta as-is.
// An unsafe or incomplete settings layout refuses in readLocalSection — it is
// never treated as an absent section.
export function overlayLocalSettings(address, meta) {
  const section = readLocalSection(address);
  if (!section) return meta;
  return applyLocalSection(meta, section, address);
}

// Write-side split decision for writeMeta. Returns the passport actually to
// write plus, when the local.ktav section changed, the section to persist.
// Legacy trees and non-restored passports with no existing section keep the
// old all-in-passport behavior byte-for-byte.
export function preparePassportWrite(address, meta) {
  const existing = readLocalSection(address);
  if (!existing && meta.restored_from_profile !== true) {
    return { passport: meta, section: null, changed: false };
  }
  if (!isKtavSettingsTree(AGENTS_ROOT)) {
    return { passport: meta, section: null, changed: false };
  }
  const incoming = extractLocalSection(meta);
  if (incoming === null && existing === null) {
    return { passport: meta, section: null, changed: false };
  }
  const nextSection = existing ? mergeLocalSections(existing, incoming ?? {}) : incoming;
  const passport = stripLocalSection(meta);
  const changed = !existing || canonicalJson(existing) !== canonicalJson(nextSection);
  return { passport, section: changed ? nextSection : null, changed };
}
