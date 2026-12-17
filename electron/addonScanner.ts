// Copyright (c) 2026 thorstendb
// SPDX-License-Identifier: MIT
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { AddonInfo, DependencyRef, ColorSegment, FileStamp, YaamAddonEntry, BundledLibReport,
  compareVersionStrings, versionsDigitEqual } from './shared/types';
// Re-exported for existing importers — the shapes are shared with the renderer
export type { BundledLibReport, EmbeddedLibLocation } from './shared/types';
import { loadDatabase, saveDatabase, YaamDatabase, readMarkerFile, writeMarkerFile, backupTrackingState } from './yaamDatabase';
import { loadMinionData } from './minionData';
import { canEnterDir } from './shared/fsWalk';
import { writeJsonAtomic } from './shared/atomicWrite';

/**
 * Parse color codes from a string.
 * Format: |cHHHHHH starts coloring (6 hex digits RRGGBB), |r resets to default.
 * Returns an array of ColorSegment for rich display.
 */
export function parseColorCodes(raw: string): { plain: string; segments: ColorSegment[] } {
  const segments: ColorSegment[] = [];
  let plain = '';
  let currentColor: string | undefined = undefined;
  let buffer = '';
  let i = 0;

  while (i < raw.length) {
    if (raw[i] === '|' && i + 1 < raw.length) {
      if (raw[i + 1] === 'c' && i + 8 <= raw.length) {
        if (buffer) {
          segments.push({ text: buffer, color: currentColor });
          plain += buffer;
          buffer = '';
        }
        const hex = raw.substring(i + 2, i + 8);
        if (/^[0-9a-fA-F]{6}$/.test(hex)) {
          currentColor = '#' + hex;
          i += 8;
          continue;
        }
      } else if (raw[i + 1] === 'r') {
        if (buffer) {
          segments.push({ text: buffer, color: currentColor });
          plain += buffer;
          buffer = '';
        }
        currentColor = undefined;
        i += 2;
        continue;
      }
    }
    buffer += raw[i];
    i++;
  }

  if (buffer) {
    segments.push({ text: buffer, color: currentColor });
    plain += buffer;
  }

  return { plain, segments };
}

/**
 * Try to extract a download URL from the manifest content.
 */
