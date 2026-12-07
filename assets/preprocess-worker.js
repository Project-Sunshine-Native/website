import { FileCache, mountFileSystem, openTemporaryFile, discardTemporaryFile, cleanOldTemporaryFiles } from './preprocess-storage.js?v=20261206-texture-formats';
import { writeZip } from './preprocess-zip.js?v=20261206-texture-formats';
import { planCia, buildCia } from './cia.js?v=20261206-texture-formats';
import {
  getUndertaleVersion, verifyUndertaleFiles, patchUndertaleData, loadUndertaleBaseCia,
  rootUndertaleEntries, prepareUndertaleEntries, UNDERTALE_CIA_FILE_NAME
} from './undertale-3ds.js?v=20261206-texture-formats';

const wasmBaseUrl = new URL('./wasm/', import.meta.url);
const assetVersion = new URL(import.meta.url).searchParams.get('v') || '20261206-texture-formats';
const wasmLoadToken = Date.now().toString(36) + '-' + crypto.randomUUID().slice(0, 8);
const MEMORY_OUTPUT_LIMIT = 128 * 1024 * 1024;
const MUSIC_WORKER_LIMIT = 8;
const DSP_CACHE_DIR = '/dspcache';
const UNDERTALE_TEXTURE_FORMATS = 'texture_formats.txt';

function wasmAssetUrl(path) {
  const url = new URL(path, wasmBaseUrl);
  url.searchParams.set('v', assetVersion);
  url.searchParams.set('load', wasmLoadToken);
  return url;
}

async function createPreprocessor(options) {
  const factory = await import(wasmAssetUrl('cinnamon-preprocessor.mjs').href);
  return factory.default(options);
}

