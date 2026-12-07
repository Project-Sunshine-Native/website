// ut3ds CIA workflow: verify the uploaded install against known
// checksums, xdelta-patch its data file, and supply the base CIA whose RomFS
// receives the preprocessed game
import { applyVcdiff } from './vcdiff.js?v=20261206-texture-formats';
import { parseCia, readRomfsFiles } from './cia.js?v=20261206-texture-formats';

const assetVersion = new URL(import.meta.url).searchParams.get('v') || '';
const patchBaseUrl = new URL('./dataWinPatch/', import.meta.url);

export const UNDERTALE_3DS_VERSIONS = {
  windows: { label: 'Windows', dataFile: 'data.win', checksums: 'checksumsWindows.json', patch: 'ut3ds.xdelta' },
  linux: {
    label: 'Linux', dataFile: 'game.unx', checksums: 'checksumsLinux.json', patch: 'ut3ds-linux.xdelta',
    unusedFiles: ['icon.png', 'snd_bombfall.ogg', 'snd_bombsplosion.ogg', 'snd_buzzing.ogg', 'snd_fall2.ogg', 'snd_flameloop.ogg', 'snd_heavydamage.ogg']
  },
};

const PATCHED_DATA_FILE = 'data.win';
export const UNDERTALE_BASE_CIA = 'UNDERTALE.cia';
export const UNDERTALE_CIA_FILE_NAME = 'UNDERTALE.cia';
const IGNORED_CHECKSUM_ENTRIES = new Set(['checksum.sh', 'checksums.json']);

function patchAssetUrl(name) {
  const url = new URL(name, patchBaseUrl);
  if (assetVersion) url.searchParams.set('v', assetVersion);
  return url;
}

async function fetchPatchAsset(name, label) {
  let response;
  try {
    response = await fetch(patchAssetUrl(name));
  } catch (error) {
    throw new Error('Could not download the ' + label + ' (' + name + '). Check your connection and try again.');
  }
  if (!response.ok) throw new Error('Could not download the ' + label + ' (' + name + ', HTTP ' + response.status + ').');
  return response;
}

export function getUndertaleVersion(os) {
  const version = UNDERTALE_3DS_VERSIONS[os];
  if (!version) throw new Error('Unknown UNDERTALE version: ' + os);
  return version;
}

function normalizePath(path) {
  return String(path || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, '0')).join('');
}

function summarize(names) {
  const shown = names.slice(0, 8).join('\n  ');
  return '  ' + shown + (names.length > 8 ? '\n  ...and ' + (names.length - 8) + ' more' : '');
}


export async function verifyUndertaleFiles(entries, os, onProgress = () => {}, log = () => {}) {
  const version = getUndertaleVersion(os);
  let expected;
  try {
    expected = await (await fetchPatchAsset(version.checksums, 'UNDERTALE ' + version.label + ' checksum list')).json();
  } catch (error) {
    if (/HTTP 404/.test(error.message)) {
      throw new Error('The ' + version.label + ' version of UNDERTALE is not supported yet. Please use the Windows (Steam) version.');
    }
    throw error;
  }

  const byPath = new Map();
  for (const entry of entries) byPath.set(normalizePath(entry.path).toLowerCase(), entry);

  const checks = [];
  const missing = [];
  for (const [path, hash] of Object.entries(expected)) {
    const key = normalizePath(path).toLowerCase();
    if (IGNORED_CHECKSUM_ENTRIES.has(key)) continue;
    const entry = byPath.get(key);
    if (entry) checks.push({ path, hash: String(hash).toLowerCase(), entry });
    else missing.push(path);
  }

  const totalBytes = checks.reduce((sum, check) => sum + check.entry.file.size, 0);
  let doneBytes = 0;
  const mismatched = [];
  for (const check of checks) {
    const digest = toHex(await crypto.subtle.digest('SHA-256', await check.entry.file.arrayBuffer()));
    if (digest !== check.hash) {
      mismatched.push(check.path);
      log('Checksum mismatch: ' + check.path + ' (expected ' + check.hash + ', got ' + digest + ')');
    }
    doneBytes += check.entry.file.size;
    onProgress(doneBytes, totalBytes);
  }

  if (missing.length || mismatched.length) {
    let message = 'Your UNDERTALE files do not match the supported ' + version.label + ' release, so the patch cannot be applied.';
    if (missing.length) message += '\n\nMissing files:\n' + summarize(missing);
    if (mismatched.length) message += '\n\nModified or different-version files:\n' + summarize(mismatched);
    message += '\n\nMake sure you selected an unmodified copy of the game (verify the files in Steam if needed).';
    throw new Error(message);
  }
  log('Verified ' + checks.length + ' UNDERTALE ' + version.label + ' files against known checksums.');
  return checks.length;
}

export async function patchUndertaleData(entries, os, onProgress = () => {}) {
  const version = getUndertaleVersion(os);
  const source = entries.find(entry => normalizePath(entry.path).toLowerCase() === version.dataFile);
  if (!source) throw new Error('Could not find ' + version.dataFile + ' in the selected folder.');
  const patch = new Uint8Array(await (await fetchPatchAsset(version.patch, 'UNDERTALE 3DS patch')).arrayBuffer());
  const sourceBytes = new Uint8Array(await source.file.arrayBuffer());
  return applyVcdiff(sourceBytes, patch, onProgress);
}

export async function loadUndertaleBaseCia() {
  const bytes = new Uint8Array(await (await fetchPatchAsset(UNDERTALE_BASE_CIA, 'UNDERTALE base CIA')).arrayBuffer());
  const base = parseCia(bytes);
  return { base, romfsFiles: readRomfsFiles(base.romfs) };
}

export function rootUndertaleEntries(entries, gameRoot) {
  const root = normalizePath(gameRoot).toLowerCase();
  const out = [];
  for (const entry of entries) {
    const path = normalizePath(entry.path);
    if (root && !path.toLowerCase().startsWith(root)) continue;
    const relative = path.substring(root.length);
    if (relative) out.push({ ...entry, path: relative });
  }
  return out;
}

export function prepareUndertaleEntries(entries, os, patchedData) {
  const version = getUndertaleVersion(os);
  const unused = new Set(version.unusedFiles || []);
  const out = [];
  for (const entry of entries) {
    const lower = normalizePath(entry.path).toLowerCase();
    if (/\.(dll|exe)$/.test(lower) || IGNORED_CHECKSUM_ENTRIES.has(lower) || unused.has(lower) ||
      lower === version.dataFile || lower === PATCHED_DATA_FILE) continue;
    out.push({ path: entry.path, file: entry.file });
  }
  out.push({ path: PATCHED_DATA_FILE, file: new Blob([patchedData]) });
  return { entries: out, dataFile: PATCHED_DATA_FILE };
}
