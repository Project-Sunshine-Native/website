const assetVersion = new URL(import.meta.url).searchParams.get('v') || '';
const wasmLoadToken = new URL(import.meta.url).searchParams.get('load') || '';
let preprocessor = null;

function wasmAssetUrl(path) {
  const url = new URL('./wasm/' + path, import.meta.url);
  if (assetVersion) url.searchParams.set('v', assetVersion);
  if (wasmLoadToken) url.searchParams.set('load', wasmLoadToken);
  return url;
}

async function loadPreprocessor() {
  const factory = await import(wasmAssetUrl('cinnamon-preprocessor.mjs').href);
  return factory.default({
    thisProgram: 'cinnamon-preprocessor',
    locateFile: path => wasmAssetUrl(path).href,
    preprocessProgress() {},
    print() {},
    printErr() {}
  });
}

self.onmessage = async function(event) {
  const { id, name, file } = event.data;
  try {
    const module = await (preprocessor || (preprocessor = loadPreprocessor()));
    const FS = module.FS;
    FS.writeFile('/track.ogg', new Uint8Array(await file.arrayBuffer()));
    const result = module.ccall('cinnamonEncodeStreamedOgg', 'number', ['string', 'string'], ['/track.ogg', '/track.wdsp']);
    FS.unlink('/track.ogg');
    if (result < 0) throw new Error('Could not encode ' + name + '.');
    // 0: not a streamed track (short sounds stay in sound_bank.bin).
    let bytes = null;
    if (result === 1) {
      bytes = FS.readFile('/track.wdsp');
      FS.unlink('/track.wdsp');
    }
    self.postMessage({ id, bytes }, bytes ? [bytes.buffer] : []);
  } catch (error) {
    self.postMessage({ id, error: error && error.message ? error.message : String(error) });
  }
};