function extractDownloadUrl(content: string, folderName: string, title?: string): string {
  const urls = content.match(/https?:\/\/(?:www\.)?esoui\.com\/downloads\/info\d+-[^\s"'<>]+\.html/gi);
  if (!urls || urls.length === 0) return '';

  // Manifests often list their DEPENDENCIES' ESOUI URLs (e.g. WritWorthy links
  // LibAddonMenu, LibPrice, …).  Blindly taking the first URL would match the
  // addon to the wrong catalog entry.  Prefer a URL whose slug resembles this
  // addon's own folder name or title.
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const targets = [norm(folderName), title ? norm(title) : ''].filter(Boolean);
  for (const url of urls) {
    const slug = url.match(/\/info\d+-([^\s"'<>]+)\.html/i)?.[1] ?? '';
    const ns = norm(slug);
    if (ns && targets.some((t) => ns.includes(t) || t.includes(ns))) return url;
  }
  // No slug matches: a single URL is most likely still a self-link with a
  // renamed slug — keep it.  Multiple non-matching URLs are almost certainly
  // a dependency list — trusting any of them would be wrong.
  return urls.length === 1 ? urls[0] : '';
}

/**
 * Parse a dependency string like "LibAddonMenu-2.0>=38 LibCustomMenu>=730 LibDataEncode"
 * into structured DependencyRef objects.
 */
function parseDependencies(raw: string): DependencyRef[] {
  if (!raw.trim()) return [];
  return raw
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => {
      const match = token.match(/^(.+?)(?:>=(\d+))?$/);
      if (!match) return { name: token };
      return {
        name: match[1],
        minVersion: match[2] ? parseInt(match[2], 10) : undefined,
      };
    });
}

/**
 * Merge two dependency lists, avoiding duplicates (keep higher minVersion).
 */
function mergeDepLists(base: DependencyRef[], extra: DependencyRef[]): DependencyRef[] {
  const byName = new Map<string, DependencyRef>();
  for (const dep of base) byName.set(dep.name, dep);
  for (const dep of extra) {
    const existing = byName.get(dep.name);
    if (!existing) {
      byName.set(dep.name, dep);
    } else if (dep.minVersion !== undefined) {
      if (existing.minVersion === undefined || dep.minVersion > existing.minVersion) {
        byName.set(dep.name, dep);
      }
    }
  }
  return Array.from(byName.values());
}

/**
 * Parse header lines from an addon manifest file (.txt or .addon).
 * Header lines start with "## Key: Value".
 *
 * The game client recognizes both .txt and .addon extensions.
 * The manifest file MUST be named <FolderName>.txt or <FolderName>.addon
 * where <FolderName> matches the containing directory name exactly –
 * this is the fixed anchor the game uses to discover addons.
 */
function parseManifestHeaders(content: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^##\s*(\w+)\s*:\s*(.*)$/);
    if (match) {
      const key = match[1].trim();
      const value = match[2].trim();
      // Some headers can appear multiple times (e.g. OptionalDependsOn) – merge
      if (headers[key]) {
        headers[key] += ' ' + value;
      } else {
        headers[key] = value;
      }
    }
  }
  return headers;
}

/**
 * Parse the file list from the manifest (non-header, non-comment lines).
 */
function parseFileList(content: string): string[] {
  const files: string[] = [];
  let pastHeaders = false;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('##')) continue;
    if (trimmed.startsWith(';')) continue;
    if (trimmed.startsWith('#') && !pastHeaders) continue;
    if (trimmed === '') { pastHeaders = true; continue; }
    pastHeaders = true;
    files.push(trimmed);
  }
  return files;
}

/**
 * Read and parse a single addon manifest file.
 *
 * @param manifestPath  Full path to the .txt or .addon file
 * @param folderName    The addon's directory name (= primary identifier)
 * @param parentAddon   If this is a sub-addon, the top-level parent's folder name
 * @param addonsRootPath Root AddOns directory (for context)
 */
function parseManifest(
  manifestPath: string,
  folderName: string,
  parentAddon?: string,
  addonsRootPath?: string,
): AddonInfo {
  const content = fs.readFileSync(manifestPath, 'utf-8');
  const headers = parseManifestHeaders(content);
  const files = parseFileList(content);
  const folderPath = path.dirname(manifestPath);
  const manifestExt = path.extname(manifestPath).replace('.', '') as 'txt' | 'addon';
  let manifestMtime: number | undefined;
  try {
    manifestMtime = Math.floor(fs.statSync(manifestPath).mtimeMs / 1000);
  } catch { /* stat failure — hint simply unavailable */ }

  const rawTitle = headers['Title'] || folderName;
  const { plain: title, segments: titleSegments } = parseColorCodes(rawTitle);
  const rawAuthor = headers['Author'] || '';
  const { plain: author, segments: authorSegments } = parseColorCodes(rawAuthor);
  const rawDescription = headers['Description'] || '';
  const { plain: description, segments: descriptionSegments } = parseColorCodes(rawDescription);
  const rawContributors = headers['Contributors'] || '';
  const { plain: contributors, segments: contributorsSegments } = parseColorCodes(rawContributors);
  const downloadUrl = extractDownloadUrl(content, folderName, title);
  // Extract ESOUI catalog UID from URL like "info1346-Name.html"
  const uidMatch = downloadUrl.match(/\/info(\d+)-/);
  const catalogId = uidMatch ? uidMatch[1] : '';

  // Parse dependencies – on PC we merge PCDependsOn into DependsOn
  const baseDeps = parseDependencies(headers['DependsOn'] || '');
  const pcDeps = parseDependencies(headers['PCDependsOn'] || '');
  const mergedDeps = mergeDepLists(baseDeps, pcDeps);

  const optionalDeps = parseDependencies(headers['OptionalDependsOn'] || '');

  const savedVariables = (headers['SavedVariables'] || '')
    .split(/\s+/)
    .filter((s) => s && !s.startsWith('ZO_'));

  // ─── Discover sub-addons (recursive, any depth) ───
  const subAddons: AddonInfo[] = [];
  if (!parentAddon) {
    collectSubAddons(folderPath, folderName, folderName, subAddons);
  }

  // Build the complete SavedVariable name list (self + all sub-addons)
  const allSavedVariableNames = [...savedVariables];
  for (const sub of subAddons) {
    allSavedVariableNames.push(...sub.savedVariables);
  }

  // yaamMeta is injected after scan from the central database, not read per-folder

  return {
    folderName,
    title,
    titleSegments,
    author,
    authorSegments,
    // Version fallback chain: Version → AddOnVersion (as string) → empty
    version: headers['Version'] || (headers['AddOnVersion'] ? headers['AddOnVersion'] : ''),
    addonVersion: headers['AddOnVersion'] ? parseInt(headers['AddOnVersion'], 10) : 0,
    apiVersion: headers['APIVersion'] || '',
    description,
    descriptionSegments,
    isLibrary: (headers['IsLibrary'] || '').toLowerCase() === 'true' || /^Lib[A-Z]/.test(folderName),
    dependsOn: mergedDeps,
    optionalDependsOn: optionalDeps,
    savedVariables,
    contributors,
    contributorsSegments,
    files,
    path: folderPath,
    downloadUrl,
    catalogId,
    // New fields
    subAddons,
    parentAddon,
    manifestType: manifestExt,
    pcDependsOn: pcDeps,
    allSavedVariableNames,
    yaamMeta: undefined, // injected from DB after scan
    yaamMarker: undefined, // injected from .yaam.json after scan
    manifestMtime,
  };
}

/**
 * Locate the manifest file for an addon folder.
 *
 * Both .addon and .txt are valid.  When BOTH exist, the folder usually went
 * through a packaging change (author switched .addon ↔ .txt between releases)
 * and extraction left the OLD manifest behind — blindly preferring one
 * extension would then read a stale version forever (seen with StaggerTracker:
 * leftover .addon said 1.2 while the shipped .txt was 1.3).
 * Rule: the manifest with the higher AddOnVersion wins; tie → newer file.
 */
function resolveManifestPath(folderPath: string, name: string): string | null {
  const addonPath = path.join(folderPath, `${name}.addon`);
  const txtPath = path.join(folderPath, `${name}.txt`);
  const hasAddon = fs.existsSync(addonPath);
  const hasTxt = fs.existsSync(txtPath);
  if (hasAddon && !hasTxt) return addonPath;
  if (!hasAddon && hasTxt) return txtPath;
  if (!hasAddon && !hasTxt) return null;

  const readAddOnVersion = (p: string): number => {
    try {
      const m = fs.readFileSync(p, 'utf-8').match(/^##\s*AddOnVersion\s*:\s*(\d+)/im);
      return m ? parseInt(m[1], 10) : 0;
    } catch {
      return 0;
    }
  };
  const av = readAddOnVersion(addonPath);
  const tv = readAddOnVersion(txtPath);
  if (av !== tv) return av > tv ? addonPath : txtPath;
  try {
    return fs.statSync(addonPath).mtimeMs >= fs.statSync(txtPath).mtimeMs ? addonPath : txtPath;
  } catch {
    return addonPath;
  }
}

/**
 * Recursively scan a directory for sub-addon manifests.
 *
 * A sub-addon is any subfolder (at any depth) that contains
 * <SubFolderName>.txt or <SubFolderName>.addon matching the subfolder's name.
 *
 * Handles structures like:
 *   PersonalAssistant/PersonalAssistantBanking/
 *   HarvestMap/Modules/HarvestMapAD/
 *   MasterMerchant/Libs/GS00Data/
 */
function collectSubAddons(
  dir: string,
  selfName: string,
  topParent: string,
  results: AddonInfo[],
  depth = 0,
  visited: Set<string> = new Set(),
): void {
  if (!canEnterDir(dir, depth, visited)) return;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  // Track already-found names to avoid duplicates from different paths
  const foundNames = new Set(results.map((r) => r.folderName));

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const subName = entry.name;
    if (subName === selfName) continue;
    if (subName.startsWith('.') || subName.startsWith('ZO_')) continue;

    const subDir = path.join(dir, subName);

    // Check for manifest matching the subfolder name
    const manifestPath = resolveManifestPath(subDir, subName);

    if (manifestPath && !foundNames.has(subName)) {
      try {
        const subAddon = parseManifest(manifestPath, subName, topParent);
        results.push(subAddon);
        foundNames.add(subName);
      } catch (err) {
        console.error(`Failed to parse sub-addon manifest ${manifestPath}:`, err);
      }
    }

    // Recurse deeper (e.g. HarvestMap/Modules/HarvestMapAD/)
    collectSubAddons(subDir, selfName, topParent, results, depth + 1, visited);
  }
}

/**
 * Some authors ship a folder that HOLDS addons instead of being one:
 *   ArkadiusTradeTools/ArkadiusTradeTools/ArkadiusTradeTools.txt
 *   HarvestMapData/Modules/HarvestMapAD/HarvestMapAD.txt
 * There is no <Folder>/<Folder>.txt, so the plain rule skips the folder — and
 * with it every addon inside.  The game finds those manifests, so YAAM has to
 * as well: this list drives the installed markers in the catalog, dependency
 * resolution and, worst of all, the SavedVariables cleanup — a missing entry
 * means the SavedVariables of a perfectly healthy addon get offered for
 * deletion (reported for Arkadius' Trade Tools and HarvestMapData).
 *
 * Represented as a container row: the folder itself, carrying what it holds in
 * `subAddons`.  A child with the folder's own name is the main addon and lends
 * the row its title, version and dependencies — which is what makes update
 * detection work for the Arkadius shape.
 *
 * Returns null for folders that hold no manifest at all (plain data folders).
 */
function buildContainerAddon(folderPath: string, folderName: string): AddonInfo | null {
  const subAddons: AddonInfo[] = [];
  // selfName '' on purpose: for a container, a child named like the folder is
  // the main addon — exactly the case the same-name guard skips elsewhere.
  collectSubAddons(folderPath, '', folderName, subAddons);
  if (subAddons.length === 0) return null;

  const main = subAddons.find((s) => s.folderName === folderName);
  const allSavedVariableNames: string[] = [];
  for (const sub of subAddons) allSavedVariableNames.push(...sub.savedVariables);

  return {
    folderName,
    title: main?.title || folderName,
    titleSegments: main?.titleSegments ?? [{ text: folderName }],
    author: main?.author ?? '',
    authorSegments: main?.authorSegments ?? [],
    version: main?.version ?? '',
    addonVersion: main?.addonVersion ?? 0,
    apiVersion: main?.apiVersion ?? '',
    description: main?.description ?? '',
    descriptionSegments: main?.descriptionSegments ?? [],
    isLibrary: main ? main.isLibrary : subAddons.every((s) => s.isLibrary),
    dependsOn: main?.dependsOn ?? [],
    optionalDependsOn: main?.optionalDependsOn ?? [],
    // The folder has no manifest, so it owns no SavedVariables itself — but the
    // full list below must cover the children, or cleanup eats their files.
    savedVariables: [],
    contributors: main?.contributors ?? '',
    contributorsSegments: main?.contributorsSegments ?? [],
    files: main?.files ?? [],
    path: folderPath,
    downloadUrl: main?.downloadUrl ?? '',
    catalogId: main?.catalogId ?? '',
    subAddons,
    parentAddon: undefined,
    manifestType: main?.manifestType ?? 'txt',
    pcDependsOn: main?.pcDependsOn ?? [],
    allSavedVariableNames,
    isContainer: true,
  };
}

/**
 * Scan an AddOns directory and return parsed info for all addons found.
 *
 * Each top-level subfolder may contain a .txt or .addon manifest file
 * whose base name matches the folder name.  The folder name IS the
 * addon identifier used by the game client.
 *
 * Sub-addons (manifests inside subdirectories of a top-level addon) are
 * attached to the parent's `subAddons` array and do NOT appear as separate
 * top-level entries – but they ARE included in `allSavedVariableNames`
 * and can be enumerated via `collectAllAddonNames()`.
 */
export function scanAddonsFolder(addonsPath: string): AddonInfo[] {
  if (!fs.existsSync(addonsPath)) {
    throw new Error(`AddOns folder not found: ${addonsPath}`);
  }

  const entries = fs.readdirSync(addonsPath, { withFileTypes: true });
  const addons: AddonInfo[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const folderName = entry.name;
    if (folderName.startsWith('.') || folderName.startsWith('ZO_')) continue;
    const folderPath = path.join(addonsPath, folderName);

    // Look for manifest: FolderName.addon or FolderName.txt
    const manifestPath = resolveManifestPath(folderPath, folderName);

    if (manifestPath) {
      try {
        addons.push(parseManifest(manifestPath, folderName, undefined, addonsPath));
      } catch (err) {
        console.error(`Failed to parse manifest for ${folderName}:`, err);
      }
    } else {
      // No manifest of its own — may still be a folder holding addons
      const container = buildContainerAddon(folderPath, folderName);
      if (container) addons.push(container);
    }
  }

  // Inject yaamMeta from the central database + detect runtime-created files.
  // If the DB has no entry but a .yaam.json marker exists in the folder,
  // restore the DB entry from it (resilience against DB loss).
  const db = loadDatabase(addonsPath);
  const minionData = loadMinionData(addonsPath);
  let dbChanged = false;
  for (const addon of addons) {
    let entry = db.addons[addon.folderName];

    // Minion's own record, kept as-is for display: it is what Minion shows the
    // user, so a stale one is worth pointing out even when YAAM tracks the
    // folder itself (the bootstrap below only applies to untracked folders).
    const minion = minionData.get(addon.folderName);
    if (minion) addon.minion = { uid: minion.uid, uiVersion: minion.uiVersion };

    // Read .yaam.json marker file from the addon folder
    const marker = readMarkerFile(addonsPath, addon.folderName);
    addon.yaamMarker = marker ?? undefined;

    if (!entry?.esouid && marker) {
      // DB entry missing but marker exists — restore from marker
      entry = {
        esouid: marker.esouid,
        url: '',
        catalogName: marker.catalogName,
        catalogAuthor: '',
        catalogVersion: marker.catalogVersion,
        catalogDate: marker.catalogDate,
        localVersion: marker.localVersion ?? addon.version,
        installedAt: marker.installedAt,
        updatedAt: marker.updatedAt,
        overlays: marker.overlays,
        installedFiles: marker.installedFiles,
        fileStamps: marker.fileStamps,
      };
      db.addons[addon.folderName] = entry;
      dbChanged = true;
    } else if (!entry?.esouid && !marker) {
      // No YAAM tracking at all — check Minion data as a bootstrap source.
      // Minion's uiVersion is the catalog version string at last Minion install,
      // equivalent to YAAM's catalogVersion for Tier 2 update detection.
      const minion = minionData.get(addon.folderName);
      if (minion) {
        const now = new Date().toISOString();
        entry = {
          esouid: minion.uid,
          url: '',
          catalogName: '',
          catalogAuthor: '',
          catalogVersion: minion.uiVersion,
          catalogDate: undefined,
          localVersion: addon.version,
          installedAt: now,
          updatedAt: now,
        };
        db.addons[addon.folderName] = entry;
        // Write a marker file so subsequent scans don't clear catalogVersion
        // (the "DB has entry but no marker → clear" branch would otherwise wipe it).
        writeMarkerFile(addonsPath, addon.folderName, entry);
        dbChanged = true;
      }
    } else if (entry?.esouid && marker && entry.catalogVersion !== marker.catalogVersion) {
      // Marker differs from DB (e.g. after restoring an older backup).
      // The marker lives inside the addon folder and is the ground truth
      // for what is actually on disk.
      entry.catalogVersion = marker.catalogVersion;
      entry.catalogDate = marker.catalogDate;
      if (marker.localVersion) entry.localVersion = marker.localVersion;
      if (marker.overlays) entry.overlays = marker.overlays;
      // The file list and stamps describe the marker's release, not the DB's —
      // a marker without them means "unknown", never "the DB's old list"
      entry.installedFiles = marker.installedFiles;
      entry.fileStamps = marker.fileStamps;
      db.addons[addon.folderName] = entry;
      dbChanged = true;
    } else if (entry?.esouid && entry.catalogVersion && !marker) {
      // DB has a tracked version but no marker file on disk: something other
      // than YAAM rewrote the folder.  Two very different cases:
      //  - the manifest still equals the install anchor and no installed file
      //    is missing → the files are the release YAAM installed, only the
      //    marker was lost (another manager re-extracting the same release
      //    wiped .yaam.json — seen with ImpressiveStats).  Restore the marker.
      //  - anything else (e.g. a backup taken before YAAM tracking) → clear
      //    catalogVersion so the addon falls to Tier 3 best-effort detection.
      const sameRelease = !!entry.localVersion && addon.version === entry.localVersion
        && (!entry.installedFiles?.length
          || compareWithInstallManifest(addonsPath, addon.folderName, entry.installedFiles).missingFiles.length === 0);
      if (sameRelease) {
        console.log(`[YAAM] Restored lost marker of ${addon.folderName} (manifest still "${addon.version}", files complete)`);
        writeMarkerFile(addonsPath, addon.folderName, entry);
      } else {
        entry.catalogVersion = '';
        entry.catalogDate = undefined;
        db.addons[addon.folderName] = entry;
        dbChanged = true;
      }
    } else if (entry?.esouid && !entry.catalogVersion && !marker) {
      // DB entry exists (e.g. from reconciliation) but has no catalogVersion
      // and no marker.  Try to backfill from Minion data so Tier 2 detection
      // works instead of falling to Tier 3 best-effort — but only from a record
      // of the SAME catalog entry (the version of another one means nothing
      // here), and not after the user reset tracking on purpose.
      const minion = minionData.get(addon.folderName);
      if (minion && minion.uid === entry.esouid && !entry.trackingReset) {
        console.log(`[YAAM] Backfill catalogVersion from Minion: ${addon.folderName} → "${minion.uiVersion}" (uid=${minion.uid})`);
        entry.catalogVersion = minion.uiVersion;
        db.addons[addon.folderName] = entry;
        writeMarkerFile(addonsPath, addon.folderName, entry);
        dbChanged = true;
      }
    }

    // Migration: installs from before localVersion tracking have no anchor.
    // Backfill once with the current manifest version — from then on the
    // "files unchanged since install" check works for this addon.
    if (entry?.esouid && !entry.localVersion && addon.version) {
      entry.localVersion = addon.version;
      db.addons[addon.folderName] = entry;
      dbChanged = true;
    }
    // Upgrade marker files written before localVersion existed (one-time).
    if (entry?.esouid && marker && marker.localVersion === undefined && entry.localVersion) {
      writeMarkerFile(addonsPath, addon.folderName, entry);
    }
    // Upgrade marker files written before installedFiles moved into the marker
    // (one-time).  Required for the "central DB is a disposable cache" invariant:
    // every field must be reconstructable from the folders alone.
    if (entry?.esouid && marker && marker.installedFiles === undefined && entry.installedFiles?.length) {
      writeMarkerFile(addonsPath, addon.folderName, entry);
    } else if (entry?.esouid && marker && marker.fileStamps === undefined && entry.fileStamps && Object.keys(entry.fileStamps).length) {
      writeMarkerFile(addonsPath, addon.folderName, entry);
    }

    if (entry?.esouid) {
      addon.yaamMeta = entry;
    }
    // Compare the folder against the install manifest: extra files are
    // runtime-created, missing ones mean the install is damaged — unless the
    // manifest no longer matches the install anchor: then the folder was
    // replaced outside YAAM and the list describes a release that is gone.
    if (entry?.installedFiles) {
      // Files a tracked overlay (language patch) wrote are expected to differ
      const overlayFiles = new Set((entry.overlays ?? []).flatMap((o) => o.installedFiles ?? []));
      const { runtimeFiles, missingFiles, modifiedFiles } =
        compareWithInstallManifest(addonsPath, addon.folderName, entry.installedFiles, entry.fileStamps, overlayFiles);
      if (runtimeFiles.length > 0) {
        addon.runtimeFiles = runtimeFiles;
      }
      const filesUnchanged = !entry.localVersion || addon.version === entry.localVersion;
      if (missingFiles.length > 0 && filesUnchanged) {
        addon.missingFiles = missingFiles;
      }
      if (modifiedFiles.length > 0 && filesUnchanged) {
        addon.modifiedFiles = modifiedFiles;
      }
    }
  }

  // ── Stale-entry cleanup ──
  // DB entries whose folder no longer exists are dead weight and a trap: a
  // later, unrelated addon reusing the same folder name would INHERIT the old
  // identity (wrong esouid, wrong version anchors).  Markers travel inside
  // the folders, so restoring a folder restores its entry — removing stale
  // entries is lossless.  Guarded on a non-empty scan so pointing YAAM at an
  // empty/wrong directory can never wipe the database of the real one.
  if (addons.length > 0) {
    const present = new Set(addons.map((a) => a.folderName));
    for (const key of Object.keys(db.addons)) {
      if (present.has(key)) continue;
      // Folder may still exist without a parseable manifest (broken install,
      // data-only folder) — keep its entry, only true orphans are removed.
      if (fs.existsSync(path.join(addonsPath, key))) continue;
      console.log(`[YAAM] Removing stale DB entry for missing folder: ${key}`);
      delete db.addons[key];
      dbChanged = true;
    }
  }

  if (dbChanged) saveDatabase(db, addonsPath);

  return addons;
}

/**
 * Walk an addon folder recursively and return all file paths relative to the addon root.
 *
 * Bounded by depth, file count and a visited-set: the scan is fully synchronous,
 * so a link loop here does not just slow things down — it wedges the entire
 * Electron main process and every IPC call along with it.
 */
const WALK_MAX_FILES = 50_000;

function walkAddonFolder(
  folderPath: string,
  prefix = '',
  depth = 0,
  visited: Set<string> = new Set(),
  results: string[] = []
): string[] {
  if (results.length >= WALK_MAX_FILES) return results;
  if (!canEnterDir(folderPath, depth, visited)) return results;

  try {
    const entries = fs.readdirSync(folderPath, { withFileTypes: true });
    for (const entry of entries) {
      if (results.length >= WALK_MAX_FILES) {
        console.warn(`[YAAM] Walk truncated at ${WALK_MAX_FILES} files in ${folderPath}`);
        break;
      }
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        // Counted as a plain entry (as before) but never descended into.
        results.push(relPath);
      } else if (entry.isDirectory()) {
        walkAddonFolder(path.join(folderPath, entry.name), relPath, depth + 1, visited, results);
      } else {
        results.push(relPath);
      }
    }
  } catch { /* skip unreadable */ }
  return results;
}

