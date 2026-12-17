// Copyright (c) 2026 thorstendb
// SPDX-License-Identifier: MIT
/**
 * How the hygiene dialog explains a library that exists more than once.
 * The cases mirror a real installation: copies with their own manifest
 * (ESO loads one of them) and copies a host loads from its own file list
 * (they always run in addition).
 */
import { describe, it, expect } from 'vitest';
import { adviseBundledLib } from '../../electron/shared/bundledLibAdvice';
import { BundledLibReport, EmbeddedLibLocation } from '../../electron/shared/types';
import { fixOffered } from '../../src/components/HygieneDialog';

function lib(name: string, standalone: [string, number], embedded: Partial<EmbeddedLibLocation>[], flags: Partial<BundledLibReport> = {}): BundledLibReport {
  return {
    name,
    standaloneVersion: standalone[0],
    standaloneAddonVersion: standalone[1],
    isLibrary: true,
    embedded: embedded.map((e) => ({ parent: 'Host', relPath: `Host/libs/${name}`, version: '', addonVersion: 0, ...e })),
    standaloneOutdated: false,
    versionMismatch: false,
    brokenRegistration: false,
    ...flags,
  };
}

describe('adviseBundledLib — copies with their own manifest', () => {
  it('same version: ESO loads one, nothing to do', () => {
    const a = adviseBundledLib(lib('LibItemSets', ['1.0.1', 100010], [{ parent: 'ItemBrowser', version: '1.0.1', addonVersion: 100010 }]), false);
    expect(a.tone).toBe('info');
    expect(a.reason).toMatch(/only one copy/);
  });

  it('older copy inside a host: ESO loads yours, nothing to do', () => {
    const a = adviseBundledLib(lib('LibFoo', ['2.0', 20], [{ version: '1.0', addonVersion: 10 }], { versionMismatch: true }), false);
    expect(a.tone).toBe('info');
    expect(a.reason).toMatch(/highest AddOnVersion — yours/);
  });

  it('your copy is older: ESO loads the host\'s, and an update is mentioned when offered', () => {
    const b = lib('LibFoo', ['1.0', 10], [{ parent: 'Big', version: '2.0', addonVersion: 20 }], { versionMismatch: true, standaloneOutdated: true });
    expect(adviseBundledLib(b, true)).toMatchObject({ tone: 'warn' });
    expect(adviseBundledLib(b, true).reason).toMatch(/inside Big.*offered below/);
    expect(adviseBundledLib(b, false).reason).not.toMatch(/offered/);
  });

  it('without AddOnVersion ESO picks whichever it finds first', () => {
    const a = adviseBundledLib(lib('LibFoo', ['2.0', 0], [{ version: '1.0', addonVersion: 0 }], { versionMismatch: true }), false);
    expect(a.tone).toBe('warn');
    expect(a.reason).toMatch(/first on disk/);
  });
});

describe('adviseBundledLib — copies a host loads from its own file list', () => {
  it('an old LibAddonMenu through LibStub replaces the controls of every settings panel', () => {
    const b = lib('LibAddonMenu-2.0', ['2.0 r43', 43], [
      { parent: 'HideHousePreview', viaFileList: true, usesLibStub: true, addonVersion: 25, versionFromLibStub: true },
    ], { versionMismatch: true });
    const a = adviseBundledLib(b, false);
    expect(a.tone).toBe('attention');
    expect(a.reason).toMatch(/every addon's settings panel/);
    expect(a.reason).toMatch(/update or replace HideHousePreview/);
    expect(adviseBundledLib(b, true).reason).toMatch(/maintained replacement for HideHousePreview is offered below/);
  });

  it('any other differing copy: both run, often harmless', () => {
    const a = adviseBundledLib(lib('LibGPS', ['3.3.3', 73], [
      { parent: 'RaidTools', viaFileList: true, usesLibStub: true, addonVersion: 14, versionFromLibStub: true },
    ], { versionMismatch: true }), false);
    expect(a.tone).toBe('warn');
    expect(a.summary).toMatch(/both run/);
    expect(a.summary).toContain('RaidTools (v14 via LibStub)');
  });

  it('an unreadable version is said so', () => {
    const a = adviseBundledLib(lib('Lib3D', ['3.12', 312], [{ viaFileList: true, versionUnknown: true }], { versionMismatch: true }), false);
    expect(a.summary).toContain('version unreadable');
  });

  it('identical copy: the same code runs twice, nothing to do', () => {
    const a = adviseBundledLib(lib('LibFoo', ['1.0', 10], [{ viaFileList: true, version: '1.0', addonVersion: 10 }]), false);
    expect(a.tone).toBe('info');
    expect(a.reason).toMatch(/runs twice/);
  });

  it('your copy is older than the one a host loads', () => {
    const b = lib('LibFoo', ['1.0', 10], [{ viaFileList: true, version: '2.0', addonVersion: 20 }], { versionMismatch: true, standaloneOutdated: true });
    expect(adviseBundledLib(b, true)).toMatchObject({ tone: 'attention', reason: 'Updating it is offered below.' });
    expect(adviseBundledLib(b, false).reason).toMatch(/update it by hand/);
  });
});

describe('adviseBundledLib — broken registration', () => {
  it('names the host and whether a replacement is offered', () => {
    const b = lib('LibAddonMenu-2.0', ['2.0 r43', 43], [{ parent: 'ExecuteNow', viaFileList: true, placeholderVersion: true }], { brokenRegistration: true, versionMismatch: true });
    expect(adviseBundledLib(b, true)).toMatchObject({ tone: 'attention', reason: 'A maintained replacement for ExecuteNow is offered below.' });
    expect(adviseBundledLib(b, false).reason).toMatch(/only the author of ExecuteNow/);
  });
});

describe('fixOffered', () => {
  const b = lib('LibFoo', ['1.0', 10], [{ parent: 'Host' }]);
  it('matches an update of the library or a replacement of its host', () => {
    expect(fixOffered(b, [{ key: 'update:LibFoo' }])).toBe(true);
    expect(fixOffered(b, [{ key: 'fork:Host' }])).toBe(true);
    expect(fixOffered(b, [{ key: 'update:LibBar' }, { key: 'fork:Other' }])).toBe(false);
  });
});
