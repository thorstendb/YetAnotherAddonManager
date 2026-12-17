// Copyright (c) 2026 thorstendb
// SPDX-License-Identifier: MIT
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { AddonInfo, CatalogAddon, CharacterSettings, ADDON_CATEGORIES, getCategoryIconUrl, compareVersionStrings } from '../../electron/shared/types';
import ImagePreview from './ImagePreview';
import RichText, { stripBBCode } from './RichText';
import { shortenCharName } from '../App';
import type { SelectMods } from './AddonTreeItem';
import { classifyInstallState } from '../../electron/shared/installState';
import {
  UNCERTAIN_ADVICE, UncertainDates, catalogUncertainDates, describeUncertainDates, shortDate,
} from '../../electron/shared/updateDates';

/** Tooltip of an uncertain match: the dates that cause it, then what it can mean */
const uncertainTitle = (d: UncertainDates) => `Uncertain match — ${describeUncertainDates(d)} ${UNCERTAIN_ADVICE}`;

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Shared empty set — keeps the default props stable across renders. */
const EMPTY_IDS: ReadonlySet<string> = new Set<string>();

interface OnlineBrowserProps {
  /** Every installed folder name, sub-addon folders included */
  installedDirNames: Set<string>;
  /** Only top-level folders — what actually counts as "this entry is installed" */
  topLevelDirNames?: Set<string>;
  localAddons: AddonInfo[];
  knownAddonNames: Set<string>;
  /** Central install handler from App — one code path for ALL install surfaces
   *  (backup before update, undo log action, overlay-aware LangPatch install) */
  onInstall: (addon: CatalogAddon) => void;
  onLog: (message: string, level?: 'info' | 'warn' | 'error' | 'success') => void;
  onNavigate: (name: string) => void;
  onDelete?: (folderName: string) => void;
  getCharacterSettings?: (folderName: string) => CharacterSettings | undefined;
  onToggleCharSetting?: (addonName: string, character: string, enabled: boolean) => void;
  flex?: number;
  highlightAddonId?: string | null;
  catalogByDir?: Map<string, CatalogAddon>;
  /** App's catalog (the one update detection runs on) — adopted whenever it
   *  changes, so both columns always show the same catalog state */
  catalog?: CatalogAddon[];
  /** Called after the user force-refreshed the catalog here */
  onCatalogRefreshed?: () => void;
  installingAddonId?: string | null;
  installProgress?: Record<string, { phase: string; percent?: number; current?: number; total?: number }>;
  /** Central update-availability check shared with Update All */
  checkUpdateAvailable?: (addon: AddonInfo, catalogAddon: CatalogAddon) => boolean;
  /** Authoritative set of catalog addon IDs with updates (computed in App.tsx) */
  updatableCatalogIds?: Set<string>;
  /** Overlay-classified catalog entries: id → name of the original addon they patch */
  overlayTargets?: Map<string, string>;
  /** Selection state — owned by App so it can be related to the other columns */
  selectedIds?: ReadonlySet<string>;
  leadId?: string | null;
  /** `ordered` is this column's rendered order, needed for Shift ranges */
  onSelectRow?: (id: string, mods: SelectMods, ordered: string[]) => void;
  onClearSelection?: () => void;
  /** Catalog entries related to the selection — pinned above a divider */
  relatedIds?: ReadonlySet<string>;
}

type SortField = 'name' | 'downloads' | 'monthly' | 'date' | 'favorites';