/**
 * Compare an addon folder with the file list of its YAAM install.
 *  - runtimeFiles: present but NOT part of the ZIP (caches, data, configs
 *    that addons store in their own folder)
 *  - missingFiles: part of the ZIP but gone — e.g. an embedded library copy
 *    another manager "deduplicated" away.  The version still reads current,
 *    so without this check nothing would ever offer to repair the folder.
 *  - modifiedFiles: present, but no longer the content the release shipped —
 *    a user's own fix an update would silently overwrite.  Only checked for
 *    files with a stamp; size+mtime gate the hash, so an unchanged folder is
 *    never read (cloud placeholders stay offline).
 * `ignore` holds files a tracked overlay legitimately replaced.
 */
export function compareWithInstallManifest(
  addonsPath: string,
  folderName: string,
  installedFiles: string[],
  fileStamps?: Record<string, FileStamp>,
  ignore?: Set<string>
): { runtimeFiles: string[]; missingFiles: string[]; modifiedFiles: string[] } {
  const folderPath = path.join(addonsPath, folderName);
  if (!fs.existsSync(folderPath)) return { runtimeFiles: [], missingFiles: [], modifiedFiles: [] };
  const installed = installedFiles.map(f => f.replace(/\\/g, '/'));
  const installedSet = new Set(installed);
  const actualFiles = walkAddonFolder(folderPath);
  const actualSet = new Set(actualFiles);
  // YAAM's own marker file is infrastructure, not an addon runtime artifact
  const runtimeFiles = actualFiles.filter(f => f !== '.yaam.json' && !installedSet.has(f));
  // existsSync double-check: the walk is capped and compares case-sensitively,
  // while Windows and macOS file systems usually are not
  const missingFiles = installed.filter(f => !actualSet.has(f) && !fs.existsSync(path.join(folderPath, f)));
  const missingSet = new Set(missingFiles);
  const modifiedFiles: string[] = [];
  for (const f of fileStamps ? installed : []) {
    const stamp = fileStamps![f];
    if (!stamp || missingSet.has(f) || ignore?.has(f)) continue;
    const p = path.join(folderPath, f);
    try {
      const st = fs.statSync(p);
      if (st.size === stamp.size && Math.round(st.mtimeMs) === stamp.mtime) continue;
      if (st.size !== stamp.size || md5OfFile(p) !== stamp.md5) modifiedFiles.push(f);
    } catch { /* unreadable right now — not evidence of a change */ }
  }
  return { runtimeFiles, missingFiles, modifiedFiles };
}