async function loadPreprocessorResources(FS, extraResources = []) {
  const resources = ['game_profiles.cfg', 'resources/wii/icon.png', 'resources/wii/meta.xml', ...extraResources];
  await Promise.all(resources.map(async function(path) {
    const response = await fetch(wasmAssetUrl(path), { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not load preprocessor resource: ' + path);
    const destination = '/' + path;
    ensureDir(FS, parentDir(destination));
    FS.writeFile(destination, new Uint8Array(await response.arrayBuffer()));
  }));
}

var lastLogLine = '';
var pendingLogs = [];
var context = null;

function flushLogs() {
  if (!pendingLogs.length) return;
  self.postMessage({ type: 'logs', lines: pendingLogs });
  pendingLogs = [];
}

function postProgress(pct, status) {
  flushLogs();
  self.postMessage({ type: 'progress', pct: pct, status: status });
}

function postLog(line) {
  lastLogLine = String(line);
  pendingLogs.push(lastLogLine);
  if (pendingLogs.length >= 64) flushLogs();
}

function ensureDir(FS, path) {
  var parts = path.split('/').filter(Boolean);
  var current = '';
  for (var i = 0; i < parts.length; i++) {
    current += '/' + parts[i];
    try {
      FS.mkdir(current);
    } catch (err) {
      if (!FS.analyzePath(current).exists) throw err;
    }
  }
}

function parentDir(path) {
  var slash = path.lastIndexOf('/');
  return slash >= 0 ? path.substring(0, slash) : '';
}

function safeOutputFolderName(name) {
  var clean = (name || 'game').replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '');
  return clean && !/^\.+$/.test(clean) ? clean : 'game';
}

function getPreprocessorInputPath(path) {
  var normalized = (path || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return '/work/game';
  var lowerPath = normalized.toLowerCase();
  if (lowerPath !== 'data.win' && lowerPath !== 'game.unx') {
    throw new Error('General game preprocessing requires data.win or game.unx at the selected folder root.');
  }
  return '/work/game/' + normalized;
}

// encodes the streamed music on a pool of workers
async function preEncodeStreamedMusic(FS, inputFiles) {
  const jobs = inputFiles.filter(entry => entry.file && /\.ogg$/i.test(entry.path))
    .sort((a, b) => b.file.size - a.file.size);
  if (!jobs.length || typeof Worker === 'undefined') return false;

  try {
    context.dspTemporary = await openTemporaryFile('scratch');
    mountFileSystem(FS, DSP_CACHE_DIR, { cache: context.cache, temporary: context.dspTemporary });
  } catch (error) {
    await discardTemporaryFile(context.dspTemporary);
    context.dspTemporary = null;
    ensureDir(FS, DSP_CACHE_DIR);
  }

  const workerCount = Math.max(1, Math.min(navigator.hardwareConcurrency || 4, MUSIC_WORKER_LIMIT, jobs.length));
  const workerUrl = new URL('./dsp-encode-worker.js', import.meta.url);
  workerUrl.searchParams.set('v', assetVersion);
  workerUrl.searchParams.set('load', wasmLoadToken);
  const workers = [];
  context.musicWorkers = workers;
  const started = performance.now();
  let next = 0;
  let done = 0;
  let encoded = 0;
  let stopped = false;
  postLog('Encoding music on ' + workerCount + ' worker' + (workerCount === 1 ? '' : 's') + '...');
  postProgress(31, 'Encoding music for 3DS... 0 / ' + jobs.length);

  function encodeOn(worker, job, id) {
    return new Promise((resolve, reject) => {
      worker.onmessage = event => event.data.error ? reject(new Error(event.data.error)) : resolve(event.data.bytes);
      worker.onerror = event => { event.preventDefault(); reject(new Error(event.message || 'Music worker failed to start.')); };
      worker.postMessage({ id, name: job.path, file: job.file });
    });
  }

  async function drain(worker) {
    while (next < jobs.length) {
      const id = next++;
      const job = jobs[id];
      const bytes = await encodeOn(worker, job, id);
      if (stopped) return;
      if (bytes) {
        const path = DSP_CACHE_DIR + '/' + job.path + '.wdsp';
        ensureDir(FS, parentDir(path));
        FS.writeFile(path, bytes);
        encoded++;
      }
      done++;
      postProgress(31 + Math.floor(done / jobs.length * 13), 'Encoding music for 3DS... ' + done + ' / ' + jobs.length);
    }
  }

  try {
    for (let i = 0; i < workerCount; i++) workers.push(new Worker(workerUrl, { type: 'module' }));
    await Promise.all(workers.map(drain));
    postLog('Encoded ' + encoded + ' music tracks in ' + ((performance.now() - started) / 1000).toFixed(1) + ' seconds.');
  } catch (error) {
    stopped = true;
    postLog('Music worker pool stopped (' + (error && error.message ? error.message : error) +
      '); the preprocessor will encode the remaining tracks itself.');
  } finally {
    workers.forEach(worker => worker.terminate());
    context.musicWorkers = null;
  }
  return true;
}

function collectFiles(FS, root, relativeRoot, out) {
  FS.readdir(root).forEach(function(name) {
    if (name === '.' || name === '..') return;
    var path = root + '/' + name;
    var relativePath = relativeRoot ? relativeRoot + '/' + name : name;
    var stat = FS.stat(path);
    if (FS.isDir(stat.mode)) {
      collectFiles(FS, path, relativePath, out);
    } else {
      out.push({ name: relativePath, generatedPath: path, size: stat.size });
    }
  });
}

async function prepareUndertaleCia(data) {
  const version = getUndertaleVersion(data.undertaleOs);
  postLog('Detected the ' + version.label + ' version of UNDERTALE.');
  const files = rootUndertaleEntries(data.files || [], data.undertaleRoot);
  postProgress(3, 'Verifying UNDERTALE ' + version.label + ' files...');
  await verifyUndertaleFiles(files, data.undertaleOs, (done, total) => {
    postProgress(3 + Math.floor(done / Math.max(total, 1) * 12), 'Verifying game files... ' +
      (done / 1048576).toFixed(0) + ' / ' + (total / 1048576).toFixed(0) + ' MiB');
  }, postLog);

  postProgress(15, 'Applying UNDERTALE 3DS patch to ' + version.dataFile + '...');
  const started = performance.now();
  const patched = await patchUndertaleData(files, data.undertaleOs, (done, total) => {
    postProgress(15 + Math.floor(done / Math.max(total, 1) * 10), 'Applying UNDERTALE 3DS patch... ' +
      (done / 1048576).toFixed(0) + ' / ' + (total / 1048576).toFixed(0) + ' MiB');
  });
  postLog('Patched ' + version.dataFile + ' in ' + ((performance.now() - started) / 1000).toFixed(1) + ' seconds (' +
    (patched.length / 1048576).toFixed(1) + ' MiB).');

  postProgress(26, 'Loading UNDERTALE base CIA...');
  const baseCia = await loadUndertaleBaseCia();
  const prepared = prepareUndertaleEntries(files, data.undertaleOs, patched);
  return { ...prepared, baseCia };
}

async function runConversion(data) {
  if (context) throw new Error('A conversion is already running.');
  const started = performance.now();
  const ciaMode = data.mode === 'undertale-cia';
  const undertale = ciaMode ? await prepareUndertaleCia(data) : null;
  const inputFiles = undertale ? undertale.entries : data.files || [];
  const inputDataPath = undertale ? undertale.dataFile : data.inputDataPath;

  postProgress(ciaMode ? 28 : 3, 'Loading WASM preprocessor...');
  const module = await createPreprocessor({
    thisProgram: 'cinnamon-preprocessor',
    locateFile: path => wasmAssetUrl(path).href,
    preprocessProgress: ciaMode ? (pct, status) => postProgress(Math.min(84, pct), status) : postProgress,
    print: postLog,
    printErr: postLog
  });
  const FS = module.FS;
  const cache = new FileCache();
  context = { module, FS, cache, temporary: null, zipTemporary: null, dspTemporary: null, musicWorkers: null };
  await loadPreprocessorResources(FS, ciaMode ? [UNDERTALE_TEXTURE_FORMATS] : []);
  ensureDir(FS, '/work');
  ensureDir(FS, '/out');
  postProgress(ciaMode ? 30 : 8, 'Opening selected game files...');
  mountFileSystem(FS, '/work/game', { entries: inputFiles, cache });

  try {
    context.temporary = await openTemporaryFile('scratch');
  } catch (error) {
    const inputBytes = inputFiles.reduce((sum, entry) => sum + (entry.file ? entry.file.size : entry.bytes.byteLength), 0);
    if (inputBytes > MEMORY_OUTPUT_LIMIT) {
      throw new Error('Temporary browser storage is unavailable for this game. Enable site storage or try a regular browser window.');
    }
    postLog('Temporary browser storage is unavailable; using memory for generated files.');
  }
  if (context.temporary) {
    const output = mountFileSystem(FS, '/out', { cache, temporary: context.temporary });
    context.output = output;
    module.preprocessCopyFile = (source, destination) => output.cloneFile(source, destination);
    module.preprocessFilesEqual = (a, b) => output.sameFile(a, b);
    postLog('Using disk-backed temporary output; original game files are referenced without copying.');
  }

  const target = data.target === 'wii' ? 'wii' : '3ds';
  // rhe UNDERTALE CIA runner loads its game from the RomFS root.
  const zipRoot = target === '3ds' && !ciaMode ? '3ds/cinnamon/' + safeOutputFolderName(data.gameFolderName) : '';
  const outputDir = target === 'wii'
    ? '/out/' + (data.wiiGameInstallPath || 'apps/cinnamon').replace(/^[/]+/, '') : '/out';
  const args = [getPreprocessorInputPath(inputDataPath), '--output', outputDir, '--target', target];
  // the CIA carries its music as DSP-ADPCM in audio/streamed.bin so the arm11 doesn't have to decode vorbis
  if (ciaMode) {
    args.push('--texture-format-list', '/' + UNDERTALE_TEXTURE_FORMATS);
    args.push('--music-adpcm');
    if (await preEncodeStreamedMusic(FS, inputFiles)) args.push('--dsp-cache', DSP_CACHE_DIR);
  }
  postProgress(45, 'Running ' + target.toUpperCase() + ' asset preprocessor...');
  const rc = module.callMain(args);
  if (FS.analyzePath(DSP_CACHE_DIR).exists) {
    try { FS.unmount(DSP_CACHE_DIR); } catch (_) {}
  }
  await discardTemporaryFile(context.dspTemporary);
  context.dspTemporary = null;
  if (rc !== 0) throw new Error('cinnamon-preprocessor exited with code ' + rc);
  const files = [];
  collectFiles(FS, '/out', zipRoot, files);
  if (!files.length) throw new Error('No output files were generated.');
  postLog('Conversion completed in ' + ((performance.now() - started) / 1000).toFixed(1) + ' seconds.');
  postLog('WASM heap: ' + (module.HEAPU8.length / 1048576).toFixed(1) + ' MiB; input cache: ' + (cache.peakBytes / 1048576).toFixed(1) + ' MiB.');
  if (context.output) postLog('Temporary output: ' + (context.output.allocatedBytes / 1048576).toFixed(1) + ' MiB on disk.');

  if (ciaMode) {
    await packageUndertaleCia(files, undertale);
    return;
  }
  postProgress(88, 'Preparing download...');
  self.postMessage({ type: 'processed', files });
}

function openPackagedEntry(file, generated) {
  const { FS, cache } = context;
  if (file.generatedPath) {
    if (!generated.has(file.generatedPath)) throw new Error('Unknown generated file: ' + file.name);
    const stream = FS.open(file.generatedPath, 'r');
    return { read: (target, position) => FS.read(stream, target, 0, target.length, position), close() {
      FS.close(stream);
      FS.unlink(file.generatedPath);
    } };
  }
  if (file.file) return { read: (target, position) => cache.read(file.file, target, position) };
  const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
  return { read(target, position) { target.set(bytes.subarray(position, position + target.length)); return target.length; } };
}

function entrySize(file) {
  return file.generatedPath ? file.size : file.file ? file.file.size : file.bytes.byteLength;
}

function generatedFileSet() {
  const generatedFiles = [];
  collectFiles(context.FS, '/out', '', generatedFiles);
  return new Set(generatedFiles.map(file => file.generatedPath));
}

function finishOutput(output, fileName) {
  flushLogs();
  self.postMessage({ type: 'done', output, fileName });
  context = null;
}

async function packageUndertaleCia(generatedFiles, undertale) {
  const { base, romfsFiles } = undertale.baseCia;
  const generated = generatedFileSet();
  const started = performance.now();
  postProgress(85, 'Building UNDERTALE CIA...');

  // RomFS contents: the runner's own files from the base CIA, then the
  // preprocessor output, then any original game files it did not replace.
  const entries = [];
  const used = new Set();
  function add(entry) {
    const key = entry.name.replace(/\\/g, '/').toLowerCase();
    if (used.has(key)) return false;
    used.add(key);
    entries.push({ ...entry, size: entrySize(entry) });
    return true;
  }
  romfsFiles.forEach(add);
  for (const file of generatedFiles) {
    if (!add(file)) postLog('Keeping base CIA RomFS file instead of generated ' + file.name);
  }
  for (const entry of undertale.entries) {
    const lower = entry.path.toLowerCase();
    if (lower === undertale.dataFile || lower.endsWith('.ogg')) continue;
    add({ name: entry.path, file: entry.file });
  }

  const plan = planCia(base, entries);
  postLog('RomFS: ' + entries.length + ' files, ' + (plan.romfsSize / 1048576).toFixed(1) + ' MiB.');

  let output;
  try {
    context.zipTemporary = await openTemporaryFile('cia');
    const handle = context.zipTemporary.handle;
    handle.truncate(plan.totalSize);
    output = {
      writeAt(position, bytes) {
        for (let done = 0; done < bytes.length;) {
          const count = handle.write(bytes.subarray(done), { at: position + done });
          if (!count) throw new Error('Temporary browser storage could not accept the CIA. Check available disk space and site storage permissions.');
          done += count;
        }
      },
      readAt(position, target) {
        for (let done = 0; done < target.length;) {
          const count = handle.read(target.subarray(done), { at: position + done });
          if (!count) throw new Error('Could not read back the CIA from temporary browser storage.');
          done += count;
        }
      }
    };
  } catch (error) {
    await discardTemporaryFile(context.zipTemporary);
    context.zipTemporary = null;
    if (plan.totalSize > MEMORY_OUTPUT_LIMIT) {
      throw new Error('Could not open temporary browser storage for the CIA. Check available disk space and site storage permissions.');
    }
    const bytes = new Uint8Array(plan.totalSize);
    output = {
      bytes,
      writeAt: (position, data) => bytes.set(data, position),
      readAt: (position, target) => target.set(bytes.subarray(position, position + target.length))
    };
    postLog('Building the CIA in memory because temporary browser storage is unavailable.');
  }

  let lastProgress = 0;
  buildCia(base, plan, entry => openPackagedEntry(entry, generated), output, (done, total, phase) => {
    if (performance.now() - lastProgress < 150 && done !== total) return;
    lastProgress = performance.now();
    postProgress(85 + Math.floor(done / Math.max(total, 1) * 14), (phase === 'Hashing' ? 'Hashing CIA... ' : 'Packing RomFS... ') +
      (done / 1048576).toFixed(0) + ' / ' + (total / 1048576).toFixed(0) + ' MiB');
  });

  let cia;
  if (context.zipTemporary) {
    context.zipTemporary.handle.flush();
    context.zipTemporary.handle.close();
    context.zipTemporary.handle = null;
    cia = await context.zipTemporary.file.getFile();
  } else {
    cia = new Blob([output.bytes], { type: 'application/octet-stream' });
  }
  await discardTemporaryFile(context.temporary);
  context.temporary = null;
  postLog('CIA completed in ' + ((performance.now() - started) / 1000).toFixed(1) + ' seconds (' + (plan.totalSize / 1048576).toFixed(1) + ' MiB).');
  finishOutput(cia, UNDERTALE_CIA_FILE_NAME);
}

async function packageConversion(files) {
  if (!context) throw new Error('No conversion output is available.');
  const generated = generatedFileSet();
  const started = performance.now();
  postProgress(90, 'Creating ZIP...');
  let writer;
  try {
    context.zipTemporary = await openTemporaryFile('zip');
    let position = 0;
    writer = { write(bytes) {
      let done = 0;
      while (done < bytes.length) {
        const count = context.zipTemporary.handle.write(bytes.subarray(done), { at: position + done });
        if (!count) throw new Error('Temporary browser storage could not accept the ZIP. Check available disk space and site storage permissions.');
        done += count;
      }
      position += done;
    }};
  } catch (error) {
    await discardTemporaryFile(context.zipTemporary);
    context.zipTemporary = null;
    const total = files.reduce((sum, file) => sum + entrySize(file), 0);
    if (total > MEMORY_OUTPUT_LIMIT) {
      throw new Error('Could not open temporary browser storage for this ZIP. Check available disk space and site storage permissions.');
    }
    const parts = [];
    writer = { write: bytes => parts.push(new Blob([bytes])), finish: () => new Blob(parts, { type: 'application/zip' }) };
    postLog('Creating ZIP in bounded Blob chunks because temporary browser storage is unavailable.');
  }

  const entries = files.map(file => ({ ...file, size: entrySize(file) }));
  let lastProgress = 0;
  const size = writeZip(entries, writer, file => openPackagedEntry(file, generated), (done, total) => {
    if (performance.now() - lastProgress < 150 && done !== total) return;
    lastProgress = performance.now();
    postProgress(90 + (total ? Math.floor(done / total * 9) : 9), 'Creating ZIP... ' + (done / 1048576).toFixed(0) + ' / ' + (total / 1048576).toFixed(0) + ' MiB');
  });

  let zip;
  if (context.zipTemporary) {
    context.zipTemporary.handle.flush();
    context.zipTemporary.handle.close();
    context.zipTemporary.handle = null;
    zip = await context.zipTemporary.file.getFile();
  } else zip = writer.finish();
  await discardTemporaryFile(context.temporary);
  context.temporary = null;
  postLog('ZIP completed in ' + ((performance.now() - started) / 1000).toFixed(1) + ' seconds (' + (size / 1048576).toFixed(1) + ' MiB).');
  finishOutput(zip, null);
}

self.onmessage = async function(event) {
  try {
    if (event.data.type === 'run') {
      await cleanOldTemporaryFiles();
      await runConversion(event.data);
    } else if (event.data.type === 'package') {
      await packageConversion(event.data.files);
    }
  } catch (error) {
    if (context) {
      if (context.musicWorkers) context.musicWorkers.forEach(worker => worker.terminate());
      await discardTemporaryFile(context.temporary);
      await discardTemporaryFile(context.zipTemporary);
      await discardTemporaryFile(context.dspTemporary);
      context = null;
    }
    flushLogs();
    let message = error && error.message ? error.message : String(error);
    if (lastLogLine) message += '\nLast log: ' + lastLogLine;
    self.postMessage({ type: 'error', message });
  }
};
