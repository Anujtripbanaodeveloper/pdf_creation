// The text recognition engine's files, served by the site itself (never from a CDN): the path the
// page asks for (app/ui/ocr.js) → the file in node_modules. The engine picks one of the three cores.
export const VENDOR = {
  'ocr/7/tesseract.esm.min.js': 'node_modules/tesseract.js/dist/tesseract.esm.min.js',
  'ocr/7/worker.min.js': 'node_modules/tesseract.js/dist/worker.min.js',
  'ocr/7/tesseract-core-relaxedsimd-lstm.wasm.js': 'node_modules/tesseract.js-core/tesseract-core-relaxedsimd-lstm.wasm.js',
  'ocr/7/tesseract-core-simd-lstm.wasm.js': 'node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js',
  'ocr/7/tesseract-core-lstm.wasm.js': 'node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js',
  'ocr/7/eng.traineddata.gz': 'node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
};