/** MD5 of a file's content (the same digest the catalog uses for its ZIPs) */
export function md5OfFile(p: string): string {
  return crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex');
}

/**
 * Scan only specific addon folders (by name) inside the AddOns directory.
 * Much faster than scanAddonsFolder when only a few folders are needed.
 */
export function scanSpecificAddons(addonsPath: string, folderNames: string[]): AddonInfo[] {
  const addons: AddonInfo[] = [];
  for (const folderName of folderNames) {
    const folderPath = path.join(addonsPath, folderName);
    if (!fs.existsSync(folderPath)) continue;
    const manifestPath = resolveManifestPath(folderPath, folderName);
    if (manifestPath) {
      try {
        addons.push(parseManifest(manifestPath, folderName, undefined, addonsPath));
      } catch { /* skip unparseable */ }
    } else {
      // Same container rule as the full scan — this feeds the post-install
      // version record, so the two must agree on what an addon folder is
      const container = buildContainerAddon(folderPath, folderName);
      if (container) addons.push(container);
    }
  }
  return addons;
}

/** Reconcile result returned to the renderer */
export interface ReconcileResult {
  created: number;
  updated: number;
  details: string[];
  /** The created/updated entries as stored — the renderer adopts them as-is
   *  instead of re-deriving reconciliation rules on its side */
  entries: Record<string, YaamAddonEntry>;
}

/** Match entry sent from the renderer for reconciliation */
export interface ReconcileMatch {
  folderName: string;
  esouid: string;
  name: string;
  author: string;
  version: string;
  url: string;
  /** Catalog date (epoch seconds) at time of match */
  catalogDate: number;
  /** Local addon version from ## Version header */
  localVersion: string;
  /** true when the match is by DB entry or catalogId (high confidence) */
  confident: boolean;
}

/**
 * Reconcile the central YAAM addon database with catalog matches.
 * - Creates entries for addons matched confidently but not yet in DB
 * - Updates entries when catalog data has changed (name, author, version, url)
 * - Updates localVersion from each addon's manifest
 * - Skips low-confidence matches (name-only or dir-only with ambiguity)
 */
export function reconcileYaamMetadata(
  addonsPath: string,
  matches: ReconcileMatch[]
): ReconcileResult {
  const result: ReconcileResult = { created: 0, updated: 0, details: [], entries: {} };
  const now = new Date().toISOString();
  const db = loadDatabase(addonsPath);
  let changed = false;

  for (const m of matches) {
    const existing = db.addons[m.folderName];

    if (!existing) {
      // No DB entry yet — create if confident match.
      // catalogVersion is intentionally left EMPTY for reconciliation-created
      // entries.  We don't know when the user installed this addon, so we
      // can't assume it matches the current catalog version.  An empty
      // catalogVersion signals "never installed/verified by YAAM", which
      // makes the addon eligible for the "possible update" list.
      if (!m.confident) continue;
      db.addons[m.folderName] = {
        esouid: m.esouid,
        url: m.url,
        catalogName: m.name,
        catalogAuthor: m.author,
        catalogVersion: '',
        catalogDate: undefined,
        localVersion: m.localVersion,
        installedAt: now,
        updatedAt: now,
      };
      changed = true;
      result.created++;
      result.entries[m.folderName] = db.addons[m.folderName];
      result.details.push(`Created DB entry for ${m.folderName} → ${m.name} (#${m.esouid})`);
    } else {
      // Existing entry — check if it needs updating.
      // catalogVersion tracks what was current AT INSTALL/UPDATE TIME.
      // It should NOT be bumped to the latest catalog value during reconciliation,
      // because isUpdateAvailable uses (catalogVersion !== current catalog version)
      // to detect that a new version was published since last install.
      // Only update non-catalog fields: esouid, name, author, url, localVersion.
      const needsUpdate =
        existing.esouid !== m.esouid ||
        existing.catalogName !== m.name ||
        existing.catalogAuthor !== m.author ||
        existing.url !== m.url ||
        existing.localVersion !== m.localVersion;

      if (!needsUpdate) continue;

      const changes: string[] = [];
      const idChanged = existing.esouid !== m.esouid;
      if (idChanged) changes.push(`id: ${existing.esouid}→${m.esouid}`);
      if (existing.catalogName !== m.name) changes.push(`name: ${existing.catalogName}→${m.name}`);
      if (existing.localVersion !== m.localVersion) changes.push(`localVer: ${existing.localVersion}→${m.localVersion}`);

      // Install-time anchors are preserved — UNLESS they no longer describe
      // what is on disk:
      //  - identity changed (healed poisoned entry): they described the WRONG
      //    catalog entry → clear, best-effort detection takes over.
      //  - manifest moved away from the anchor: the files were replaced
      //    outside YAAM (Minion, manual copy).  The recorded catalog version
      //    is the OLD release; keeping it while the anchor follows the new
      //    manifest made Tier 2 trust it again and offer an "update" Minion
      //    had already installed.  Re-derive it: manifest equals the CURRENT
      //    catalog version → the files are that release; otherwise unknown
      //    ('' → best-effort, and the cached-release pass can re-anchor it
      //    byte-exactly).
      const filesChangedOutside = !idChanged && !!existing.localVersion && existing.localVersion !== m.localVersion;
      let catalogVersion = idChanged ? '' : existing.catalogVersion;
      let catalogDate = idChanged ? undefined : existing.catalogDate;
      if (filesChangedOutside) {
        const isCurrent = !!m.localVersion
          && (m.localVersion.trim() === m.version.trim() || versionsDigitEqual(m.localVersion, m.version));
        catalogVersion = isCurrent ? m.version : '';
        catalogDate = isCurrent ? (m.catalogDate || undefined) : undefined;
        if (catalogVersion !== existing.catalogVersion) {
          changes.push(`catalogVer: ${existing.catalogVersion || '—'}→${catalogVersion || '— (unknown, files changed outside YAAM)'}`);
        }
      }

      db.addons[m.folderName] = {
        esouid: m.esouid,
        url: m.url,
        catalogName: m.name,
        catalogAuthor: m.author,
        catalogVersion,
        catalogDate,
        localVersion: m.localVersion,
        installedAt: existing.installedAt,
        // Only bump updatedAt when the local addon files actually changed
        // (i.e. localVersion differs).  Catalog-only metadata changes
        // (new catalogVersion, name, author) must NOT reset the timestamp,
        // otherwise the date-based "possible update" check in
        // isUpdateAvailable is defeated (updatedAt would always be > catalog date).
        updatedAt: existing.localVersion !== m.localVersion ? now : existing.updatedAt,
        // The file list describes what YAAM extracted.  Once the files changed
        // outside YAAM (or the identity was healed) it describes a release
        // that is no longer on disk — keeping it would report that release's
        // files as "missing" forever.
        installedFiles: idChanged || existing.localVersion !== m.localVersion ? undefined : existing.installedFiles,
        fileStamps: idChanged || existing.localVersion !== m.localVersion ? undefined : existing.fileStamps,
        // Language patches live in the folder, not in the catalog identity —
        // dropping them here lost overlay tracking on any metadata change
        overlays: existing.overlays,
        trackingReset: existing.trackingReset,
      };
      // Keep an existing .yaam.json marker in sync — a stale marker with the
      // old esouid, file list or catalog version would otherwise re-poison the
      // entry: the scanner treats a marker that disagrees with the DB as the
      // ground truth and copies it back.
      const filesDropped = !!existing.installedFiles && !db.addons[m.folderName].installedFiles;
      const anchorMoved = catalogVersion !== existing.catalogVersion;
      if ((idChanged || filesDropped || anchorMoved) && readMarkerFile(addonsPath, m.folderName)) {
        writeMarkerFile(addonsPath, m.folderName, db.addons[m.folderName]);
      }
      changed = true;
      result.updated++;
      result.entries[m.folderName] = db.addons[m.folderName];
      result.details.push(`Updated ${m.folderName}: ${changes.join(', ')}`);
    }
  }

  if (changed) saveDatabase(db, addonsPath);
  return result;
}

/** One addon to anchor as "currently up to date" (baseline commit). */
export interface BaselineEntry {
  folderName: string;
  esouid: string;
  url: string;
  name: string;
  author: string;
  /** Current catalog version string — becomes the Tier-2 anchor */
  catalogVersion: string;
  /** Current catalog date (epoch seconds) */
  catalogDate?: number;
  /** Current manifest version — becomes the files-unchanged anchor */
  localVersion: string;
  /** Detected-but-untracked overlays (language patches) to anchor alongside */
  overlays?: { esouid: string; catalogName: string; catalogVersion: string; catalogDate?: number }[];
  /** File list + stamps of the release, when the anchor was VERIFIED against
   *  its ZIP (see adoptCachedRelease) — otherwise anchoring knows no files */
  installedFiles?: string[];
  fileStamps?: Record<string, FileStamp>;
}

