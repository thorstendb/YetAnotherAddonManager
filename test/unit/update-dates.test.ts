// Copyright (c) 2026 thorstendb
// SPDX-License-Identifier: MIT
/**
 * Version strings checked against publication dates: a release whose version
 * reads OLDER but that was published LATER is an uncertain match — neither a
 * confirmed update nor silently hidden.
 */
import { describe, it, expect } from 'vitest';
import {
  MTIME_UPDATE_SLACK_SECONDS, UNCERTAIN_ADVICE, catalogPublishedLaterButOlder, catalogUncertainDates, compareCatalogVersions, datedPair,
  describeUncertainDates, formatEpochDate, publishedLaterButOlder, replacementUncertainDates, replacementVerdict, shortDate,
} from '../../electron/shared/updateDates';
import { compareVersionStrings } from '../../electron/shared/types';
import { uncertainTitle } from '../../src/components/UpdateAllDialog';

// Real catalog entries for the folder HideHousePreview
const ORIGINAL = { version: '3.0.25', date: 1548514666 }; // 2019-01-26, abandoned
const FORK = { version: '3.0.5', date: 1656513140 };      // 2022-06-29, "HideHousePreviews (Updated)"
const DAY = 86400;

describe('publishedLaterButOlder', () => {
  it('a fork that restarted its numbering: reads older, published later', () => {
    expect(publishedLaterButOlder(ORIGINAL.version, FORK.version, FORK.date, ORIGINAL.date)).toBe(true);
  });

  it('a real downgrade: reads older and is older', () => {
    expect(publishedLaterButOlder(FORK.version, '3.0.1', FORK.date - DAY, FORK.date)).toBe(false);
  });

  it('a newer version is no uncertain match — it is an update', () => {
    expect(publishedLaterButOlder('1.0', '2.0', 2000, 1000)).toBe(false);
  });

  it('the same version (also across formats) is a re-publish, handled elsewhere', () => {
    expect(publishedLaterButOlder('1.2', '1.2', 2000, 1000)).toBe(false);
    expect(publishedLaterButOlder('1.03', '1.0.3', 2000, 1000)).toBe(false);
  });

  it('needs both dates', () => {
    expect(publishedLaterButOlder('3.0.25', '3.0.5', FORK.date, undefined)).toBe(false);
    expect(publishedLaterButOlder('3.0.25', '3.0.5', undefined, ORIGINAL.date)).toBe(false);
  });

  it('honours slack for an approximate installed date', () => {
    const mtime = 1_000_000;
    expect(publishedLaterButOlder('3.0.25', '3.0.5', mtime + DAY, mtime, MTIME_UPDATE_SLACK_SECONDS)).toBe(false);
    expect(publishedLaterButOlder('3.0.25', '3.0.5', mtime + 3 * DAY, mtime, MTIME_UPDATE_SLACK_SECONDS)).toBe(true);
  });
});

describe('replacementVerdict', () => {
  it('the maintained fork of an abandoned original is an uncertain replacement', () => {
    expect(replacementVerdict(ORIGINAL, FORK)).toBe('uncertain');
  });

  it('the abandoned original is never offered for its fork (reads newer, published earlier)', () => {
    // "3.0.25" reads newer than "3.0.5".  Offered — even as uncertain — the two
    // swapped places on every Update All (fork installed 14:11, original 14:15)
    expect(replacementVerdict(FORK, ORIGINAL)).toBe('not-newer');
    expect(replacementUncertainDates(FORK, ORIGINAL)).toBeUndefined();
  });

  it('no ping-pong: of two entries for one folder, at most one is offered for the other', () => {
    expect(replacementVerdict(ORIGINAL, FORK)).toBe('uncertain');
    expect(replacementVerdict(FORK, ORIGINAL)).toBe('not-newer');
    // a fork older than the original's last release is not offered either
    expect(replacementVerdict({ version: '1.9', date: FORK.date }, { version: '1.9.1', date: ORIGINAL.date })).toBe('not-newer');
  });

  it('a replacement that reads newer and is newer stays a replacement', () => {
    expect(replacementVerdict({ version: '1.0', date: 1000 }, { version: '2.0', date: 2000 })).toBe('newer');
    expect(replacementVerdict({ version: '1.0', date: 0 }, { version: '2.0', date: 2000 })).toBe('newer');
  });

  it('reads older and is older: nothing to offer', () => {
    expect(replacementVerdict({ version: '2.0', date: 2000 }, { version: '1.0', date: 1000 })).toBe('not-newer');
  });

  it('no version on the current match: offered as before', () => {
    expect(replacementVerdict({ version: '', date: 2000 }, { version: '1.0', date: 1000 })).toBe('newer');
  });
});

