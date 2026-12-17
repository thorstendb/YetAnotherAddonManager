// Copyright (c) 2026 thorstendb
// SPDX-License-Identifier: MIT
import AdmZip from 'adm-zip';

/**
 * Open a ZIP archive with every entry name using "/" as separator.
 *
 * The ZIP format mandates "/", but some Windows packers write "\" (seen in
 * the field: "In Combat Menu Block" 0.3.2 ships "InCombatMenuBlock\Bindings.xml").
 * On Windows Node treats "\" as a separator, so such archives happen to work
 * there; on macOS/Linux "\" is an ordinary file-name character and the
 * install dumps loose files like "InCombatMenuBlock\Bindings.xml" into the
 * AddOns root instead of creating the folder.
 *
 * AdmZip indexes entries by name once, at load time, and every lookup —
 * getEntry, readAsText, extractEntryTo — goes through that index.  Renaming
 * entries in place would leave it stale, so the corrected archive is
 * serialized and loaded again; entry data is carried over as-is, not
 * recompressed.  Names are only re-separated, never resolved: a hostile
 * "Foo\..\..\x" becomes "Foo/../../x" and still meets the callers' zip-slip
 * checks.  Archives without "\" are returned untouched.
 */
export function openZip(source: string | Buffer): AdmZip {
  const zip = new AdmZip(source);
  const misnamed = zip.getEntries().filter((e) => e.entryName.includes('\\'));
  if (misnamed.length === 0) return zip;
  for (const entry of misnamed) entry.entryName = entry.entryName.replace(/\\/g, '/');
  return new AdmZip(zip.toBuffer());
}