/**
 * Baseline commit: anchor the CURRENT state of the given addons as
 * "up to date".  Writes catalogVersion/catalogDate (+ marker files) so these
 * addons switch from Tier-3 heuristic comparison to deterministic Tier-2
 * tracking — from now on ANY catalog change is a reliably detected update,
 * no matter how chaotic the author's version strings are.
 */
export function commitBaseline(
  addonsPath: string,
  entries: BaselineEntry[]
): { anchored: number; details: string[]; trackingBackupDir: string } {
  // Anchoring overwrites version anchors in DB and markers — back up the full
  // tracking state first so the commit is undoable like every other action.
  const trackingBackupDir = entries.length > 0 ? backupTrackingState(addonsPath) : '';
  const result = { anchored: 0, details: [] as string[], trackingBackupDir };
  const now = new Date().toISOString();
  const db = loadDatabase(addonsPath);

  for (const e of entries) {
    const existing = db.addons[e.folderName];
    // Anchor detected-but-untracked overlays too: merge with already-tracked
    // ones (tracked entries win — they carry real install metadata).
    const trackedOverlays = existing?.overlays ?? [];
    const newOverlays = (e.overlays ?? [])
      .filter((ov) => !trackedOverlays.some((t) => t.esouid === ov.esouid))
      .map((ov) => ({
        esouid: ov.esouid,
        catalogName: ov.catalogName,
        catalogVersion: ov.catalogVersion,
        catalogDate: ov.catalogDate,
        installedAt: now,
        updatedAt: now,
        needsReapply: false,
      }));
    const overlays = [...trackedOverlays, ...newOverlays];
    db.addons[e.folderName] = {
      esouid: e.esouid,
      url: e.url,
      catalogName: e.name,
      catalogAuthor: e.author,
      catalogVersion: e.catalogVersion,
      catalogDate: e.catalogDate,
      localVersion: e.localVersion,
      installedAt: existing?.installedAt ?? now,
      // "The state on disk is current as of now" — also prevents stale
      // date-fallback false positives against older catalog dates.
      updatedAt: now,
      // Anchoring extracts nothing: an existing file list is only still valid
      // when it already belonged to exactly this release and manifest.  (A
      // folder updated outside YAAM kept the old release's list — e.g. MapPins
      // moved its textures into a subfolder and was then reported as missing
      // 13 files.)
      installedFiles: e.installedFiles
        ?? (existing?.catalogVersion === e.catalogVersion && existing?.localVersion === e.localVersion ? existing.installedFiles : undefined),
      fileStamps: e.fileStamps
        ?? (existing?.catalogVersion === e.catalogVersion && existing?.localVersion === e.localVersion ? existing.fileStamps : undefined),
      overlays: overlays.length > 0 ? overlays : undefined,
    };
    writeMarkerFile(addonsPath, e.folderName, db.addons[e.folderName]);
    result.anchored++;
    result.details.push(`${e.folderName} → "${e.catalogVersion}" (#${e.esouid})${newOverlays.length > 0 ? ` + overlay ${newOverlays.map((o) => `"${o.catalogName}" v${o.catalogVersion}`).join(', ')}` : ''}`);
  }

  if (result.anchored > 0) saveDatabase(db, addonsPath);
  return result;
}

/**
 * This is critical for settings/SavedVariables cleanup — we must never remove
 * entries for legitimately installed sub-addons.
 */
export function collectAllAddonNames(addons: AddonInfo[]): string[] {
  const names: string[] = [];
  for (const addon of addons) {
    names.push(addon.folderName);
    for (const sub of addon.subAddons) {
      names.push(sub.folderName);
    }
  }
  return names;
}

/**
 * Collect ALL SavedVariable names declared across all addons and sub-addons.
 */
export function collectAllSavedVarNames(addons: AddonInfo[]): string[] {
  const names: string[] = [];
  for (const addon of addons) {
    names.push(...addon.allSavedVariableNames);
  }
  return [...new Set(names)];
}

// ─── Folder hygiene: root orphans, broken installs, Finder duplicates ───

/** A manifest file lying directly in the AddOns root (broken extraction). */
export interface HygieneStrayManifest {
  /** Manifest file name in the AddOns root, e.g. "ArchiveHelper.txt" */
  file: string;
  /** Addon name derived from the manifest file base name */
  addonName: string;
  title: string;
  version: string;
  addonVersion: number;
  /** Root-level files/folders belonging to this manifest that exist on disk */
  relatedFiles: string[];
  /** Whether a proper folder AddOns/<addonName>/ with its own manifest exists */
  folderExists: boolean;
  /** Version of the proper folder's manifest (when folderExists) */
  folderVersion: string;
  /** True when the folder's manifest is same or newer → the root copy is stale */
  rootIsStale: boolean;
}

/** A " 2"/" 3" copy created by macOS Finder when extracting into occupied folders. */
export interface HygieneDuplicate {
  /** Path relative to the AddOns root, e.g. "HodorReflexes/core 2" */
  relPath: string;
  /** The existing original it duplicates, relative to the AddOns root */
  originalRelPath: string;
  isDirectory: boolean;
}

