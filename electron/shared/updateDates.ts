// Copyright (c) 2026 thorstendb
// SPDX-License-Identifier: MIT
/**
 * Version strings checked against publication dates.
 *
 * A version that reads OLDER is no proof of a downgrade: forks restart or
 * re-format their numbering ("HideHousePreviews (Updated)" 3.0.5 from 2022
 * after the original's 3.0.25 from 2019), and authors switch schemes.  When
 * the dates say the opposite, YAAM neither offers the release as a confirmed
 * update nor hides it: it lists it as an UNCERTAIN MATCH — never preselected,
 * never installed by the unattended start-up update — for the user to decide.
 *
 * All dates are epoch seconds (catalog upload dates, manifest mtimes).
 */
import { AddonInfo, compareVersionStrings, parseVersionParts, versionsDigitEqual } from './types';

/**
 * Slack for a manifest mtime used as the installed date.  The mtime
 * approximates the install time, but Finder extraction preserves ZIP-internal
 * times which predate the catalog publish by up to the author's
 * pack-to-upload delay — only a catalog date clearly AFTER it counts.
 */
export const MTIME_UPDATE_SLACK_SECONDS = 48 * 3600;

/**
 * The candidate's version reads older than the installed one, but the
 * candidate was published later.  `slackSeconds` widens the installed date
 * when it is only approximate (a manifest mtime, not a catalog date).
 */
export function publishedLaterButOlder(
  installedVersion: string,
  candidateVersion: string,
  candidateDate: number | undefined,
  installedDate: number | undefined,
  slackSeconds = 0,
): boolean {
  if (!candidateDate || !installedDate || candidateDate <= installedDate + slackSeconds) return false;
  const installed = installedVersion.trim();
  const candidate = candidateVersion.trim();
  if (!installed || !candidate || installed === candidate || versionsDigitEqual(installed, candidate)) return false;
  return compareVersionStrings(candidate, installed) < 0;
}

/** One side of an uncertain match: a version and the date it is judged by. */
export interface DatedVersion {
  version: string;
  /** Epoch seconds */
  date: number;
  /** The date is the manifest's file date, not a publication date */
  fromFiles?: boolean;
}

/**
 * How the candidate's version reads against the installed one.  'incomparable':
 * the numbering schemes differ ("3.1.0" vs "5.1"), the versions decide nothing.
 */
export type VersionReading = 'older' | 'incomparable';

/**
 * The dates an uncertain match rests on.  The dates are its cause, so every
 * surface that shows the match shows them too (describeUncertainDates).
 */
export interface UncertainDates {
  installed: DatedVersion;
  candidate: DatedVersion;
  candidateReads: VersionReading;
}

type LocalRelease = Pick<AddonInfo, 'version' | 'manifestMtime' | 'yaamMeta'>;

/**
 * The installed release, dated as precisely as possible: the catalog release
 * YAAM installed while the files are unchanged; otherwise the manifest's
 * version and file date (fromFiles — only approximate, use the slack).
 */
export function installedRelease(local: LocalRelease): { version: string; date?: number; fromFiles: boolean } {
  const meta = local.yaamMeta;
  if (meta?.catalogVersion && meta.catalogDate && (!meta.localVersion || meta.localVersion === local.version)) {
    return { version: meta.catalogVersion, date: meta.catalogDate, fromFiles: false };
  }
  return { version: local.version, date: local.manifestMtime, fromFiles: true };
}

/**
 * Both dates of an uncertain match, or undefined when one is unknown.
 * `candidateReads`: how the candidate's version compares to the installed one.
 */
export function datedPair(
  installed: { version: string; date?: number; fromFiles?: boolean },
  candidate: { version: string; date?: number },
  candidateReads: VersionReading = 'older',
): UncertainDates | undefined {
  if (!installed.date || !candidate.date) return undefined;
  return {
    installed: { version: installed.version, date: installed.date, ...(installed.fromFiles ? { fromFiles: true } : {}) },
    candidate: { version: candidate.version, date: candidate.date },
    candidateReads,
  };
}

/**
 * An installed addon against a catalog release: does the release read older
 * although it was published later?  Returns the two dates that say so.
 */
export function catalogUncertainDates(
  local: LocalRelease,
  catalog: { version: string; date: number },
): UncertainDates | undefined {
  const r = installedRelease(local);
  const slack = r.fromFiles ? MTIME_UPDATE_SLACK_SECONDS : 0;
  if (!publishedLaterButOlder(r.version, catalog.version, catalog.date, r.date, slack)) return undefined;
  return datedPair(r, catalog);
}

