// Copyright (c) 2026 thorstendb
// SPDX-License-Identifier: MIT
// Regression tests for the code-scan fixes: version digit equality, zip-slip
// confinement, exact SavedVariables deletion, Removed/ history, complete
// character discovery and overlay markers on untracked folders.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import AdmZip from 'adm-zip';
import { versionsDigitEqual, compareVersionStrings, CatalogAddon } from '../../electron/shared/types';
import { importProfileFromZip, importProfile, deleteSavedVars, parseAddonSettings, ExportData } from '../../electron/settingsManager';
import { deleteAddon, listRemovedEntries, restoreRemovedEntry } from '../../electron/addonScanner';
import { extractAndRegister } from '../../electron/addonFiles';
import { loadDatabase, readMarkerFile } from '../../electron/yaamDatabase';
import { openZip } from '../../electron/shared/zipArchive';

let tmpRoot = '';
let live = '';
let addonsPath = '';
let savedVariablesDir = '';
let settingsFile = '';

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yaam-scanfix-'));
  live = path.join(tmpRoot, 'live');
  addonsPath = path.join(live, 'AddOns');
  savedVariablesDir = path.join(live, 'SavedVariables');
  settingsFile = path.join(live, 'AddOnSettings.txt');
  fs.mkdirSync(addonsPath, { recursive: true });
  fs.mkdirSync(savedVariablesDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeAddon(name: string, version: string): void {
  const dir = path.join(addonsPath, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.txt`), `## Title: ${name}\n## Version: ${version}\n\n${name}.lua\n`);
}

function zipWithRawName(entries: { name: string; data: string }[], rawRenames: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const entry of entries) {
    zip.addFile(entry.name, Buffer.from(entry.data, 'utf8'));
  }
  let buf = zip.toBuffer();
  for (const [placeholder, raw] of Object.entries(rawRenames)) {
    const ph = Buffer.from(placeholder, 'utf8');
    const rw = Buffer.from(raw, 'utf8');
    expect(ph.length).toBe(rw.length);
    let index = buf.indexOf(ph);
    while (index !== -1) {
      rw.copy(buf, index);
      index = buf.indexOf(ph, index + rw.length);
    }
  }
  return buf;
}

describe('versionsDigitEqual – same digits, different releases', () => {
  const notEqual: [string, string][] = [
    ['2.1.10', '2.11.0'],
    ['1.2.11', '1.21.1'],
    ['1.03', '10.3'],
    ['1.1.10', '1.11.0'],
    ['1.10', '11.0'],
    ['11.2', '1.1.2'],
    ['1.10', '1.1.0']
  ];

  it.each(notEqual)('versionsDigitEqual(%s, %s) is false', (a, b) => {
    expect(versionsDigitEqual(a, b)).toBe(false);
  });

  it('compareVersionStrings orders 2.1.10 before 2.11.0', () => {
    expect(compareVersionStrings('2.1.10', '2.11.0')).toBeLessThan(0);
  });

  it('compareVersionStrings orders 1.1.10 before 1.11.0 with a release hint', () => {
    expect(compareVersionStrings('1.1.10', '1.11.0', 1775000000)).toBeLessThan(0);
  });

  const equal: [string, string][] = [
    ['1.03', '1.0.3'],
    ['0.01', '0.0.1'],
    ['3.00', '3.0.0'],
    ['4057', '4.0.5.7'],
    ['1217', '1.2.17'],
    ['403', '4.0.3'],
    ['1.0.47', '1.0 r47'],
    ['U50.0.0', '50.0.0'],
    ['v2.31', '2.31'],
    ['1.047', '1.0.47']
  ];

  it.each(equal)('versionsDigitEqual(%s, %s) stays equal', (a, b) => {
    expect(versionsDigitEqual(a, b)).toBe(true);
  });
});

describe('importProfileFromZip – zip-slip', () => {
  const RAW_EVIL = 'AddOns/Foo/../../evil.lua';
  const RAW_CROSS = 'AddOns/Foo/../Bar/Bar.lua';
  const PH_EVIL = 'AddOns/Foo/xx/xx/evil.lua';
  const PH_CROSS = 'AddOns/Foo/xxx/xx/Bar.lua';

  function maliciousZip(): Buffer {
    return zipWithRawName(
      [
        { name: 'profile.json', data: '{"addons":[]}' },
        { name: 'AddOns/Foo/Foo.txt', data: 'ok' },
        { name: PH_EVIL, data: 'pwned' },
        { name: PH_CROSS, data: 'cross' }
      ],
      { [PH_EVIL]: RAW_EVIL, [PH_CROSS]: RAW_CROSS }
    );
  }

  it('sanity check: both raw ../ entry names survive byte patching', () => {
    const buf = maliciousZip();
    const names = new AdmZip(buf).getEntries().map((e) => e.entryName);
    expect(names).toContain(RAW_EVIL);
    expect(names).toContain(RAW_CROSS);
    expect(names).not.toContain(PH_EVIL);
    expect(names).not.toContain(PH_CROSS);
  });

  it('confines traversal entries to their addon folder', () => {
    const buf = maliciousZip();
    const zipPath = path.join(tmpRoot, 'profile.zip');
    fs.writeFileSync(zipPath, buf);

    const result = importProfileFromZip(addonsPath, zipPath);

    const fooFile = path.join(addonsPath, 'Foo', 'Foo.txt');
    expect(fs.existsSync(fooFile)).toBe(true);
    expect(fs.readFileSync(fooFile, 'utf8')).toBe('ok');
    expect(fs.existsSync(path.join(live, 'evil.lua'))).toBe(false);
    expect(fs.existsSync(path.join(addonsPath, 'evil.lua'))).toBe(false);
    expect(fs.existsSync(path.join(addonsPath, 'Bar'))).toBe(false);
    expect(result.errors.some((e) => e.includes('../../evil.lua'))).toBe(true);
    expect(result.restoredBundles).toContain('Foo');
  });

  it('does not report or create a folder whose entries were all rejected', () => {
    const buf = zipWithRawName(
      [
        { name: 'profile.json', data: '{"addons":[]}' },
        { name: 'AddOns/Evil/xx/x.lua', data: 'pwned' },
      ],
      { 'AddOns/Evil/xx/x.lua': 'AddOns/Evil/../x.lua' },
    );
    const zipPath = path.join(tmpRoot, 'evil-only.zip');
    fs.writeFileSync(zipPath, buf);

    const result = importProfileFromZip(addonsPath, zipPath);

    expect(result.restoredBundles).not.toContain('Evil');
    expect(fs.existsSync(path.join(addonsPath, 'Evil'))).toBe(false);
    expect(fs.existsSync(path.join(addonsPath, 'x.lua'))).toBe(false);
    expect(result.errors.some((e) => e.includes('AddOns/Evil/../x.lua'))).toBe(true);
  });
});

describe('importProfile (JSON) – bundled zip confined to its folder', () => {
  function bundle(): Buffer {
    const zip = new AdmZip();
    zip.addFile('Foo/Foo.txt', Buffer.from('ok'));
    zip.addFile('Other/Other.txt', Buffer.from('cross'));
    zip.addFile('root.txt', Buffer.from('root'));
    return zip.toBuffer();
  }

  function exportData(bundledAddons: Record<string, string>): ExportData {
    return {
      formatVersion: 1,
      exportedAt: new Date().toISOString(),
      addons: [],
      addonSettings: null,
      userSettings: null,
      savedVariables: {},
      bundledAddons
    };
  }

  it('only extracts entries under the bundle folder', () => {
    const result = importProfile(addonsPath, exportData({ Foo: bundle().toString('base64') }));

    expect(fs.existsSync(path.join(addonsPath, 'Foo', 'Foo.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(addonsPath, 'Foo', 'Foo.txt'), 'utf8')).toBe('ok');
    expect(fs.existsSync(path.join(addonsPath, 'Other'))).toBe(false);
    expect(fs.existsSync(path.join(addonsPath, 'root.txt'))).toBe(false);
    expect(result.restoredBundles).toContain('Foo');
  });

  it('skips unsafe bundled addon folder names', () => {
    const result = importProfile(addonsPath, exportData({ 'Foo/../Bar': bundle().toString('base64') }));

    expect(result.errors.some((e) => e.includes('Skipped unsafe bundled addon folder'))).toBe(true);
    expect(result.restoredBundles).toHaveLength(0);
  });
});

describe('deleteSavedVars – exact name only', () => {
  it('deletes only the exact addon file', () => {
    fs.writeFileSync(path.join(savedVariablesDir, 'Foo.lua'), 'X = {}');
    fs.writeFileSync(path.join(savedVariablesDir, 'Foo_Extra.lua'), 'X = {}');
    fs.writeFileSync(path.join(savedVariablesDir, 'FooBar.lua'), 'X = {}');

    const result = deleteSavedVars(addonsPath, 'Foo');

    expect(result.deleted).toEqual(['Foo.lua']);
    expect(fs.existsSync(path.join(savedVariablesDir, 'Foo.lua'))).toBe(false);
    expect(fs.existsSync(path.join(savedVariablesDir, 'Foo_Extra.lua'))).toBe(true);
    expect(fs.existsSync(path.join(savedVariablesDir, 'FooBar.lua'))).toBe(true);
    expect(fs.existsSync(path.join(result.backupDir, 'Foo.lua'))).toBe(true);
  });

  it('matches the file name case-insensitively', () => {
    fs.writeFileSync(path.join(savedVariablesDir, 'foo.lua'), 'X = {}');

    const result = deleteSavedVars(addonsPath, 'Foo');

    expect(result.deleted).toEqual(['foo.lua']);
    expect(fs.existsSync(path.join(savedVariablesDir, 'foo.lua'))).toBe(false);
  });
});

describe('Removed/ keeps earlier removals', () => {
  it('stores both removals and restores the archived one', () => {
    writeAddon('Twice', '1.0');
    deleteAddon(addonsPath, 'Twice');
    writeAddon('Twice', '2.0');
    deleteAddon(addonsPath, 'Twice');

    const entries = listRemovedEntries(addonsPath).filter((e) => e.name === 'Twice');
    expect(entries).toHaveLength(2);

    const direct = entries.find((e) => e.relPath === 'Twice');
    const archived = entries.find((e) => e.relPath.startsWith('_previous/'));
    expect(direct).toBeDefined();
    expect(archived).toBeDefined();

    const restored = restoreRemovedEntry(addonsPath, archived!.relPath);
    expect(restored.restored).toBe(true);
    expect(restored.target).toBe('Twice');
    expect(fs.readFileSync(path.join(addonsPath, 'Twice', 'Twice.txt'), 'utf8')).toContain('Version: 1.0');

    const second = restoreRemovedEntry(addonsPath, 'Twice');
    expect(second.restored).toBe(false);
    expect(second.error).toContain('already exists');
  });
});

describe('parseAddonSettings – finds characters in late SavedVariables files', () => {
  function writeSettings(): void {
    fs.writeFileSync(settingsFile, '#Version 1\n#AcknowledgedOutOfDateAddonsVersion 1\n#AddOnsEnabled 1\n\n#EU Megaserver-Alpha\nFoo 1\n');
  }

  function writeSavedVariables(lastCharacter: string): void {
    for (let i = 1; i <= 12; i++) {
      const name = `A${String(i).padStart(2, '0')}.lua`;
      let content = 'X = {}\n';
      if (i === 1) {
        content = '["$LastCharacterName"] = "Alpha",\n';
      }
      if (i === 12) {
        content = `["$LastCharacterName"] = "${lastCharacter}",\n`;
      }
      fs.writeFileSync(path.join(savedVariablesDir, name), content);
    }
  }

  it('reads characters from the first and last SavedVariables files', () => {
    writeSettings();
    writeSavedVariables('Zeta');

    const characters = Object.keys(parseAddonSettings(addonsPath).characters);
    expect(characters).toContain('EU Megaserver-Zeta');
    expect(characters).toContain('EU Megaserver-Alpha');
  });

  it('invalidates its cache when a SavedVariables file changes (same size, new mtime)', () => {
    writeSettings();
    writeSavedVariables('Zeta');
    expect(Object.keys(parseAddonSettings(addonsPath).characters)).toContain('EU Megaserver-Zeta');

    // Same length as "Zeta": only the mtime tells the cache the file changed
    const late = path.join(savedVariablesDir, 'A12.lua');
    const before = fs.statSync(late).size;
    fs.writeFileSync(late, '["$LastCharacterName"] = "Zora",\n');
    expect(fs.statSync(late).size).toBe(before);
    fs.utimesSync(late, new Date(), new Date(Date.now() + 5000));

    expect(Object.keys(parseAddonSettings(addonsPath).characters)).toContain('EU Megaserver-Zora');
  });
});

const cat = (over: Partial<CatalogAddon> & { id: string; name: string }): CatalogAddon => ({
  categoryId: '1', author: 'x', version: '1.0', date: 1000,
  infoUrl: '', totalDownloads: 0, monthlyDownloads: 0, favorites: 0,
  compatibility: [], directories: [over.name], thumbnails: [], images: [],
  donationLink: '', ...over,
});

describe('overlay install on an untracked folder', () => {
  const patchZip = (folder: string): string => {
    const zip = new AdmZip();
    zip.addFile(`${folder}/lang/de.lua`, Buffer.from('-- patch\n'));
    const p = path.join(tmpRoot, `patch-${folder}.zip`);
    zip.writeZip(p);
    return p;
  };

  it('tracks the overlay in the DB but writes no dead esouid-less marker', () => {
    writeAddon('Plain', '1.0'); // installed by hand, never by YAAM
    extractAndRegister(patchZip('Plain'), addonsPath, cat({ id: '99', name: 'Plain LangPatch', version: '2.0' }), { overlayFor: 'Plain' });

    const entry = loadDatabase(addonsPath).addons['Plain'];
    expect(entry.esouid).toBe('');
    expect(entry.overlays?.map((o) => o.esouid)).toEqual(['99']);
    expect(fs.existsSync(path.join(addonsPath, 'Plain', '.yaam.json'))).toBe(false);
  });

  it('still writes the marker when the folder is tracked', () => {
    const main = new AdmZip();
    main.addFile('Tracked/Tracked.txt', Buffer.from('## Title: Tracked\n## Version: 1.0\n'));
    const mainPath = path.join(tmpRoot, 'main.zip');
    main.writeZip(mainPath);
    extractAndRegister(mainPath, addonsPath, cat({ id: '7', name: 'Tracked', version: '1.0' }));
    extractAndRegister(patchZip('Tracked'), addonsPath, cat({ id: '99', name: 'Tracked LangPatch', version: '2.0' }), { overlayFor: 'Tracked' });

    const marker = readMarkerFile(addonsPath, 'Tracked');
    expect(marker?.esouid).toBe('7');
    expect(marker?.overlays?.map((o) => o.esouid)).toEqual(['99']);
  });
});

/**
 * Found in the field: "In Combat Menu Block" 0.3.2 was packed with "\" as
 * separator.  On macOS the install dumped three loose files such as
 * "InCombatMenuBlock\Bindings.xml" into the AddOns root, the real folder kept
 * the old release, and the addon showed up twice with the update still pending.
 */
describe('ZIPs packed with backslash separators', () => {
  /**
   * Same-length byte patch: every "/" of the listed names becomes "\".  The
   * entries are added under a placeholder without ".." — addFile would
   * otherwise resolve "A/../../x" to "x" before the patch could see it.
   */
  const backslashZip = (files: Record<string, string>): Buffer => {
    const entries: { name: string; data: string }[] = [];
    const renames: Record<string, string> = {};
    for (const [name, data] of Object.entries(files)) {
      const placeholder = name.replace(/\.\./g, 'xx');
      entries.push({ name: placeholder, data });
      renames[placeholder] = name.replace(/\//g, '\\');
    }
    return zipWithRawName(entries, renames);
  };
  const looseRootFiles = (): string[] => fs.readdirSync(addonsPath).filter((n) => n.includes('\\'));

  it('sanity check: the patched archive really has backslash names', () => {
    const names = new AdmZip(backslashZip({ 'Bs/Bs.txt': 'x' })).getEntries().map((e) => e.entryName);
    expect(names).toEqual(['Bs\\Bs.txt']);
  });

  it('openZip exposes "/" names to every lookup, with the original data', () => {
    const zip = openZip(backslashZip({ 'Bs/sub/a.lua': 'alpha', 'Bs/Bs.txt': 'manifest' }));
    expect(zip.getEntries().map((e) => e.entryName).sort()).toEqual(['Bs/Bs.txt', 'Bs/sub/a.lua']);
    expect(zip.readAsText('Bs/sub/a.lua')).toBe('alpha');
    expect(zip.getEntry('Bs/Bs.txt')?.getData().toString()).toBe('manifest');
  });

  it('installs into the addon folder, not as loose files in the AddOns root', () => {
    const zipPath = path.join(tmpRoot, 'bs.zip');
    fs.writeFileSync(zipPath, backslashZip({
      'BsAddon/BsAddon.txt': '## Title: BsAddon\n## Version: 0.3.2\n\nmain.lua\n',
      'BsAddon/main.lua': '-- main\n',
      'BsAddon/sub/x.lua': '-- sub\n',
    }));

    const r = extractAndRegister(zipPath, addonsPath, cat({ id: '2935', name: 'BsAddon', version: '0.3.2' }));

    expect(r.installed).toContain('BsAddon');
    expect(fs.readFileSync(path.join(addonsPath, 'BsAddon', 'sub', 'x.lua'), 'utf8')).toBe('-- sub\n');
    expect(looseRootFiles()).toEqual([]);
    expect(loadDatabase(addonsPath).addons['BsAddon']?.catalogVersion).toBe('0.3.2');
    expect(readMarkerFile(addonsPath, 'BsAddon')?.esouid).toBe('2935');
  });

  it('still refuses a traversal entry written with backslashes', () => {
    const zipPath = path.join(tmpRoot, 'bs-evil.zip');
    const buf = backslashZip({
      'BsAddon/BsAddon.txt': '## Title: BsAddon\n## Version: 1.0\n',
      'BsAddon/../../evil.lua': 'pwned',
    });
    expect(new AdmZip(buf).getEntries().map((e) => e.entryName)).toContain('BsAddon\\..\\..\\evil.lua');
    fs.writeFileSync(zipPath, buf);

    expect(() => extractAndRegister(zipPath, addonsPath, cat({ id: '1', name: 'BsAddon' }))).toThrow(/escapes/);
    expect(fs.existsSync(path.join(live, 'evil.lua'))).toBe(false);
    expect(fs.existsSync(path.join(addonsPath, 'BsAddon'))).toBe(false);
    expect(looseRootFiles()).toEqual([]);
  });

  it('restores addon folders from a backslash profile ZIP', () => {
    const zipPath = path.join(tmpRoot, 'bs-profile.zip');
    const buf = backslashZip({ 'AddOns/Foo/Foo.txt': 'ok', 'AddOns/Foo/lib/l.lua': 'lib' });
    const withProfile = new AdmZip(buf);
    withProfile.addFile('profile.json', Buffer.from('{"addons":[]}'));
    fs.writeFileSync(zipPath, withProfile.toBuffer());

    const result = importProfileFromZip(addonsPath, zipPath);

    expect(result.restoredBundles).toContain('Foo');
    expect(fs.readFileSync(path.join(addonsPath, 'Foo', 'lib', 'l.lua'), 'utf8')).toBe('lib');
    expect(looseRootFiles()).toEqual([]);
  });
});