/** A version header that is a build placeholder, not a version. */
function isPlaceholderVersion(v: string): boolean {
  return v === '' || /VERSION_NUMBER|@project|\$\{/i.test(v);
}

/**
 * Read what can be known about a library copy that is NOT a sub-addon: it has
 * no `<Folder>/<Folder>.txt`, so the version — if any — sits in a manifest the
 * author left lying beside the folder (`libs/LibAddonMenu-2.0.txt`), and that
 * one may carry unsubstituted placeholders.
 */
function readEmbeddedCopyInfo(dir: string, name: string): {
  version: string; addonVersion: number; usesLibStub: boolean; placeholderVersion: boolean;
  versionFromLibStub: boolean;
} {
  let version = '';
  let addonVersion = 0;
  let versionFromLibStub = false;
  for (const candidate of [
    resolveManifestPath(dir, name),
    path.join(path.dirname(dir), `${name}.txt`),
    path.join(path.dirname(dir), `${name}.addon`),
  ]) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    const info = readManifestVersionInfo(candidate);
    if (!info) continue;
    if (!isPlaceholderVersion(info.version)) version = info.version;
    if (info.addonVersion > 0) addonVersion = info.addonVersion;
    break;
  }

  // The library's own entry file says how it registers.  Only that one file is
  // read — enough for the pattern, and bounded.
  let usesLibStub = false;
  let placeholderVersion = false;
  try {
    const entry = path.join(dir, `${name}.lua`);
    if (fs.existsSync(entry)) {
      const src = fs.readFileSync(entry, 'utf-8');
      // A CALL that assigns the result — not LibStub.lua's own definition
      // `function LibStub:NewLibrary(…)`, which would match a looser pattern
      usesLibStub = /=\s*LibStub\s*:\s*NewLibrary\s*\(/.test(src);
      if (usesLibStub) {
        // The registration version was a build placeholder nobody substituted
        // (ExecuteNow: `_LAM2_VERSION_NUMBER or -1`) — the copy registers as -1.
        // This, not LibStub as such, is the confirmed-broken pattern.
        placeholderVersion = /VERSION_NUMBER/.test(src);
        // Without a manifest, the LibStub minor is the only version there is:
        // `NewLibrary(ID, 2)` or `local MAJOR, MINOR = "LibAddonMenu-2.0", 25`
        if (!addonVersion && !placeholderVersion) {
          const m = src.match(/NewLibrary\s*\(\s*[^,()]+,\s*(\d+)\s*\)/)
            ?? src.match(/local\s+MAJOR\s*,\s*MINOR\s*=\s*[^,\n]+,\s*(\d+)/);
          if (m) {
            addonVersion = parseInt(m[1], 10);
            versionFromLibStub = true;
          }
        }
      }
    }
  } catch { /* unreadable — leave the flags off */ }

  return { version, addonVersion, usesLibStub, placeholderVersion, versionFromLibStub };
}

/**
 * Libraries whose whole purpose is to be loaded many times: LibStub exists to
 * arbitrate between bundled copies, so finding it twice is the design working,
 * not a collision.
 */
const MULTI_COPY_BY_DESIGN = new Set(['LibStub']);

/**
 * Directory segments a manifest's file list walks through, so a bundled library
 * is found by the only evidence that always exists: the host loading it.
 * ESO manifests use backslashes, and the last segment is the file itself.
 */
function fileListDirSegments(files: string[]): Set<string> {
  const segments = new Set<string>();
  for (const f of files) {
    const parts = f.replace(/\\/g, '/').split('/').map((p) => p.trim()).filter(Boolean);
    for (const part of parts.slice(0, -1)) segments.add(part);
  }
  return segments;
}

/**
 * Find libraries that exist standalone AND embedded in other addons.
 *
 * Two shapes, because authors bundle in two ways:
 *  1. a sub-addon with its own manifest (MasterMerchant/Libs/LibGuildStore)
 *  2. plain source files the HOST's manifest loads (ExecuteNow listing
 *     `libs/LibAddonMenu-2.0/LibAddonMenu-2.0.lua`) — invisible to a sub-addon
 *     scan, and the case a user had to hand-search
 *
 * Deliberately NOT reported: a sub-addon sitting inside the folder of the
 * same-named top-level addon (HarvestMap/Modules/HarvestMap).  That is the
 * author's own module layout, not a bundling conflict, and flagging it would
 * put a warning on a perfectly healthy install.  Likewise a bundled library
 * that is NOT installed standalone: nothing loads twice, nothing to say.
 */
export function findBundledLibs(addonsPath: string): BundledLibReport[] {
  const all = scanAddonsFolder(addonsPath);
  const topLevel = new Map(all.map((a) => [a.folderName, a]));
  const byName = new Map<string, BundledLibReport>();

  for (const top of all) {
    for (const sub of top.subAddons) {
      // Same name as its own host -> the author's module layout, not a conflict.
      if (sub.folderName === top.folderName) continue;
      const standalone = topLevel.get(sub.folderName);
      if (!standalone) continue; // only embedded, nothing to collide with

      let report = byName.get(sub.folderName);
      if (!report) {
        report = {
          name: standalone.folderName,
          standaloneVersion: standalone.version,
          standaloneAddonVersion: standalone.addonVersion,
          isLibrary: standalone.isLibrary || sub.isLibrary,
          embedded: [],
          standaloneOutdated: false,
          versionMismatch: false,
          brokenRegistration: false,
        };
        byName.set(sub.folderName, report);
      }
      report.embedded.push({
        parent: top.folderName,
        relPath: path.relative(addonsPath, sub.path),
        version: sub.version,
        addonVersion: sub.addonVersion,
      });

      // AddOnVersion is the reliable comparison: a monotonic integer ESO itself
      // uses.  The Version string is author-formatted prose ("1.0 r43") and
      // only worth consulting when the numeric header is missing.
      const cmp =
        standalone.addonVersion && sub.addonVersion
          ? Math.sign(sub.addonVersion - standalone.addonVersion)
          : compareVersionStrings(sub.version, standalone.version);
      if (cmp > 0) report.standaloneOutdated = true;
      if (cmp !== 0) report.versionMismatch = true;
    }
  }

  // ── Pass 2: copies the host loads from its own manifest file list ──
  for (const top of all) {
    const recorded = new Set<string>();
    for (const [, r] of byName) {
      for (const e of r.embedded) if (e.parent === top.folderName) recorded.add(r.name);
    }
    for (const segment of fileListDirSegments(top.files)) {
      if (segment === top.folderName || recorded.has(segment)) continue;
      if (segment.startsWith('ZO_') || MULTI_COPY_BY_DESIGN.has(segment)) continue;
      const standalone = topLevel.get(segment);
      if (!standalone || standalone.folderName === top.folderName) continue;

      // The segment names a standalone addon — locate the copy on disk
      const dir = findDirNamed(top.path, segment);
      if (!dir) continue;

      const info = readEmbeddedCopyInfo(dir, segment);
      let report = byName.get(segment);
      if (!report) {
        report = {
          name: standalone.folderName,
          standaloneVersion: standalone.version,
          standaloneAddonVersion: standalone.addonVersion,
          isLibrary: standalone.isLibrary,
          embedded: [],
          standaloneOutdated: false,
          versionMismatch: false,
          brokenRegistration: false,
        };
        byName.set(segment, report);
      }
      const versionUnknown = info.placeholderVersion || (!info.version && !info.addonVersion);
      report.embedded.push({
        parent: top.folderName,
        relPath: path.relative(addonsPath, dir),
        version: info.version,
        addonVersion: info.addonVersion,
        viaFileList: true,
        usesLibStub: info.usesLibStub,
        versionUnknown,
        placeholderVersion: info.placeholderVersion,
        versionFromLibStub: info.versionFromLibStub,
      });

      if (info.placeholderVersion) report.brokenRegistration = true;
      // An unreadable version cannot be declared equal — "no mismatch" would
      // wave through exactly the copy that caused the reported breakage.
      if (versionUnknown) {
        report.versionMismatch = true;
      } else if (info.versionFromLibStub) {
        // A LibStub minor need not count like the standalone's AddOnVersion
        // (a date-style minor against `AddOnVersion: 19`), so it can say
        // "different" — never which side is older.  Claiming the standalone is
        // outdated on that basis would raise the loudest alarm on a guess.
        if (info.addonVersion !== standalone.addonVersion) report.versionMismatch = true;
      } else {
        const cmp =
          standalone.addonVersion && info.addonVersion
            ? Math.sign(info.addonVersion - standalone.addonVersion)
            : compareVersionStrings(info.version, standalone.version);
        if (cmp > 0) report.standaloneOutdated = true;
        if (cmp !== 0) report.versionMismatch = true;
      }
    }
  }

  return Array.from(byName.values()).sort((a, b) => {
    if (a.brokenRegistration !== b.brokenRegistration) return a.brokenRegistration ? -1 : 1;
    if (a.standaloneOutdated !== b.standaloneOutdated) return a.standaloneOutdated ? -1 : 1;
    if (a.versionMismatch !== b.versionMismatch) return a.versionMismatch ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** Locate a directory of the given name inside an addon folder (depth-bounded). */
function findDirNamed(root: string, name: string, depth = 0): string | null {
  if (depth > 4) return null;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (entry.name === name) return path.join(root, entry.name);
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const hit = findDirNamed(path.join(root, entry.name), name, depth + 1);
    if (hit) return hit;
  }
  return null;
}

export interface HygienePreview {
  strayManifests: HygieneStrayManifest[];
  duplicates: HygieneDuplicate[];
  /** Root-level files not claimed by any stray manifest (e.g. README.md, esologo.dds) */
  unclaimedRootFiles: string[];
  /** Libraries present both standalone and embedded in other addons (informational) */
  bundledLibs: BundledLibReport[];
}

const DUPLICATE_RE = /^(.+?) (\d+)(\.[^.]+)?$/;

/** Read version headers from a manifest file (cheap, no full parse). */
function readManifestVersionInfo(p: string): { title: string; version: string; addonVersion: number; files: string[] } | null {
  try {
    const content = fs.readFileSync(p, 'utf-8');
    if (!/^##\s*(Title|APIVersion|Version)\s*:/im.test(content)) return null;
    const headers = parseManifestHeaders(content);
    return {
      title: parseColorCodes(headers['Title'] || '').plain,
      version: headers['Version'] || '',
      addonVersion: headers['AddOnVersion'] ? parseInt(headers['AddOnVersion'], 10) : 0,
      files: parseFileList(content),
    };
  } catch {
    return null;
  }
}

/**
 * Recursively find Finder-duplicate entries ("core 2", "Foo 3.addon") whose
 * original sibling exists.  Depth-limited to keep the scan cheap.
 */
function collectDuplicates(root: string, dir: string, depth: number, results: HygieneDuplicate[]): void {
  if (depth > 5) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const names = new Set(entries.map((e) => e.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const m = entry.name.match(DUPLICATE_RE);
    if (m) {
      const original = m[1] + (m[3] ?? '');
      if (names.has(original)) {
        const rel = path.relative(root, path.join(dir, entry.name));
        results.push({
          relPath: rel,
          originalRelPath: path.relative(root, path.join(dir, original)),
          isDirectory: entry.isDirectory(),
        });
        continue; // don't descend into a folder we already flag as duplicate
      }
    }
    if (entry.isDirectory()) {
      collectDuplicates(root, path.join(dir, entry.name), depth + 1, results);
    }
  }
}

/**
 * Scan the AddOns folder for hygiene problems:
 *  - stray manifests in the root (ZIP extracted into AddOns/ instead of a
 *    subfolder) with the root files/folders belonging to them,
 *  - Finder duplicates (" 2"/" 3" copies) at any depth,
 *  - leftover unclaimed root files.
 * The game only loads AddOns/<Name>/<Name>.txt — everything found here is
 * invisible to ESO and to the normal YAAM scan.
 */
export function previewFolderHygiene(addonsPath: string): HygienePreview {
  const result: HygienePreview = { strayManifests: [], duplicates: [], unclaimedRootFiles: [], bundledLibs: [] };
  if (!fs.existsSync(addonsPath)) return result;

  // Informational only — nothing here is auto-repairable, see findBundledLibs().
  try {
    result.bundledLibs = findBundledLibs(addonsPath);
  } catch (err) {
    console.error('[YAAM] Bundled-library scan failed:', err);
  }

  let rootEntries: fs.Dirent[];
  try {
    rootEntries = fs.readdirSync(addonsPath, { withFileTypes: true });
  } catch {
    return result;
  }

  const rootFiles = rootEntries.filter((e) => e.isFile()).map((e) => e.name);
  const rootDirs = new Set(rootEntries.filter((e) => e.isDirectory()).map((e) => e.name));
  const minionFiles = new Set(['miniondata.json', 'minion_data.json']);
  const claimed = new Set<string>();

  // 1. Stray manifests in the AddOns root
  for (const file of rootFiles) {
    if (!/\.(txt|addon)$/i.test(file)) continue;
    const info = readManifestVersionInfo(path.join(addonsPath, file));
    if (!info) continue; // not an addon manifest (e.g. a README.txt)
    const addonName = file.replace(/\.(txt|addon)$/i, '');
    claimed.add(file);

    // Root files/folders belonging to this manifest: everything its file list
    // references (first path segment) plus same-basename siblings (Foo.lua/.xml).
    const related = new Set<string>();
    for (const f of info.files) {
      const first = f.replace(/\\/g, '/').split('/')[0].trim();
      if (!first || first === file) continue;
      if (rootDirs.has(first)) related.add(first);
      else if (rootFiles.includes(first)) related.add(first);
    }
    for (const f of rootFiles) {
      if (f !== file && f.startsWith(addonName + '.')) related.add(f);
    }
    for (const r of related) claimed.add(r);

    // Compare against a properly installed folder of the same name
    let folderExists = false;
    let folderVersion = '';
    let rootIsStale = false;
    const properManifest = resolveManifestPath(path.join(addonsPath, addonName), addonName);
    if (properManifest) {
      folderExists = true;
      const folderInfo = readManifestVersionInfo(properManifest);
      folderVersion = folderInfo?.version || '';
      if (folderInfo) {
        // AddOnVersion integers are the most reliable ordering; fall back to
        // version-string comparison, then to "folder wins" (the root copy is
        // dead weight either way — the game never loads it).
        if (info.addonVersion > 0 && folderInfo.addonVersion > 0) {
          rootIsStale = folderInfo.addonVersion >= info.addonVersion;
        } else {
          rootIsStale = compareVersionStrings(info.version, folderInfo.version) <= 0;
        }
      } else {
        rootIsStale = true;
      }
    }

    result.strayManifests.push({
      file,
      addonName,
      title: info.title || addonName,
      version: info.version,
      addonVersion: info.addonVersion,
      relatedFiles: Array.from(related).sort(),
      folderExists,
      folderVersion,
      rootIsStale,
    });
  }

  // 2. Finder duplicates (root level and inside addon folders)
  collectDuplicates(addonsPath, addonsPath, 0, result.duplicates);

  // 3. Unclaimed root files (not a manifest, not claimed, not Minion's data)
  for (const file of rootFiles) {
    if (claimed.has(file)) continue;
    if (file.startsWith('.')) continue; // .DS_Store & friends — pointless to move
    if (minionFiles.has(file.toLowerCase())) continue;
    result.unclaimedRootFiles.push(file);
  }
  result.unclaimedRootFiles.sort();

  return result;
}

/** Undo information returned by applyFolderHygiene — enough to reverse every move. */
export interface HygieneUndoInfo {
  /** Removed/_hygiene/<stamp>/ directory holding the removed items ('' if none) */
  hygieneDir: string;
  /** Removed item paths relative to the AddOns root */
  removals: string[];
  /** Repairs: which items were moved into which new folder */
  repairs: { addonName: string; movedItems: string[] }[];
}

/**
 * Apply selected hygiene actions.
 *  - repairs: stray manifest file names → create AddOns/<Name>/ and MOVE the
 *    manifest plus its related root files into it (fixes the broken install).
 *  - removals: paths relative to the AddOns root → moved (never deleted) to
 *    Removed/_hygiene/<timestamp>/ preserving their relative structure.
 * Returns undo info so the whole operation can be reversed.
 */
export function applyFolderHygiene(
  addonsPath: string,
  actions: { repairs: string[]; removals: string[] }
): { repaired: string[]; removed: string[]; errors: string[]; undo: HygieneUndoInfo } {
  const out = {
    repaired: [] as string[],
    removed: [] as string[],
    errors: [] as string[],
    undo: { hygieneDir: '', removals: [], repairs: [] } as HygieneUndoInfo,
  };

  // Re-scan so we act on current on-disk state, not a stale renderer preview
  const preview = previewFolderHygiene(addonsPath);
  const strayByFile = new Map(preview.strayManifests.map((s) => [s.file, s]));

  for (const file of actions.repairs) {
    const stray = strayByFile.get(file);
    if (!stray) {
      out.errors.push(`Repair skipped: ${file} is no longer a stray manifest`);
      continue;
    }
    if (stray.folderExists) {
      out.errors.push(`Repair skipped: folder ${stray.addonName}/ already exists (use remove instead)`);
      continue;
    }
    try {
      const targetDir = path.join(addonsPath, stray.addonName);
      fs.mkdirSync(targetDir, { recursive: true });
      const toMove = [stray.file, ...stray.relatedFiles];
      const movedItems: string[] = [];
      for (const item of toMove) {
        const src = path.join(addonsPath, item);
        if (!fs.existsSync(src)) continue;
        fs.renameSync(src, path.join(targetDir, item));
        movedItems.push(item);
      }
      out.repaired.push(stray.addonName);
      out.undo.repairs.push({ addonName: stray.addonName, movedItems });
    } catch (err) {
      out.errors.push(`Repair failed for ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (actions.removals.length > 0) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const removedRoot = path.join(path.dirname(addonsPath), 'Removed', '_hygiene', stamp);
    for (const rel of actions.removals) {
      // Guard against path escapes — only paths inside the AddOns folder
      const src = path.resolve(addonsPath, rel);
      if (!src.startsWith(path.resolve(addonsPath) + path.sep)) {
        out.errors.push(`Removal skipped (outside AddOns): ${rel}`);
        continue;
      }
      if (!fs.existsSync(src)) continue;
      try {
        const dest = path.join(removedRoot, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(src, dest);
        out.removed.push(rel);
        out.undo.hygieneDir = removedRoot;
        out.undo.removals.push(rel);
      } catch (err) {
        out.errors.push(`Removal failed for ${rel}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Record what was moved as a unit — listRemovedEntries offers exactly
    // these items for restore (intermediate dirs are scaffolding, not items).
    if (out.undo.removals.length > 0) {
      try {
        writeJsonAtomic(path.join(removedRoot, '_meta.json'), { removals: out.undo.removals });
      } catch { /* listing falls back to first-level entries */ }
    }
  }

  return out;
}

/**
 * Reverse a folder-hygiene run: removed items move back from
 * Removed/_hygiene/<stamp>/ to their original paths, repaired installs move
 * back into the AddOns root (the created folder is removed when empty).
 */
export function undoFolderHygiene(
  addonsPath: string,
  undo: HygieneUndoInfo
): { restored: number; errors: string[] } {
  const out = { restored: 0, errors: [] as string[] };

  // 1. Bring removed items back to their original locations
  for (const rel of undo.removals) {
    const src = path.join(undo.hygieneDir, rel);
    const dest = path.resolve(addonsPath, rel);
    if (!dest.startsWith(path.resolve(addonsPath) + path.sep)) continue;
    if (!fs.existsSync(src)) continue;
    try {
      if (fs.existsSync(dest)) {
        out.errors.push(`Undo skipped (already exists): ${rel}`);
        continue;
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(src, dest);
      out.restored++;
    } catch (err) {
      out.errors.push(`Undo failed for ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. Move repaired items back into the AddOns root
  for (const rep of undo.repairs) {
    const folder = path.join(addonsPath, rep.addonName);
    for (const item of rep.movedItems) {
      const src = path.join(folder, item);
      const dest = path.join(addonsPath, item);
      if (!fs.existsSync(src)) continue;
      try {
        if (fs.existsSync(dest)) {
          out.errors.push(`Undo skipped (already exists): ${item}`);
          continue;
        }
        fs.renameSync(src, dest);
        out.restored++;
      } catch (err) {
        out.errors.push(`Undo failed for ${item}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Drop the created folder when nothing is left inside
    try {
      if (fs.existsSync(folder) && fs.readdirSync(folder).length === 0) {
        fs.rmdirSync(folder);
      }
    } catch { /* leave non-empty folder in place */ }
  }

  return out;
}

// ─── Removed/ management (global restore path for every move-style delete) ───

/** Earlier removals of a folder that was removed again: Removed/_previous/<stamp>/<name> */
const REMOVED_PREVIOUS_DIR = '_previous';

/** One restorable entry from the Removed/ folder. */
export interface RemovedEntry {
  /** Display name (folder or file name) */
  name: string;
  /** Path relative to Removed/ — key for restore */
  relPath: string;
  /** True when this entry came from a hygiene run (nested under _hygiene/<stamp>/) */
  fromHygiene: boolean;
  isDirectory: boolean;
  sizeBytes: number;
  mtimeMs: number;
}

/**
 * List everything restorable from Removed/: top-level folders moved by
 * delete/cleanup operations, plus items captured by hygiene runs.
 */
export function listRemovedEntries(addonsPath: string): RemovedEntry[] {
  const removedRoot = path.join(path.dirname(addonsPath), 'Removed');
  if (!fs.existsSync(removedRoot)) return [];
  const results: RemovedEntry[] = [];

  const statOf = (p: string): { size: number; mtimeMs: number; isDir: boolean } => {
    try {
      const st = fs.statSync(p);
      return { size: st.isDirectory() ? getDirSizeSafe(p) : st.size, mtimeMs: st.mtimeMs, isDir: st.isDirectory() };
    } catch {
      return { size: 0, mtimeMs: 0, isDir: false };
    }
  };

  for (const entry of fs.readdirSync(removedRoot, { withFileTypes: true })) {
    if (entry.name === '_hygiene') {
      // Hygiene stamps: list each item that was moved AS A UNIT (recorded in
      // _meta.json); intermediate directories are scaffolding, not items.
      const hygieneRoot = path.join(removedRoot, '_hygiene');
      for (const stamp of fs.readdirSync(hygieneRoot, { withFileTypes: true })) {
        if (!stamp.isDirectory()) continue;
        const stampDir = path.join(hygieneRoot, stamp.name);
        let items: string[] = [];
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(stampDir, '_meta.json'), 'utf-8'));
          if (Array.isArray(meta.removals)) items = meta.removals as string[];
        } catch {
          // Pre-meta stamps: fall back to first-level entries
          items = fs.readdirSync(stampDir).filter((n) => n !== '_meta.json');
        }
        for (const rel of items) {
          const abs = path.join(stampDir, rel);
          if (!fs.existsSync(abs)) continue; // already restored
          const st = statOf(abs);
          results.push({
            name: rel,
            relPath: `_hygiene/${stamp.name}/${rel}`,
            fromHygiene: true,
            isDirectory: st.isDir,
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
          });
        }
      }
      continue;
    }
    if (entry.name === REMOVED_PREVIOUS_DIR) {
      // Earlier removals of a folder that was removed again later: each
      // stamp holds whole addon folders, restored under their own name.
      const previousRoot = path.join(removedRoot, REMOVED_PREVIOUS_DIR);
      for (const stamp of fs.readdirSync(previousRoot, { withFileTypes: true })) {
        if (!stamp.isDirectory()) continue;
        for (const name of fs.readdirSync(path.join(previousRoot, stamp.name))) {
          const st = statOf(path.join(previousRoot, stamp.name, name));
          results.push({
            name,
            relPath: `${REMOVED_PREVIOUS_DIR}/${stamp.name}/${name}`,
            fromHygiene: false,
            isDirectory: st.isDir,
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
          });
        }
      }
      continue;
    }
    const st = statOf(path.join(removedRoot, entry.name));
    results.push({
      name: entry.name,
      relPath: entry.name,
      fromHygiene: false,
      isDirectory: st.isDir,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
    });
  }

  return results.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** getDirSize that tolerates unreadable entries. Bounded against link loops. */
function getDirSizeSafe(dirPath: string, depth = 0, visited: Set<string> = new Set()): number {
  if (!canEnterDir(dirPath, depth, visited)) return 0;
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isSymbolicLink()) continue; // size of the target, not the link
      if (entry.isDirectory()) total += getDirSizeSafe(full, depth + 1, visited);
      else {
        try { total += fs.statSync(full).size; } catch { /* skip */ }
      }
    }
  } catch { /* skip */ }
  return total;
}

/**
 * Restore an entry from Removed/ back into the AddOns folder.
 * Top-level entries go to AddOns/<name>; hygiene entries return to their
 * captured relative path.  Never overwrites an existing target.
 */
export function restoreRemovedEntry(
  addonsPath: string,
  relPath: string
): { restored: boolean; target: string; error?: string } {
  const removedRoot = path.join(path.dirname(addonsPath), 'Removed');
  const src = path.resolve(removedRoot, relPath);
  if (!src.startsWith(path.resolve(removedRoot) + path.sep)) {
    return { restored: false, target: '', error: 'Invalid path' };
  }
  if (!fs.existsSync(src)) {
    return { restored: false, target: '', error: 'Entry no longer exists' };
  }
  // Hygiene and _previous entries carry their original AddOns-relative path
  // after the stamp
  const stampedMatch = relPath.match(/^(?:_hygiene|_previous)\/[^/]+\/(.+)$/);
  const targetRel = stampedMatch ? stampedMatch[1] : relPath;
  const dest = path.resolve(addonsPath, targetRel);
  if (!dest.startsWith(path.resolve(addonsPath) + path.sep)) {
    return { restored: false, target: targetRel, error: 'Invalid target path' };
  }
  if (fs.existsSync(dest)) {
    return { restored: false, target: targetRel, error: 'Target already exists — delete it first' };
  }
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(src, dest);
    return { restored: true, target: targetRel };
  } catch (err) {
    return { restored: false, target: targetRel, error: err instanceof Error ? err.message : String(err) };
  }
}

// ─── Deletion / Cleanup ───

/**
 * Move addon folders into Removed/<name>.  Removed/ is the global Go-Back
 * path, so nothing in it is ever deleted: when Removed/<name> already holds
 * an earlier removal of the same folder, that copy is first moved aside to
 * Removed/_previous/<stamp>/<name> (still listed and restorable).  If moving
 * it aside fails, the folder stays in AddOns — no copy is lost either way.
 */
function moveToRemoved(addonsPath: string, folderNames: string[]): string[] {
  const removedDir = path.join(path.dirname(addonsPath), 'Removed');
  if (!fs.existsSync(removedDir)) {
    fs.mkdirSync(removedDir, { recursive: true });
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const moved: string[] = [];
  for (const name of folderNames) {
    const src = path.join(addonsPath, name);
    const dest = path.join(removedDir, name);
    if (fs.existsSync(src)) {
      try {
        if (fs.existsSync(dest)) {
          const asideDir = path.join(removedDir, REMOVED_PREVIOUS_DIR, stamp);
          fs.mkdirSync(asideDir, { recursive: true });
          fs.renameSync(dest, path.join(asideDir, name));
        }
        fs.renameSync(src, dest);
        moved.push(name);
      } catch (err) {
        console.error(`Failed to move ${name}:`, err);
      }
    }
  }
  return moved;
}

/**
 * Move all unreferenced libraries into Removed/.
 */
export function previewUnusedLibraries(addonsPath: string): { unreferenced: string[]; optionalOnly: string[] } {
  const allAddons = scanAddonsFolder(addonsPath);
  // Track required vs optional references separately
  const requiredRefs = new Set<string>();
  const optionalRefs = new Set<string>();
  for (const addon of allAddons) {
    for (const dep of addon.dependsOn) requiredRefs.add(dep.name);
    for (const dep of addon.optionalDependsOn) optionalRefs.add(dep.name);
    for (const sub of addon.subAddons) {
      for (const dep of sub.dependsOn) requiredRefs.add(dep.name);
      for (const dep of sub.optionalDependsOn) optionalRefs.add(dep.name);
    }
  }
  const unreferenced: string[] = [];
  const optionalOnly: string[] = [];
  for (const a of allAddons) {
    if (!a.isLibrary) continue;
    const isRequired = requiredRefs.has(a.folderName) || requiredRefs.has(a.title);
    const isOptional = optionalRefs.has(a.folderName) || optionalRefs.has(a.title);
    if (!isRequired && !isOptional) {
      unreferenced.push(a.folderName);
    } else if (!isRequired && isOptional) {
      optionalOnly.push(a.folderName);
    }
  }
  return { unreferenced: unreferenced.sort(), optionalOnly: optionalOnly.sort() };
}

export function cleanupSelectedLibraries(addonsPath: string, folderNames: string[]): { moved: string[]; addons: AddonInfo[] } {
  const moved = moveToRemoved(addonsPath, folderNames);
  const updatedAddons = scanAddonsFolder(addonsPath);
  return { moved, addons: updatedAddons };
}

export function cleanupUnusedLibraries(addonsPath: string): { moved: string[]; addons: AddonInfo[] } {
  const allAddons = scanAddonsFolder(addonsPath);

  // Build set of all referenced dependency names (top-level AND sub-addons)
  const referenced = new Set<string>();
  for (const addon of allAddons) {
    for (const dep of addon.dependsOn) referenced.add(dep.name);
    for (const dep of addon.optionalDependsOn) referenced.add(dep.name);
    for (const sub of addon.subAddons) {
      for (const dep of sub.dependsOn) referenced.add(dep.name);
      for (const dep of sub.optionalDependsOn) referenced.add(dep.name);
    }
  }

  const unreferenced = allAddons
    .filter((a) => a.isLibrary && !referenced.has(a.folderName) && !referenced.has(a.title))
    .map((a) => a.folderName);

  const moved = moveToRemoved(addonsPath, unreferenced);
  const updatedAddons = scanAddonsFolder(addonsPath);
  return { moved, addons: updatedAddons };
}

export function deleteAddon(addonsPath: string, folderName: string): AddonInfo[] {
  moveToRemoved(addonsPath, [folderName]);
  return scanAddonsFolder(addonsPath);
}

export function deleteAddonAndExclusiveRefs(
  addonsPath: string,
  folderName: string
): { removedAddon: string; removedLibs: string[]; addons: AddonInfo[] } {
  const allAddons = scanAddonsFolder(addonsPath);
  const target = allAddons.find((a) => a.folderName === folderName);
  if (!target) {
    return { removedAddon: folderName, removedLibs: [], addons: allAddons };
  }

  // Collect all dependencies of the target (including sub-addon deps)
  const targetDeps = new Set<string>();
  for (const dep of target.dependsOn) targetDeps.add(dep.name);
  for (const dep of target.optionalDependsOn) targetDeps.add(dep.name);
  for (const sub of target.subAddons) {
    for (const dep of sub.dependsOn) targetDeps.add(dep.name);
    for (const dep of sub.optionalDependsOn) targetDeps.add(dep.name);
  }

  // Reference counts from all OTHER addons
  const otherRefCounts = new Map<string, number>();
  for (const addon of allAddons) {
    if (addon.folderName === folderName) continue;
    const allDeps = [
      ...addon.dependsOn,
      ...addon.optionalDependsOn,
      ...addon.subAddons.flatMap((s) => [...s.dependsOn, ...s.optionalDependsOn]),
    ];
    for (const dep of allDeps) {
      otherRefCounts.set(dep.name, (otherRefCounts.get(dep.name) || 0) + 1);
    }
  }

  const exclusiveLibs = allAddons
    .filter(
      (a) =>
        a.isLibrary &&
        (targetDeps.has(a.folderName) || targetDeps.has(a.title)) &&
        !otherRefCounts.has(a.folderName) &&
        !otherRefCounts.has(a.title)
    )
    .map((a) => a.folderName);

  const toRemove = [folderName, ...exclusiveLibs];
  moveToRemoved(addonsPath, toRemove);

  const updatedAddons = scanAddonsFolder(addonsPath);
  return { removedAddon: folderName, removedLibs: exclusiveLibs, addons: updatedAddons };
}