const OnlineBrowser: React.FC<OnlineBrowserProps> = ({
  installedDirNames,
  topLevelDirNames = installedDirNames,
  localAddons,
  knownAddonNames,
  onInstall,
  onLog,
  onNavigate,
  onDelete,
  getCharacterSettings,
  onToggleCharSetting,
  flex,
  highlightAddonId,
  catalogByDir,
  catalog,
  onCatalogRefreshed,
  installingAddonId,
  installProgress,
  checkUpdateAvailable,
  updatableCatalogIds: updatableCatalogIdsProp,
  overlayTargets,
  selectedIds = EMPTY_IDS,
  leadId = null,
  onSelectRow,
  onClearSelection,
  relatedIds = EMPTY_IDS,
}) => {
  const [allAddons, setAllAddons] = useState<CatalogAddon[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [sortField, setSortField] = useState<SortField>('downloads');
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [depsExpandedIds, setDepsExpandedIds] = useState<Set<string>>(new Set());
  const [optDepsExpandedIds, setOptDepsExpandedIds] = useState<Set<string>>(new Set());
  const [charsExpandedIds, setCharsExpandedIds] = useState<Set<string>>(new Set());
  const [descExpandedIds, setDescExpandedIds] = useState<Set<string>>(new Set());
  const [showInstalledOnly, setShowInstalledOnly] = useState(false);
  const [addonDetails, setAddonDetails] = useState<Record<string, { description: string; changeLog: string; md5: string; downloadUrl: string; fileName: string }>>({});
  const [detailsLoading, setDetailsLoading] = useState<Set<string>>(new Set());
  const [dynamicCategories, setDynamicCategories] = useState<Record<string, string>>({});
  const [infoAddonId, setInfoAddonId] = useState<string | null>(null);
  const [jsonPopupIds, setJsonPopupIds] = useState<Set<string>>(new Set());
  const [descPopupId, setDescPopupId] = useState<string | null>(null);
  const descPopupRef = useRef<HTMLDivElement>(null);
  const infoPopupRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // When highlightAddonId changes, clear filters, expand that addon, and scroll to it
  useEffect(() => {
    if (!highlightAddonId) return;
    setSearchQuery('');
    setCategoryFilter('');
    setExpandedIds(prev => new Set(prev).add(highlightAddonId));
    // Selecting it is App's job — it owns the selection across all columns
    // Scroll to the element after render
    requestAnimationFrame(() => {
      const el = scrollRef.current?.querySelector(`[data-catalog-id="${highlightAddonId}"]`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  }, [highlightAddonId]);

  // Fetch addon details on-demand when expanded or info popup opened
  useEffect(() => {
    const targets = [...expandedIds];
    if (infoAddonId) targets.push(infoAddonId);
    for (const targetId of targets) {
      if (!targetId || addonDetails[targetId] || detailsLoading.has(targetId)) continue;
      setDetailsLoading(prev => new Set(prev).add(targetId));
      window.electronAPI.fetchAddonDetails(targetId)
        .then(details => setAddonDetails(prev => ({ ...prev, [targetId]: details })))
        .finally(() => setDetailsLoading(prev => { const next = new Set(prev); next.delete(targetId); return next; }));
    }
  }, [expandedIds, infoAddonId, addonDetails, detailsLoading]);

  // Close info popup on outside click or Escape
  useEffect(() => {
    if (!infoAddonId) return;
    const handleClick = (e: MouseEvent) => {
      if (infoPopupRef.current && !infoPopupRef.current.contains(e.target as Node)) {
        setInfoAddonId(null);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setInfoAddonId(null);
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [infoAddonId]);

  // Close description popup on outside click or Escape
  useEffect(() => {
    if (!descPopupId) return;
    const handleClick = (e: MouseEvent) => {
      if (descPopupRef.current && !descPopupRef.current.contains(e.target as Node)) {
        setDescPopupId(null);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDescPopupId(null);
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [descPopupId]);

  // Fetch the addon list and categories on mount
  useEffect(() => {
    loadList(false);
    window.electronAPI.fetchCategories().then(cats => {
      const map: Record<string, string> = { '': 'All Categories' };
      for (const c of cats) map[c.id] = c.name;
      setDynamicCategories(map);
    }).catch(() => {});
  }, []);

  const loadList = useCallback(async (forceRefresh: boolean) => {
    setLoading(true);
    setLoadError(null);
    try {
      const list = await window.electronAPI.fetchAddonCatalog(forceRefresh);
      setAllAddons(list);
      if (forceRefresh) {
        onLog(`Refreshed addon catalog: ${list.length} addons`, 'info');
        onCatalogRefreshed?.();
      } else {
        onLog(`Loaded addon catalog: ${list.length} addons`, 'info');
      }
    } catch (err: unknown) {
      // Keep the reason around: an empty panel that says "No matching addons"
      // reads like an active filter, not like a failed download.
      setLoadError(errMsg(err));
      onLog(`Failed to load addon catalog: ${errMsg(err)}`, 'error');
    } finally {
      setLoading(false);
    }
  }, [onLog, onCatalogRefreshed]);

  useEffect(() => {
    if (catalog && catalog.length > 0) setAllAddons(catalog);
  }, [catalog]);

  // Category name resolver: dynamic API → hardcoded fallback
  const getCategoryName = useCallback((catId: string) => {
    return dynamicCategories[catId] || ADDON_CATEGORIES[catId] || `Category ${catId}`;
  }, [dynamicCategories]);

  // Build sorted list of unique categories from the data
  const categoryOptions = useMemo(() => {
    const cats = new Map<string, string>();
    for (const addon of allAddons) {
      const catId = addon.categoryId;
      if (!cats.has(catId)) {
        cats.set(catId, getCategoryName(catId));
      }
    }
    return Array.from(cats.entries()).sort((a, b) => a[1].localeCompare(b[1]));
  }, [allAddons, getCategoryName]);

  // Filter and sort
  const filteredAddons = useMemo(() => {
    let list = allAddons;

    // Category filter
    if (categoryFilter) {
      list = list.filter((a) => a.categoryId === categoryFilter);
    }

    // Installed-only filter (primary directory must be installed on its own)
    if (showInstalledOnly) {
      list = list.filter((a) => a.directories.length > 0 && topLevelDirNames.has(a.directories[0]));
    }

    // Search filter
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      list = list.filter(
        (a) =>
          a.name.toLowerCase().includes(q) ||
          a.author.toLowerCase().includes(q)
      );
    }

    // Sort
    const sorted = [...list];
    switch (sortField) {
      case 'name':
        sorted.sort((a, b) => a.name.localeCompare(b.name));
        break;
      case 'downloads':
        sorted.sort((a, b) => b.totalDownloads - a.totalDownloads);
        break;
      case 'monthly':
        sorted.sort((a, b) => b.monthlyDownloads - a.monthlyDownloads);
        break;
      case 'date':
        sorted.sort((a, b) => b.date - a.date);
        break;
      case 'favorites':
        sorted.sort((a, b) => b.favorites - a.favorites);
        break;
    }

    return sorted;
  }, [allAddons, categoryFilter, searchQuery, sortField, showInstalledOnly, topLevelDirNames]);

  // All installs route through the central App handler so every surface gets
  // identical behavior: backup before update, undo log action, overlay-aware
  // LangPatch handling, rescan and snapshot commit.
  const handleInstall = onInstall;

  const formatNumber = (n: number) => {
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
    return String(n);
  };

  const formatDate = (ts: number) => {
    return new Date(ts * 1000).toLocaleDateString('en-GB', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  };

  /** Primary install: the addon's first/main directory is a top-level local folder */
  /** Installed: the addon's main dir exists as a FOLDER OF ITS OWN in AddOns/ */
  const isInstalled = (addon: CatalogAddon) =>
    classifyInstallState(addon.directories, topLevelDirNames, installedDirNames) === 'installed';

  /** Bundled: a dir of this entry is present, but owned by another addon */
  const isBundledOnly = (addon: CatalogAddon) =>
    classifyInstallState(addon.directories, topLevelDirNames, installedDirNames) === 'bundled';

  /** Sub-addon folder → the top-level addon whose folder holds it. */
  const bundledHostByDir = useMemo(() => {
    const map = new Map<string, AddonInfo>();
    for (const a of localAddons) {
      for (const sub of a.subAddons) {
        if (!map.has(sub.folderName)) map.set(sub.folderName, a);
      }
    }
    return map;
  }, [localAddons]);

  /** Name of the addon a bundled copy sits in — for the 🟡 tooltip. */
  const bundledHostName = useCallback(
    (addon: CatalogAddon): string | undefined => {
      for (const dir of addon.directories) {
        const host = bundledHostByDir.get(dir);
        if (host) return host.title || host.folderName;
      }
      return undefined;
    },
    [bundledHostByDir]
  );

  // Build a map from directory name -> local AddonInfo for dependency lookup
  const localAddonByDir = useMemo(() => {
    const map = new Map<string, AddonInfo>();
    for (const a of localAddons) {
      map.set(a.folderName, a);
    }
    return map;
  }, [localAddons]);

  // Installed AddOnVersion by folder name — used to check dependency minimums
  // (same rule as the AddOns/Libraries panels: "Name>=NN" must be satisfied
  // by the installed AddOnVersion, not just by folder presence).
  const installedVersions = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of localAddons) {
      map.set(a.folderName, a.addonVersion);
      for (const sub of a.subAddons) map.set(sub.folderName, sub.addonVersion);
    }
    return map;
  }, [localAddons]);

  /** Dependency satisfied only if installed AND the AddOnVersion meets "Name>=NN". */
  const getDepStatus = useCallback(
    (dep: { name: string; minVersion?: number }): { installed: boolean; outdated: boolean } => {
      const installed = knownAddonNames.has(dep.name);
      if (!installed) return { installed: false, outdated: false };
      if (dep.minVersion === undefined) return { installed: true, outdated: false };
      const ver = installedVersions.get(dep.name);
      return { installed: true, outdated: ver !== undefined && ver < dep.minVersion };
    },
    [knownAddonNames, installedVersions]
  );

  /** Get the local installed version string for an online addon (first matching dir) */
  const getLocalVersion = useCallback(
    (addon: CatalogAddon): string | undefined => {
      for (const dir of addon.directories) {
        const local = localAddonByDir.get(dir);
        if (local && local.version) return local.version;
      }
      return undefined;
    },
    [localAddonByDir]
  );

  /** Uncertain match: the catalog version reads older than the installed
   *  one, but it was published later — returns the two dates (see updateDates.ts) */
  const getUncertainDates = useCallback(
    (addon: CatalogAddon): UncertainDates | undefined => {
      for (const dir of addon.directories) {
        const local = localAddonByDir.get(dir);
        if (local && local.version) return catalogUncertainDates(local, addon);
      }
      return undefined;
    },
    [localAddonByDir]
  );

  // Use the authoritative set of updatable catalog IDs from App.tsx.
  // This ensures the ESOUI tree shows the exact same updates as the
  // AddOns/Libraries panels (same matching priority chain).
  const updatableAddonIds = updatableCatalogIdsProp ?? new Set<string>();

  // Rendered order: entries related to the selection on top, then updatables,
  // then the rest.  Keyboard navigation and Shift ranges follow this, not the
  // raw filter order.
  const { relatedRows, updatableRows, restRows, orderedAddons } = useMemo(() => {
    const related = filteredAddons.filter((a) => relatedIds.has(a.id));
    const remaining = filteredAddons.filter((a) => !relatedIds.has(a.id));
    const updatable = remaining.filter((a) => updatableAddonIds.has(a.id));
    const rest = remaining.filter((a) => !updatableAddonIds.has(a.id));
    return {
      relatedRows: related,
      updatableRows: updatable,
      restRows: rest,
      orderedAddons: [...related, ...updatable, ...rest],
    };
  }, [filteredAddons, relatedIds, updatableAddonIds]);

  // Get combined dependencies for an online addon (from its locally installed dirs)
  const getDepsForOnlineAddon = useCallback(
    (addon: CatalogAddon) => {
      const deps: { name: string; minVersion?: number }[] = [];
      const seen = new Set<string>();
      for (const dir of addon.directories) {
        const local = localAddonByDir.get(dir);
        if (local) {
          for (const dep of local.dependsOn) {
            if (!seen.has(dep.name)) {
              seen.add(dep.name);
              deps.push(dep);
            }
          }
        }
      }
      return deps.sort((a, b) => a.name.localeCompare(b.name));
    },
    [localAddonByDir]
  );

  // Get combined optional dependencies for an online addon
  const getOptDepsForOnlineAddon = useCallback(
    (addon: CatalogAddon) => {
      const deps: { name: string; minVersion?: number }[] = [];
      const seen = new Set<string>();
      for (const dir of addon.directories) {
        const local = localAddonByDir.get(dir);
        if (local) {
          for (const dep of local.optionalDependsOn) {
            if (!seen.has(dep.name)) {
              seen.add(dep.name);
              deps.push(dep);
            }
          }
        }
      }
      return deps.sort((a, b) => a.name.localeCompare(b.name));
    },
    [localAddonByDir]
  );

  /** The rendered order, as plain ids — what a Shift range has to follow. */
  const orderedIds = useMemo(() => orderedAddons.map((a) => a.id), [orderedAddons]);

  /** Click-to-select, mirroring the local trees (Ctrl toggles, Shift ranges). */
  const handleRowClick = useCallback(
    (id: string, e: React.MouseEvent) => {
      onSelectRow?.(id, { toggle: e.metaKey || e.ctrlKey, range: e.shiftKey }, orderedIds);
    },
    [onSelectRow, orderedIds]
  );

  // Keyboard navigation for online browsing
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (orderedAddons.length === 0) return;
      const key = e.key;
      if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape'].includes(key)) return;
      e.preventDefault();

      if (key === 'Escape') {
        // Same as the local trees: clear the selection (collapse-all has its
        // own button in the header)
        onClearSelection?.();
        return;
      }

      const currentIdx = leadId ? orderedAddons.findIndex((a) => a.id === leadId) : -1;

      /**
       * Move the cursor to `idx` (wrapping) and scroll it into view.  Plain
       * arrows replace the selection, Shift+arrow grows it.
       */
      const moveTo = (idx: number) => {
        const target = orderedAddons[(idx + orderedAddons.length) % orderedAddons.length];
        onSelectRow?.(target.id, e.shiftKey ? { extend: true } : {}, orderedIds);
        requestAnimationFrame(() => {
          const el = scrollRef.current?.querySelector(`[data-catalog-id="${target.id}"]`);
          el?.scrollIntoView({ block: 'nearest' });
        });
      };

      if (key === 'ArrowDown') {
        moveTo(currentIdx + 1);
      } else if (key === 'ArrowUp') {
        moveTo(currentIdx > 0 ? currentIdx - 1 : orderedAddons.length - 1);
      } else if (key === 'ArrowRight' || key === 'ArrowLeft') {
        // Right opens the focused entry, Left closes it — and once there is
        // nothing left to open/close, they move the focus down/up instead.
        const id = currentIdx >= 0 ? orderedAddons[currentIdx].id : null;
        const isExpanded = id !== null && expandedIds.has(id);
        if (key === 'ArrowRight') {
          if (id !== null && !isExpanded) setExpandedIds(prev => new Set(prev).add(id));
          else moveTo(currentIdx + 1);
        } else {
          if (isExpanded) setExpandedIds(prev => { const next = new Set(prev); next.delete(id!); return next; });
          else moveTo(currentIdx > 0 ? currentIdx - 1 : orderedAddons.length - 1);
        }
      } else if (key === 'Enter') {
        if (currentIdx >= 0) {
          const id = orderedAddons[currentIdx].id;
          setExpandedIds(prev => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id); else next.add(id);
            return next;
          });
        } else if (orderedAddons.length > 0) {
          onSelectRow?.(orderedAddons[0].id, {}, orderedIds);
        }
      }
    },
    [orderedAddons, orderedIds, leadId, expandedIds, onSelectRow, onClearSelection]
  );

  return (
    <div className="tree-panel online-browser" style={flex != null ? { flex } : undefined}>
      <div className="tree-panel-header">
        <span>Online Browse</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          {selectedIds.size > 1 && (
            <span className="count selected-count" title="Selected entries in this column">{selectedIds.size} selected</span>
          )}
          <button className="collapse-all-btn" onClick={() => {
            setExpandedIds(new Set());
            setDepsExpandedIds(new Set());
            setOptDepsExpandedIds(new Set());
            setCharsExpandedIds(new Set());
            setDescExpandedIds(new Set());
          }} title="Collapse all">⏶</button>
          <span className="count">{filteredAddons.length}</span>
        </div>
      </div>
      <div className="online-filters">
        <input
          type="text"
          className="online-search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search catalog..."
          spellCheck={false}
        />
        <select
          className="online-select"
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
        >
          <option value="">All Categories</option>
          {categoryOptions.map(([id, name]) => (
            <option key={id} value={id}>{name}</option>
          ))}
        </select>
        <select
          className="online-select"
          value={sortField}
          onChange={(e) => setSortField(e.target.value as SortField)}
        >
          <option value="downloads">Total Downloads</option>
          <option value="monthly">Monthly Downloads</option>
          <option value="date">Last Updated</option>
          <option value="favorites">Favorites</option>
          <option value="name">Name</option>
        </select>
        <label className="online-installed-filter" title="Show only addons that are installed locally">
          <input
            type="checkbox"
            checked={showInstalledOnly}
            onChange={(e) => setShowInstalledOnly(e.target.checked)}
          />
          Installed
        </label>
        <button
          className="online-refresh-btn"
          onClick={() => loadList(true)}
          disabled={loading}
          title="Refresh catalog from ESOUI"
        >
          🔄
        </button>
      </div>
      <div className="tree-scroll" ref={scrollRef} tabIndex={0} onKeyDown={handleKeyDown}>
        {loading && allAddons.length === 0 ? (
          <div className="empty-state">
            <div className="icon">🌐</div>
            <p>Loading addon catalog...</p>
          </div>
        ) : loadError && allAddons.length === 0 ? (
          <div className="empty-state">
            <div className="icon">⚠️</div>
            <p>Addon catalog could not be loaded</p>
            <p style={{ fontSize: '0.85em', opacity: 0.8, maxWidth: '32em' }}>{loadError}</p>
            <p style={{ fontSize: '0.85em', opacity: 0.8, maxWidth: '32em' }}>
              YAAM could not reach api.mmoui.com. Check firewall, antivirus (HTTPS scanning),
              VPN or DNS — Minion uses the same server.
            </p>
            <button onClick={() => loadList(true)} style={{ marginTop: '0.75em' }}>
              Retry
            </button>
          </div>
        ) : filteredAddons.length === 0 ? (
          <div className="empty-state">
            <div className="icon">🔍</div>
            <p>No matching addons</p>
          </div>
        ) : (() => {
          const renderAddon = (addon: CatalogAddon) => {
            const installed = isInstalled(addon);
            const bundledOnly = !installed && isBundledOnly(addon);
            const host = bundledOnly ? bundledHostName(addon) : undefined;
            const bundledNote = host
              ? `Not installed — a copy ships inside "${host}". Installing puts a second, separate copy next to it.`
              : 'Not installed (shared library present)';
            const localVer = installed ? getLocalVersion(addon) : undefined;
            const hasUpdate = updatableAddonIds.has(addon.id);
            const isLocalNewer = installed && localVer && addon.version
              ? compareVersionStrings(localVer, addon.version, addon.date) > 0
              : false;
            const uncertainDates = isLocalNewer ? getUncertainDates(addon) : undefined;
            const uncertain = !!uncertainDates;
            const isExpanded = expandedIds.has(addon.id);
            const isCurrentlyInstalling = installingAddonId === addon.id;
            const catName = getCategoryName(addon.categoryId);
            const deps = getDepsForOnlineAddon(addon);
            const optDeps = getOptDepsForOnlineAddon(addon);
            // Get character settings for first installed dir (a bundled dir has
            // character settings of its own, so this one may be nested)
            const installedDir = addon.directories.find((dir) => installedDirNames.has(dir));
            // Deleting must only ever target a folder that sits in AddOns/ itself
            const deletableDir = addon.directories.find((dir) => topLevelDirNames.has(dir));
            const charSettings = installedDir && getCharacterSettings ? getCharacterSettings(installedDir) : undefined;
            const hasChars = charSettings && Object.keys(charSettings).length > 0;

            return (
              <div key={addon.id} className="tree-item" data-catalog-id={addon.id} style={hasUpdate ? { background: 'var(--bg-update)' } : undefined}>
                <div
                  className={`tree-item-row ${selectedIds.has(addon.id) ? 'selected' : ''} ${hasUpdate ? 'has-update' : ''}`}
                  onClick={(e) => handleRowClick(addon.id, e)}
                >
                  <span
                    className={`tree-chevron ${isExpanded ? 'expanded' : ''}`}
                    onClick={() => setExpandedIds(prev => {
                      const next = new Set(prev);
                      if (isExpanded) next.delete(addon.id); else next.add(addon.id);
                      return next;
                    })}
                    title={isExpanded ? 'Collapse' : 'Expand'}
                  >▶</span>
                  <span className="tree-icon" title={installed ? 'Installed locally' : bundledOnly ? bundledNote : 'Not installed'}>{installed ? '🟢' : bundledOnly ? '🟡' : '⚪'}</span>
                  {addon.categoryId && (
                    <img
                      className="tree-cat-icon"
                      src={getCategoryIconUrl(addon.categoryId)}
                      alt=""
                      onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                    />
                  )}
                  <span className="tree-label">
                    {addon.name}
                    {addon.version && <span className="tree-version"> v{addon.version}</span>}
                    {/* An uncertain match is caused by the dates: show them with the versions */}
                    {uncertainDates && <span className="tree-version"> ({shortDate(uncertainDates.candidate)})</span>}
                    {localVer && (hasUpdate || isLocalNewer) && (
                      <span className="tree-local-version">
                        {' '}[local: v{localVer}{uncertainDates && ` (${shortDate(uncertainDates.installed)})`}]
                      </span>
                    )}
                    {hasUpdate && <span className="tree-update-badge" title="Update available — catalog has a newer version">⬆️</span>}
                    {isLocalNewer && (uncertainDates
                      ? <span className="tree-regression-badge" title={uncertainTitle(uncertainDates)}>❓</span>
                      : <span className="tree-regression-badge" title="Local version is newer than catalog — possible version scheme change">⚠️</span>)}
                    {overlayTargets?.has(addon.id) && (
                      <span className="tree-overlay-badge" title={`Language patch / fix pack for "${overlayTargets.get(addon.id)}" — installs into its folder as an overlay (main identity preserved)`}> 🧩</span>
                    )}
                  </span>
                  <span className="tree-row-actions">
                    <button
                      className="row-btn row-btn-info"
                      onClick={(e) => { e.stopPropagation(); setInfoAddonId(addon.id); }}
                      title="Show addon details"
                    >
                      i
                    </button>
                    <button
                      className={`row-btn row-btn-install`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleInstall(addon);
                      }}
                      disabled={isCurrentlyInstalling}
                      title={uncertainDates ? `Install catalog version v${addon.version}. ${uncertainTitle(uncertainDates)}`
                        : isLocalNewer ? `Downgrade to catalog version (v${addon.version})` : installed ? 'Reinstall' : bundledOnly ? bundledNote : 'Install'}
                    >
                      {isCurrentlyInstalling ? '⏳' : uncertain ? '❓' : isLocalNewer ? '⬇️' : installed ? '🔄' : '📥'}
                    </button>
                    {installed && onDelete && deletableDir && (
                      <button
                        className="row-btn row-btn-delete"
                        onClick={(e) => { e.stopPropagation(); onDelete(deletableDir); }}
                        title="Delete addon"
                      >
                        🗑️
                      </button>
                    )}
                  </span>
                </div>
                {isCurrentlyInstalling && (() => {
                  const progress = installProgress?.[addon.id];
                  if (!progress) return null;
                  const isIndeterminate = progress.phase === 'resolving';
                  const pct = isIndeterminate ? 100 : (progress.percent || 0);
                  const prefix = progress.total && progress.total > 1 ? `${progress.current}/${progress.total} ` : '';
                  const label = progress.phase === 'resolving' ? `${prefix}Resolving...`
                    : progress.phase === 'downloading' ? `${prefix}Downloading ${progress.percent || 0}%`
                    : `${prefix}Extracting…`;
                  return (
                    <div className="install-progress-container">
                      <div className="install-progress-track">
                        <div className={`install-progress-fill ${isIndeterminate ? 'indeterminate' : ''}`} style={{ width: `${pct}%` }} />
                      </div>
                      <span className="install-progress-label">{label}</span>
                    </div>
                  );
                })()}
                {isExpanded && (
                  <div className="tree-children">
                    {/* Image preview */}
                    {addon.thumbnails.length > 0 && (
                      <ImagePreview thumbnails={addon.thumbnails} images={addon.images} />
                    )}

                    {/* Author */}
                    <div className="tree-detail">
                      <span className="detail-label">Author:</span> {addon.author}
                    </div>
                    {/* Description (loaded on demand) */}
                    {detailsLoading.has(addon.id) && (
                      <div className="tree-detail" style={{ opacity: 0.6 }}>Loading description…</div>
                    )}
                    {addonDetails[addon.id]?.description && (
                      <div
                        className={`tree-detail desc-expandable ${descExpandedIds.has(addon.id) ? 'desc-expanded' : ''}`}
                        onClick={(e) => { e.stopPropagation(); setDescExpandedIds(prev => { const s = new Set(prev); if (s.has(addon.id)) s.delete(addon.id); else s.add(addon.id); return s; }); }}
                        title={descExpandedIds.has(addon.id) ? 'Click to collapse' : 'Click to expand'}
                      >
                        <span className="detail-label"><span className="desc-chevron">{descExpandedIds.has(addon.id) ? '▼' : '▶'}</span>Description:</span>
                        <button
                          className="desc-popup-btn"
                          onClick={(e) => { e.stopPropagation(); setDescPopupId(addon.id); }}
                          title="Open description in popup"
                        >
                          DESCR
                        </button>
                        {' '}
                        {descExpandedIds.has(addon.id) ? <span className="desc-clamped"><RichText text={addonDetails[addon.id].description} /></span> : stripBBCode(addonDetails[addon.id].description)}
                      </div>
                    )}
                    {descPopupId === addon.id && addonDetails[addon.id]?.description && (
                      <div ref={descPopupRef} className="desc-popup" onClick={(e) => e.stopPropagation()}>
                        <div className="catalog-json-header">
                          <span>Description — {addon.name}</span>
                          <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                            <button className="popup-copy-btn" onClick={() => {
                              const sel = window.getSelection()?.toString();
                              const text = sel && descPopupRef.current?.contains(window.getSelection()?.anchorNode || null) ? sel : stripBBCode(addonDetails[addon.id].description);
                              navigator.clipboard?.writeText(text);
                            }} title="Copy selected or all text">Copy</button>
                            <button className="restore-close-btn" onClick={() => setDescPopupId(null)} title="Close">✕</button>
                          </div>
                        </div>
                        <div className="desc-popup-content desc-clamped"><RichText text={addonDetails[addon.id].description} /></div>
                      </div>
                    )}
                    {/* Category */}
                    <div className="tree-detail">
                      <span className="detail-label">Category:</span>
                      {addon.categoryId && (
                        <img
                          className="category-icon"
                          src={getCategoryIconUrl(addon.categoryId)}
                          alt=""
                          onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                        />
                      )}
                      {' '}{catName}
                    </div>
                    {/* Version */}
                    {addon.version && (
                      <div className="tree-detail">
                        <span className="detail-label">Version:</span> {addon.version}
                      </div>
                    )}
                    {/* Updated */}
                    <div className="tree-detail">
                      <span className="detail-label">Updated:</span> {formatDate(addon.date)}
                    </div>
                    {/* Downloads */}
                    <div className="tree-detail">
                      <span className="detail-label">Downloads:</span> {addon.totalDownloads.toLocaleString()} total / {addon.monthlyDownloads.toLocaleString()} monthly
                    </div>
                    {/* Favorites */}
                    <div className="tree-detail">
                      <span className="detail-label">Favorites:</span> {addon.favorites.toLocaleString()}
                    </div>
                    {/* Compatible */}
                    {addon.compatibility.length > 0 && (
                      <div className="tree-detail">
                        <span className="detail-label">Compatible:</span>{' '}
                        {addon.compatibility.slice(0, 3).map((c) => c.name).join(', ')}
                        {addon.compatibility.length > 3 && ` +${addon.compatibility.length - 3} more`}
                      </div>
                    )}
                    {/* Dirs */}
                    {addon.directories.length > 0 && (
                      <div className="tree-detail">
                        <span className="detail-label">Dirs:</span> {addon.directories.join(', ')}
                      </div>
                    )}

                    {/* Dependencies - expandable subtree */}
                    {deps.length > 0 && (
                      <div className="tree-item">
                        <div
                          className="tree-subtree-row"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDepsExpandedIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(addon.id)) next.delete(addon.id);
                              else next.add(addon.id);
                              return next;
                            });
                          }}
                        >
                          <span className={`tree-chevron ${depsExpandedIds.has(addon.id) ? 'expanded' : ''}`}>▶</span>
                          <span className="detail-label">Dependencies</span>
                          <span className="tree-badge-small">{deps.length}</span>
                        </div>
                        {depsExpandedIds.has(addon.id) && (
                          <div className="tree-children">
                            {deps.map((dep, i) => {
                              const { installed: isDepInstalled, outdated: isDepOutdated } = getDepStatus(dep);
                              const depCatalog = catalogByDir?.get(dep.name);
                              const isDepInstalling = depCatalog && installingAddonId === depCatalog.id;
                              return (
                              <div key={i} className={`tree-subtree-leaf ${!isDepInstalled || isDepOutdated ? 'dep-missing' : ''}`}>
                                <span className="tree-leaf-icon">{!isDepInstalled ? '❌' : isDepOutdated ? '⚠️' : '📎'}</span>
                                <span
                                  className="dep-link"
                                  onClick={(e) => { e.stopPropagation(); onNavigate(dep.name); }}
                                >
                                  {dep.name}
                                </span>
                                {dep.minVersion !== undefined && (
                                  <span className="dep-version">≥{dep.minVersion}</span>
                                )}
                                {!isDepInstalled && (
                                  <span className="dep-not-installed">not installed</span>
                                )}
                                <span className="dep-actions">
                                  {depCatalog && (
                                    <button
                                      className="row-btn row-btn-install dep-btn"
                                      onClick={(e) => { e.stopPropagation(); handleInstall(depCatalog); }}
                                      disabled={!!isDepInstalling}
                                      title={isDepInstalled ? 'Reinstall' : 'Install'}
                                    >
                                      {isDepInstalling ? '⏳' : isDepInstalled ? '🔄' : '📥'}
                                    </button>
                                  )}
                                  {isDepInstalled && onDelete && (
                                    <button
                                      className="row-btn row-btn-delete dep-btn"
                                      onClick={(e) => { e.stopPropagation(); onDelete(dep.name); }}
                                      title="Delete dependency"
                                    >
                                      🗑️
                                    </button>
                                  )}
                                </span>
                              </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Optional Dependencies - expandable subtree */}
                    {optDeps.length > 0 && (
                      <div className="tree-item">
                        <div
                          className="tree-subtree-row"
                          onClick={(e) => {
                            e.stopPropagation();
                            setOptDepsExpandedIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(addon.id)) next.delete(addon.id);
                              else next.add(addon.id);
                              return next;
                            });
                          }}
                        >
                          <span className={`tree-chevron ${optDepsExpandedIds.has(addon.id) ? 'expanded' : ''}`}>▶</span>
                          <span className="detail-label">Optional</span>
                          <span className="tree-badge-small">{optDeps.length}</span>
                        </div>
                        {optDepsExpandedIds.has(addon.id) && (
                          <div className="tree-children">
                            {optDeps.map((dep, i) => {
                              const { installed: isDepInstalled, outdated: isDepOutdated } = getDepStatus(dep);
                              const depCatalog = catalogByDir?.get(dep.name);
                              const isDepInstalling = depCatalog && installingAddonId === depCatalog.id;
                              return (
                              <div key={i} className={`tree-subtree-leaf ${!isDepInstalled || isDepOutdated ? 'dep-missing' : ''}`}>
                                <span className="tree-leaf-icon">{!isDepInstalled ? '❌' : isDepOutdated ? '⚠️' : '📎'}</span>
                                <span
                                  className="dep-link"
                                  onClick={(e) => { e.stopPropagation(); onNavigate(dep.name); }}
                                >
                                  {dep.name}
                                </span>
                                {dep.minVersion !== undefined && (
                                  <span className="dep-version">≥{dep.minVersion}</span>
                                )}
                                {!isDepInstalled && (
                                  <span className="dep-not-installed">not installed</span>
                                )}
                                <span className="dep-actions">
                                  {depCatalog && (
                                    <button
                                      className="row-btn row-btn-install dep-btn"
                                      onClick={(e) => { e.stopPropagation(); handleInstall(depCatalog); }}
                                      disabled={!!isDepInstalling}
                                      title={isDepInstalled ? 'Reinstall' : 'Install'}
                                    >
                                      {isDepInstalling ? '⏳' : isDepInstalled ? '🔄' : '📥'}
                                    </button>
                                  )}
                                  {isDepInstalled && onDelete && (
                                    <button
                                      className="row-btn row-btn-delete dep-btn"
                                      onClick={(e) => { e.stopPropagation(); onDelete(dep.name); }}
                                      title="Delete optional dependency"
                                    >
                                      🗑️
                                    </button>
                                  )}
                                </span>
                              </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Character settings for installed addons */}
                    {hasChars && (
                      <div className="tree-item">
                        <div
                          className="tree-subtree-row"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCharsExpandedIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(addon.id)) next.delete(addon.id);
                              else next.add(addon.id);
                              return next;
                            });
                          }}
                        >
                          <span className={`tree-chevron ${charsExpandedIds.has(addon.id) ? 'expanded' : ''}`}>▶</span>
                          <span className="detail-label">Characters</span>
                          <span className="tree-badge-small">{Object.keys(charSettings!).length}</span>
                        </div>
                        {charsExpandedIds.has(addon.id) && (
                          <div className="tree-children">
                            {Object.entries(charSettings!)
                              .sort(([a], [b]) => a.localeCompare(b))
                              .map(([charName, enabled]) => (
                                <div key={charName} className="tree-subtree-leaf char-setting-row">
                                  <label
                                    className="char-checkbox-label"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={enabled}
                                      onChange={(e) => {
                                        e.stopPropagation();
                                        if (installedDir) {
                                          onToggleCharSetting?.(installedDir, charName, e.target.checked);
                                        }
                                      }}
                                    />
                                    <span className="char-name">{shortenCharName(charName)}</span>
                                  </label>
                                </div>
                              ))}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Links row at bottom */}
                    <div className="tree-detail catalog-links">
                      {installed && installedDir && (
                        <span
                          className="dep-link"
                          onClick={(e) => { e.stopPropagation(); onNavigate(installedDir); }}
                          title={`Go to ${installedDir} in local tree`}
                        >
                          📍 Go to local tree
                        </span>
                      )}
                      <a
                        className="online-link"
                        href={addon.infoUrl}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          window.electronAPI.openExternalUrl(addon.infoUrl);
                        }}
                        title="Open addon page in browser"
                      >
                        🔗 Addon Page
                      </a>
                    </div>
                  </div>
                )}
              </div>
            );
          };
          return (
            <>
              {relatedRows.map(renderAddon)}
              {relatedRows.length > 0 && updatableRows.length + restRows.length > 0 && (
                <div className="tree-related-spacer" title="Related to the selection: installed counterpart and dependencies" />
              )}
              {updatableRows.map(renderAddon)}
              {updatableRows.length > 0 && restRows.length > 0 && <div className="tree-update-spacer" />}
              {restRows.map(renderAddon)}
            </>
          );
        })()}
      </div>

      {/* Info popup for ESOUI addon details */}
      {infoAddonId && (() => {
        const infoAddon = allAddons.find(a => a.id === infoAddonId);
        if (!infoAddon) return null;
        const details = addonDetails[infoAddonId];
        const isLoading = detailsLoading.has(infoAddonId);
        const installedDir = infoAddon.directories.find(dir => installedDirNames.has(dir));
        const localAddon = installedDir ? localAddons.find(a => a.folderName === installedDir) : undefined;
        return (
          <div className="unsaved-overlay" onClick={(e) => { e.stopPropagation(); setInfoAddonId(null); }}>
            <div ref={infoPopupRef} className="addon-info-popup" onClick={(e) => e.stopPropagation()}>
              <div className="catalog-json-header">
                <span>ℹ️ {infoAddon.name}</span>
                <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                  <div className="info-view-toggle">
                    <button className={`info-toggle-btn${!jsonPopupIds.has(infoAddon.id) ? ' active' : ''}`} onClick={() => setJsonPopupIds(prev => { const s = new Set(prev); s.delete(infoAddon.id); return s; })}>Info</button>
                    <button className={`info-toggle-btn${jsonPopupIds.has(infoAddon.id) ? ' active' : ''}`} onClick={() => setJsonPopupIds(prev => new Set(prev).add(infoAddon.id))}>JSON</button>
                  </div>
                  <button className="restore-close-btn" onClick={() => setInfoAddonId(null)} title="Close">✕</button>
                </div>
              </div>
              {(() => {
                const installed = infoAddon.directories.some(dir => topLevelDirNames.has(dir));
                const localAddonForBtn = installedDir ? localAddons.find(a => a.folderName === installedDir) : undefined;
                const hasUpdate = installed && localAddonForBtn && checkUpdateAvailable
                  ? checkUpdateAvailable(localAddonForBtn, infoAddon) : false;
                const isLocalNewer = installed && localAddonForBtn && infoAddon.version
                  ? compareVersionStrings(localAddonForBtn.version, infoAddon.version, infoAddon.date) > 0 : false;
                const uncertainDates = isLocalNewer && localAddonForBtn ? catalogUncertainDates(localAddonForBtn, infoAddon) : undefined;
                const uncertain = !!uncertainDates;
                const isCurrentlyInstalling = installingAddonId === infoAddon.id;
                return (
                  <>
                  <div className="addon-info-actions">
                    <button className="info-action-btn" onClick={() => { setInfoAddonId(null); handleInstall(infoAddon); }} disabled={isCurrentlyInstalling}
                      title={isCurrentlyInstalling ? 'Installing…' : hasUpdate ? 'Update to catalog version' : uncertainDates ? uncertainTitle(uncertainDates) : isLocalNewer ? `Downgrade to v${infoAddon.version}` : installed ? 'Reinstall' : 'Install'}>
                      {isCurrentlyInstalling ? '⏳' : hasUpdate ? '⬆️' : uncertain ? '❓' : isLocalNewer ? '⬇️' : installed ? '🔄' : '📥'} {isCurrentlyInstalling ? 'Installing…' : hasUpdate ? 'Update' : uncertain ? 'Install (uncertain match)' : isLocalNewer ? 'Downgrade' : installed ? 'Reinstall' : 'Install'}
                    </button>
                    {installed && onDelete && installedDir && (
                      <button className="info-action-btn danger" onClick={() => { setInfoAddonId(null); onDelete(installedDir); }} title="Delete installed addon">
                        🗑️ Delete
                      </button>
                    )}
                    {infoAddon.infoUrl && (
                      <button className="info-action-btn" onClick={() => window.electronAPI.openExternalUrl(infoAddon.infoUrl)} title="Open ESOUI page">
                        🌐 ESOUI
                      </button>
                    )}
                    {installed && (
                      <button className="info-action-btn" onClick={() => { setInfoAddonId(null); onNavigate(infoAddon.name); }} title="Find in addon/library tree">
                        🔍 Find
                      </button>
                    )}
                  </div>
                  {uncertainDates && (
                    // The dates are the cause of the uncertain match: spelled out, not only in a tooltip
                    <div style={{ padding: '0 12px 8px', fontSize: '0.85em', color: 'var(--yellow)' }}>
                      ❓ Uncertain match — {describeUncertainDates(uncertainDates)} {UNCERTAIN_ADVICE}
                    </div>
                  )}
                  </>
                );
              })()}
              {!jsonPopupIds.has(infoAddonId) ? (
              <div className="addon-info-content">
                <table className="addon-info-table">
                  <tbody>
                    <tr><td className="info-label">Name</td><td>{infoAddon.name}</td></tr>
                    <tr><td className="info-label">Author</td><td>{infoAddon.author}</td></tr>
                    <tr><td className="info-label">Version</td><td>{infoAddon.version}</td></tr>
                    <tr><td className="info-label">Category</td><td>{getCategoryName(infoAddon.categoryId)}</td></tr>
                    <tr><td className="info-label">Updated</td><td>{formatDate(infoAddon.date)}</td></tr>
                    <tr><td className="info-label">Downloads</td><td>{infoAddon.totalDownloads.toLocaleString()} total / {infoAddon.monthlyDownloads.toLocaleString()} monthly</td></tr>
                    <tr><td className="info-label">Favorites</td><td>{infoAddon.favorites.toLocaleString()}</td></tr>
                    {infoAddon.compatibility.length > 0 && (
                      <tr><td className="info-label">Compatible</td><td>{infoAddon.compatibility.map(c => `${c.name} (${c.version})`).join(', ')}</td></tr>
                    )}
                    <tr><td className="info-label">Directories</td><td>{infoAddon.directories.join(', ')}</td></tr>
                    {infoAddon.donationLink && (
                      <tr><td className="info-label">Donation</td><td>
                        <a className="online-link" href={infoAddon.donationLink} onClick={(e) => { e.preventDefault(); window.electronAPI.openExternalUrl(infoAddon.donationLink); }}>Link</a>
                      </td></tr>
                    )}
                    <tr><td className="info-label">Page</td><td>
                      <a className="online-link" href={infoAddon.infoUrl} onClick={(e) => { e.preventDefault(); window.electronAPI.openExternalUrl(infoAddon.infoUrl); }}>{infoAddon.infoUrl}</a>
                    </td></tr>
                    {localAddon && (
                      <>
                        <tr><td className="info-label" colSpan={2} style={{ paddingTop: '10px', fontWeight: 700, opacity: 0.7 }}>— Local Info —</td></tr>
                        {localAddon.description && <tr><td className="info-label">Description</td><td style={{ whiteSpace: 'pre-wrap' }}><RichText text={localAddon.description} /></td></tr>}
                        {localAddon.apiVersion && <tr><td className="info-label">API Version</td><td>{localAddon.apiVersion}</td></tr>}
                        {localAddon.dependsOn.length > 0 && <tr><td className="info-label">Dependencies</td><td>{localAddon.dependsOn.map(d => d.name).join(', ')}</td></tr>}
                        {localAddon.savedVariables.length > 0 && <tr><td className="info-label">SavedVars</td><td>{localAddon.savedVariables.join(', ')}</td></tr>}
                      </>
                    )}
                    {isLoading && (
                      <tr><td colSpan={2} style={{ opacity: 0.6 }}>Loading online details…</td></tr>
                    )}
                    {details?.description && (
                      <tr><td className="info-label">Online Description</td><td style={{ whiteSpace: 'pre-wrap' }}><RichText text={details.description} /></td></tr>
                    )}
                    {details?.changeLog && (
                      <tr><td className="info-label">ChangeLog</td><td style={{ whiteSpace: 'pre-wrap' }}><RichText text={details.changeLog} /></td></tr>
                    )}
                    {details?.md5 && (
                      <tr><td className="info-label">MD5</td><td style={{ fontFamily: 'monospace', fontSize: '0.786rem' }}>{details.md5}</td></tr>
                    )}
                    {details?.fileName && (
                      <tr><td className="info-label">File</td><td>{details.fileName}</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
              ) : (
              <div className="addon-info-json-panel">
                <div className="catalog-json-header" style={{ borderTop: 'none' }}>
                  <button className="popup-copy-btn" onClick={() => {
                    const sel = window.getSelection()?.toString();
                    const jsonStr = JSON.stringify({ catalog: infoAddon, ...(details ? { details } : {}) }, null, 2);
                    const anchor = window.getSelection()?.anchorNode;
                    const inPopup = anchor && (anchor as Element).closest?.('.addon-info-popup') || anchor?.parentElement?.closest('.addon-info-popup');
                    const text = sel && inPopup ? sel : jsonStr;
                    navigator.clipboard?.writeText(text);
                  }} title="Copy selected or all text">Copy</button>
                </div>
                <pre className="catalog-json-content">{JSON.stringify({ catalog: infoAddon, ...(details ? { details } : {}) }, null, 2)}</pre>
              </div>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
};

export default OnlineBrowser;
