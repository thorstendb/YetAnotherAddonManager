// Copyright (c) 2026 thorstendb
// SPDX-License-Identifier: MIT
/**
 * What a library present more than once means, in words for the hygiene
 * dialog and the log.  "More than once" happens in two ways that ESO treats
 * completely differently:
 *
 *  - A copy with its own manifest (Host/Libs/LibFoo/LibFoo.txt) is an addon
 *    to ESO.  Of several addons with the same name it loads exactly one: the
 *    highest AddOnVersion, or — without that header — whichever it finds
 *    first on disk.  The other copies never run.
 *  - A copy the host lists in its own manifest (libs/LibFoo/LibFoo.lua) is
 *    plain code of the host.  ESO does not know it is a library: it always
 *    runs, in addition to the standalone one.  Whether the two collide is up
 *    to the library — LibStub arbitrates only when both copies register
 *    through it, and current libraries no longer do.
 *
 * YAAM never deletes files inside another addon: the host loads them by name,
 * and whether it still works without them depends on its code.
 */
import { BundledLibReport, EmbeddedLibLocation } from './types';

export type BundledLibTone = 'attention' | 'warn' | 'info';

export interface BundledLibAdvice {
  tone: BundledLibTone;
  /** What is the case */
  summary: string;
  /** Why it matters or not, and what — if anything — to do */
  reason: string;
}

const hostsOf = (copies: EmbeddedLibLocation[]) => [...new Set(copies.map((e) => e.parent))];

const copyVersion = (e: EmbeddedLibLocation) => (e.versionUnknown
  ? 'version unreadable'
  : `v${e.version || e.addonVersion || '?'}${e.versionFromLibStub ? ' via LibStub' : ''}`);

const copiesText = (copies: EmbeddedLibLocation[]) => copies.map((e) => `${e.parent} (${copyVersion(e)})`).join(', ');

/**
 * @param hasFix whether the dialog offers a fix for this library (an update of
 *               the standalone copy, or a maintained replacement of the host)
 */
export function adviseBundledLib(b: BundledLibReport, hasFix: boolean): BundledLibAdvice {
  const own = `v${b.standaloneVersion || b.standaloneAddonVersion || '?'}`;

  if (b.brokenRegistration) {
    const hosts = hostsOf(b.embedded.filter((e) => e.placeholderVersion)).join(', ');
    return {
      tone: 'attention',
      summary: `${b.name} — ${hosts} registers its own copy with an unfilled version placeholder. `
        + `The current ${b.name} (${own}) then cannot initialize its handlers.`,
      reason: hasFix
        ? `A maintained replacement for ${hosts} is offered below.`
        : `No maintained replacement in the catalog — only the author of ${hosts} can fix it.`,
    };
  }

  // Copies a host loads from its own file list: they always run
  const loaded = b.embedded.filter((e) => e.viaFileList);
  if (loaded.length > 0) {
    const hostNames = hostsOf(loaded);
    const hosts = hostNames.join(', ');
    const verb = hostNames.length === 1 ? 'loads' : 'load';
    if (b.standaloneOutdated) {
      return {
        tone: 'attention',
        summary: `${b.name} — your standalone copy (${own}) is OLDER than the one ${copiesText(loaded)} ${verb}.`,
        reason: hasFix ? 'Updating it is offered below.' : `${b.name} is not in the catalog — update it by hand.`,
      };
    }
    if (!b.versionMismatch) {
      return {
        tone: 'info',
        summary: `${b.name} ${own} — ${hosts} also ${verb} an identical copy.`,
        reason: 'The same code runs twice. Nothing to do.',
      };
    }
    if (b.name === 'LibAddonMenu-2.0' && loaded.some((e) => e.usesLibStub)) {
      // Verified against real files: both versions define their controls in
      // the one global LAMCreateControl table, each with its own registry
      return {
        tone: 'attention',
        summary: `${b.name} — ${copiesText(loaded)} ${verb} an old second copy next to yours (${own}).`,
        reason: `Unless something loads LibStub before your ${b.name}, the old copy starts as a second instance `
          + `and its controls replace the current ones in every addon's settings panel. `
          + `YAAM never deletes files inside another addon — `
          + (hasFix ? `a maintained replacement for ${hosts} is offered below.` : `update or replace ${hosts}.`),
      };
    }
    return {
      tone: 'warn',
      summary: `${b.name} — ${copiesText(loaded)} ${verb} its own copy in addition to yours (${own}); both run.`,
      reason: `ESO cannot merge a copy that an addon loads from its own folder, and YAAM never deletes files `
        + `inside another addon. Often harmless — if ${b.name} misbehaves, `
        + (hasFix ? `switch ${hosts} to the maintained replacement offered below.` : `update or replace ${hosts}.`),
    };
  }

  // Only copies with their own manifest: ESO picks one of them
  const hosts = hostsOf(b.embedded).join(', ');
  if (!b.versionMismatch) {
    return {
      tone: 'info',
      summary: `${b.name} ${own} — also inside ${hosts}, same version.`,
      reason: 'ESO loads only one copy of an addon. Nothing to do.',
    };
  }
  const numbered = b.standaloneAddonVersion > 0 && b.embedded.every((e) => e.addonVersion > 0);
  if (!numbered) {
    return {
      tone: 'warn',
      summary: `${b.name} — your copy (${own}) and ${copiesText(b.embedded)} differ.`,
      reason: 'ESO loads only one copy of an addon, but without an AddOnVersion header it takes whichever it finds first on disk.'
        + (hasFix ? ' Updating your standalone copy is offered below.' : ''),
    };
  }
  if (b.standaloneOutdated) {
    const newest = b.embedded.reduce((a, e) => (e.addonVersion > a.addonVersion ? e : a));
    return {
      tone: 'warn',
      summary: `${b.name} — your standalone copy (${own}) is older than the one inside ${newest.parent} (${copyVersion(newest)}).`,
      reason: `ESO loads only the copy with the highest AddOnVersion — the one inside ${newest.parent}.`
        + (hasFix ? ' Updating yours is offered below.' : ''),
    };
  }
  return {
    tone: 'info',
    summary: `${b.name} ${own} — older copies inside ${hosts}.`,
    reason: 'ESO loads only the copy with the highest AddOnVersion — yours. Nothing to do.',
  };
}

const TONE_ORDER: Record<BundledLibTone, number> = { attention: 0, warn: 1, info: 2 };

/** Most urgent first */
export function byTone<T extends { advice: BundledLibAdvice }>(a: T, b: T): number {
  return TONE_ORDER[a.advice.tone] - TONE_ORDER[b.advice.tone];
}