describe('compareCatalogVersions', () => {
  const DATE = 1741737600;

  it('a prefix is the same line with a segment added: "1.5" < "1.5.1"', () => {
    expect(compareCatalogVersions('1.5', '1.5.1', DATE)).toBeLessThan(0);
    expect(compareCatalogVersions('1.5.1', '1.5', DATE)).toBeGreaterThan(0);
    expect(compareCatalogVersions('49', '49.0.1', DATE)).toBeLessThan(0);
    expect(compareCatalogVersions('1.5', '1.5.0', DATE)).toBe(0);
  });

  it('against a manifest the prefix stays inconclusive (LibQRCode never bumps "1.0")', () => {
    expect(compareVersionStrings('1.0', '1.0.8', 1751476805)).toBe(0);
  });

  it('a real scheme change stays inconclusive', () => {
    expect(compareCatalogVersions('3.1.0', '5.1', DATE)).toBe(0);
    expect(compareCatalogVersions('1.5', '1.4.9', DATE)).toBe(0);
    expect(compareCatalogVersions('49', '3.16.5', DATE)).toBe(0);
  });

  it('otherwise identical to compareVersionStrings', () => {
    for (const [a, b] of [['3.0.25', '3.0.5'], ['2025.08.08', '3.1'], ['1.2-beta', '1.2.3'], ['2.0 r41', '2.0 r42']]) {
      expect(Math.sign(compareCatalogVersions(a, b, DATE))).toBe(Math.sign(compareVersionStrings(a, b, DATE)));
    }
  });
});

describe('replacementVerdict with a prefix', () => {
  it('BindAll 1.5 (2021) → 1.5.1 (2025) is a plain replacement, not uncertain', () => {
    const current = { version: '1.5', date: 1622851200 };
    const candidate = { version: '1.5.1', date: 1741737600 };
    expect(replacementVerdict(current, candidate)).toBe('newer');
    expect(replacementUncertainDates(current, candidate)).toBeUndefined();
  });
});

describe('catalogPublishedLaterButOlder', () => {
  it('a tracked, unchanged install is judged by the release YAAM installed', () => {
    const local = {
      version: '3.0.25', manifestMtime: FORK.date + DAY, // mtime would say "not later"
      yaamMeta: { catalogVersion: '3.0.25', catalogDate: ORIGINAL.date, localVersion: '3.0.25' },
    } as Parameters<typeof catalogPublishedLaterButOlder>[0];
    expect(catalogPublishedLaterButOlder(local, FORK)).toBe(true);
  });

  it('a folder changed outside YAAM falls back to the manifest mtime with slack', () => {
    const local = {
      version: '3.0.30', manifestMtime: FORK.date + DAY,
      yaamMeta: { catalogVersion: '3.0.25', catalogDate: ORIGINAL.date, localVersion: '3.0.25' },
    } as Parameters<typeof catalogPublishedLaterButOlder>[0];
    expect(catalogPublishedLaterButOlder(local, FORK)).toBe(false);
    expect(catalogPublishedLaterButOlder({ ...local, manifestMtime: ORIGINAL.date }, FORK)).toBe(true);
  });

  it('an untracked folder uses the manifest mtime', () => {
    expect(catalogPublishedLaterButOlder({ version: '3.0.25', manifestMtime: ORIGINAL.date, yaamMeta: undefined }, FORK)).toBe(true);
    expect(catalogPublishedLaterButOlder({ version: '3.0.25', manifestMtime: undefined, yaamMeta: undefined }, FORK)).toBe(false);
  });
});