export function catalogPublishedLaterButOlder(
  local: LocalRelease,
  catalog: { version: string; date: number },
): boolean {
  return !!catalogUncertainDates(local, catalog);
}

/**
 * Two CATALOG versions — independent entries for one folder.  Like
 * compareVersionStrings, except that a prefix ("1.5" vs "1.5.1") compares
 * normally as the same line with a segment added.  compareVersionStrings keeps
 * a prefix inconclusive on purpose: against a manifest it is the typical stale
 * header (LibQRCode's "1.0" next to the catalog's "1.0.8").  Versions an author
 * typed into the catalog have no such stale header.
 */
export function compareCatalogVersions(a: string, b: string, catalogDateEpoch?: number): number {
  const pa = parseVersionParts(a.trim());
  const pb = parseVersionParts(b.trim());
  if (!pa.isDate && !pb.isDate && pa.parts.length !== pb.parts.length) {
    const [shorter, longer] = pa.parts.length < pb.parts.length ? [pa, pb] : [pb, pa];
    if (shorter.parts.length > 0 && shorter.parts.every((p, i) => p === longer.parts[i])) {
      return compareVersionStrings(a, b); // no scheme-change heuristics: plain part comparison
    }
  }
  return compareVersionStrings(a, b, catalogDateEpoch);
}

export type ReplacementVerdict = 'newer' | 'uncertain' | 'not-newer';

/**
 * Another catalog entry that targets the same folder as the current match.
 * Two entries have independent version histories, so version and date are
 * both evidence:
 *   newer      — its version reads newer and it is not older by date
 *   uncertain  — published later, but its version reads older (the maintained
 *                fork of an abandoned original) or is incomparable
 *   not-newer  — published earlier, whatever its version says, or reads older
 *                and is older: nothing to offer.  "Reads newer but published
 *                earlier" is the abandoned original next to its fork ("3.0.25"
 *                from 2019 vs "3.0.5" from 2022): offered even as uncertain,
 *                the two swapped places on every Update All
 */
export function replacementVerdict(
  current: { version: string; date: number },
  candidate: { version: string; date: number },
): ReplacementVerdict {
  if (!current.version) return 'newer';
  const datesKnown = !!current.date && !!candidate.date;
  if (compareCatalogVersions(current.version, candidate.version, candidate.date) < 0) {
    return datesKnown && candidate.date < current.date ? 'not-newer' : 'newer';
  }
  return datesKnown && candidate.date > current.date ? 'uncertain' : 'not-newer';
}

/** The dates behind an uncertain replacement, or undefined when it is none. */
export function replacementUncertainDates(
  current: { version: string; date: number },
  candidate: { version: string; date: number },
): UncertainDates | undefined {
  if (replacementVerdict(current, candidate) !== 'uncertain') return undefined;
  const cmp = compareCatalogVersions(current.version, candidate.version, candidate.date);
  return datedPair(current, candidate, cmp > 0 ? 'older' : 'incomparable');
}

// ─── Display ───

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "29 Jun 2022" (local time), as the catalog shows its dates. */
export function formatEpochDate(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** The date next to a version in a list: "29 Jun 2022", or "files 3 Mar 2024". */
export function shortDate(side: DatedVersion): string {
  return (side.fromFiles ? 'files ' : '') + formatEpochDate(side.date);
}

/**
 * One sentence that names both dates and how they relate to the versions —
 * an uncertain match is always published later than what is installed:
 * "v3.0.5 was published 29 Jun 2022, after v3.0.25 (published 26 Jan 2019),
 *  although its version reads older."
 */
export function describeUncertainDates(d: UncertainDates): string {
  const installed = d.installed.fromFiles
    ? `the files of your v${d.installed.version} (dated ${formatEpochDate(d.installed.date)})`
    : `v${d.installed.version} (published ${formatEpochDate(d.installed.date)})`;
  const versions = d.candidateReads === 'incomparable'
    ? 'but the two version numbers follow different schemes and cannot be compared'
    : `although its version reads ${d.candidateReads}`;
  return `v${d.candidate.version} was published ${formatEpochDate(d.candidate.date)}, `
    + `after ${installed}, ${versions}.`;
}

/** What an uncertain match can mean — appended to describeUncertainDates. */
export const UNCERTAIN_ADVICE = 'It may be a fork, a new numbering scheme, or a real downgrade. Check before installing.';
