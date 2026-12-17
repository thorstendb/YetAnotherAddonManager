// Copyright (c) 2026 thorstendb
// SPDX-License-Identifier: MIT
/**
 * Superfluous data inside the SavedVariables of INSTALLED addons.
 *
 * The game parses every SavedVariables file of every loaded addon at each
 * login and /reloadui, so dead data costs load time on every character.  The
 * orphaned-file cleanup only removes files of uninstalled addons; this finds
 * ballast inside files that are still in use.
 *
 * Only data no addon reads again is offered.  Never touched: the game's own
 * ZO_* files, and Master Merchant's sales databases (GS00Data…GS17Data) —
 * their size is governed by Master Merchant's own history settings.
 *
 * Deliberately NOT offered: data per character or per server.  Nothing on disk
 * says which characters still exist or where the player plays —
 * AddOnSettings.txt has a "#World-Name" section only for characters whose
 * addons were switched individually, so most live characters have none.
 * Judging by those sections once listed six of eight live characters as
 * "deleted", and one "Select all" reset their settings in every addon.
 */
import { SvBallastFinding } from './shared/types';
import { SvNode, parseSavedVars, removalRange, selectPath } from './svParse';

export interface RuleHit {
  findingId: string;
  label: string;
  detail: string;
  defaultSelected: boolean;
  nodes: SvNode[];
}

interface BallastRule {
  /** File the rule is limited to (with .lua); every file when omitted */
  file?: string;
  /** Cheap byte test: a file containing none of these is not even parsed */
  markers: string[];
  collect: (roots: SvNode[]) => RuleHit[];
}

const EXCLUDED_FILE = /^(ZO_.*|GS\d\dData)\.lua$/i;

const RULES: BallastRule[] = [
  {
    // CraftStore records every item a character ever owned and only clears the
    // counts, never the entry — tens of thousands of empty tables after a while
    file: 'CraftStoreFixedAndImproved.lua',
    markers: ['"storage"'],
    collect: (roots) => [{
      findingId: 'craftstore-empty-storage',
      label: 'CraftStore: empty inventory entries',
      detail: 'Items none of your characters owns anymore. CraftStore never removes them and re-adds an entry when an item shows up again.',
      defaultSelected: true,
      nodes: selectPath(roots, ['CraftStore_Account', '*', '*', '*', '*', 'storage', '*'])
        .filter((n) => n.children !== undefined && n.children.length === 0),
    }],
  },
  {
    file: 'LibDebugLogger.lua',
    markers: ['LibDebugLoggerLog'],
    collect: (roots) => [{
      findingId: 'libdebuglogger-log',
      label: 'LibDebugLogger: log entries from earlier sessions',
      detail: 'Only needed to send a log to an addon author. LibDebugLogger starts a new log right away.',
      defaultSelected: true,
      nodes: selectPath(roots, ['LibDebugLoggerLog', '*']),
    }],
  },
];

const LAST_CHARACTER_NAME = /\["\$LastCharacterName"\]\s*=\s*"([^"]*)"/g;

/** Character names a SavedVariables file records ($LastCharacterName) */
export function lastCharacterNames(buf: Uint8Array): string[] {
  const text = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString('utf-8');
  return [...new Set([...text.matchAll(LAST_CHARACTER_NAME)].map((m) => m[1]))];
}

/** Files no rule ever touches */
export function isBallastExcluded(file: string): boolean {
  return EXCLUDED_FILE.test(file);
}

/** Ballast in one file, each hit with the entries it would remove */
export function collectBallast(file: string, buf: Uint8Array): RuleHit[] {
  if (isBallastExcluded(file)) return [];
  const view = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const rules = RULES.filter((r) => (!r.file || r.file.toLowerCase() === file.toLowerCase())
    && r.markers.some((m) => view.includes(m)));
  if (rules.length === 0) return [];
  const roots = parseSavedVars(buf);
  return rules.flatMap((r) => r.collect(roots)).filter((h) => h.nodes.length > 0);
}

/** Merge per-file hits into findings, sized by the bytes each would cut */
export function summarizeBallast(perFile: { file: string; buf: Uint8Array; hits: RuleHit[] }[]): SvBallastFinding[] {
  const findings = new Map<string, SvBallastFinding>();
  for (const { file, buf, hits } of perFile) {
    for (const hit of hits) {
      const f = findings.get(hit.findingId) ?? {
        id: hit.findingId, label: hit.label, detail: hit.detail, files: [], count: 0, bytes: 0,
        defaultSelected: hit.defaultSelected,
      };
      f.files.push(file);
      f.count += hit.nodes.length;
      for (const n of hit.nodes) {
        const [from, to] = removalRange(buf, n);
        f.bytes += to - from;
      }
      findings.set(hit.findingId, f);
    }
  }
  return [...findings.values()].sort((a, b) => b.bytes - a.bytes);
}