// The dates are the cause of every uncertain match, so they are shown with it
describe('uncertain match dates', () => {
  it('a tracked install names the publication date of the installed release', () => {
    const local = {
      version: '3.0.25', manifestMtime: FORK.date + DAY,
      yaamMeta: { catalogVersion: '3.0.25', catalogDate: ORIGINAL.date, localVersion: '3.0.25' },
    } as Parameters<typeof catalogUncertainDates>[0];
    expect(catalogUncertainDates(local, FORK)).toEqual({ installed: ORIGINAL, candidate: FORK, candidateReads: 'older' });
  });

  it('an untracked folder names its file date', () => {
    const d = catalogUncertainDates({ version: '3.0.25', manifestMtime: ORIGINAL.date, yaamMeta: undefined }, FORK);
    expect(d).toEqual({ installed: { ...ORIGINAL, fromFiles: true }, candidate: FORK, candidateReads: 'older' });
    expect(shortDate(d!.installed)).toBe('files 26 Jan 2019');
    expect(shortDate(d!.candidate)).toBe('29 Jun 2022');
  });

  it('no dates when the match is not uncertain', () => {
    expect(catalogUncertainDates({ version: '3.0.25', manifestMtime: FORK.date + DAY, yaamMeta: undefined }, FORK)).toBeUndefined();
    expect(replacementUncertainDates({ version: '1.0', date: 1000 }, { version: '2.0', date: 2000 })).toBeUndefined();
    expect(datedPair({ version: '1.0' }, FORK)).toBeUndefined();
  });

  it('the fork of an abandoned original: published after it, reads older', () => {
    const d = replacementUncertainDates(ORIGINAL, FORK)!;
    expect(describeUncertainDates(d)).toBe(
      'v3.0.5 was published 29 Jun 2022, after v3.0.25 (published 26 Jan 2019), although its version reads older.',
    );
  });

  it('incomparable numbering schemes are not called "reads older"', () => {
    // "Elm's Markers" 3.1.0 → "Elm's Markers U51" 5.1: two vs. three segments
    const d = replacementUncertainDates({ version: '3.1.0', date: ORIGINAL.date }, { version: '5.1', date: FORK.date })!;
    expect(d.candidateReads).toBe('incomparable');
    expect(describeUncertainDates(d)).toBe(
      'v5.1 was published 29 Jun 2022, after v3.1.0 (published 26 Jan 2019), '
        + 'but the two version numbers follow different schemes and cannot be compared.',
    );
  });

  it('a file date is called one', () => {
    const d = datedPair({ version: '1.2', date: ORIGINAL.date, fromFiles: true }, { version: '1.1', date: FORK.date })!;
    expect(describeUncertainDates(d)).toBe(
      'v1.1 was published 29 Jun 2022, after the files of your v1.2 (dated 26 Jan 2019), although its version reads older.',
    );
  });

  it('formats like the catalog dates', () => {
    expect(formatEpochDate(ORIGINAL.date)).toBe('26 Jan 2019');
  });

  it('the Update All tooltip leads with the dates', () => {
    const uncertainDates = replacementUncertainDates(ORIGINAL, FORK);
    expect(uncertainTitle({ uncertainDates })).toBe(
      `Uncertain match — ${describeUncertainDates(uncertainDates!)} ${UNCERTAIN_ADVICE}`,
    );
    expect(uncertainTitle({})).toBe(`Uncertain match — ${UNCERTAIN_ADVICE}`);
  });
});
