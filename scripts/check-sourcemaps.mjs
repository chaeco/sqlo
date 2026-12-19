// The published archive does not include src/. Debuggers depend on the exact
// TypeScript bytes embedded in the main and worker source maps.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const normalize = (source) => source.replace(/\r\n/g, '\n');
for (const fileName of ['index.js', 'async-worker.js']) {
  const url = new URL(`dist/${fileName}.map`, root);
  const map = JSON.parse(readFileSync(url, 'utf8'));
  assert.equal(map.file, fileName);
  assert.ok(map.mappings.length > 0 && map.sources.length > 0, `Invalid source map: ${fileName}`);
  assert.equal(map.sourcesContent.length, map.sources.length);
  map.sources.forEach((source, i) => {
    const location = new URL(source, url);
    assert.ok(location.href.startsWith(new URL('src/', root).href), source);
    assert.equal(normalize(map.sourcesContent[i]), normalize(readFileSync(location, 'utf8')), source);
  });
  console.log(`Verified ${fileName}.map: ${map.sources.length} original source files`);
}
