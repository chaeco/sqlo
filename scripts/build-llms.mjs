#!/usr/bin/env node
/**
 * Build llms-full.txt from a fixed, ordered list of documentation files.
 *
 * The output is a single concatenated Markdown document so an LLM can read the
 * whole documentation set in one request. Every file is prefixed with a
 * machine-readable separator line:
 *
 *     # ===== FILE: README.md =====
 *
 * Design constraints:
 * - Zero dependencies (Node built-ins only) and ESM, matching the package.
 * - Deterministic: the file list is fixed and ordered, paths are emitted with
 *   forward slashes, and CRLF line endings are normalised to LF, so running the
 *   script twice on the same tree produces byte-identical output.
 * - Fails loudly when a listed file is missing, instead of silently producing a
 *   truncated bundle.
 *
 * Usage:
 *   node scripts/build-llms.mjs           # write llms-full.txt
 *   node scripts/build-llms.mjs --check   # exit 1 when llms-full.txt is stale
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const OUTPUT = 'llms-full.txt';

/** Files concatenated into llms-full.txt, in this exact order. */
const FILES = [
  'llms.txt',
  'AGENTS.md',
  'README.md',
  'README.zh-CN.md',
  'examples/basic/README.md',
];

/** Two blank lines separate consecutive files. */
const SEPARATOR = '\n\n\n';

function byteLength(text) {
  return Buffer.byteLength(text, 'utf-8');
}

function readNormalized(file) {
  const abs = resolve(ROOT, file);
  if (!existsSync(abs)) {
    throw new Error(`build-llms: required file is missing: ${file}`);
  }
  // CRLF -> LF keeps the output identical on Windows and POSIX checkouts.
  return readFileSync(abs, 'utf-8').replace(/\r\n/g, '\n').replace(/\s+$/, '');
}

function build() {
  return (
    FILES.map((file) => {
      const header = `# ===== FILE: ${file.split(sep).join('/')} =====`;
      return `${header}\n\n${readNormalized(file)}`;
    }).join(SEPARATOR) + '\n'
  );
}

const bundle = build();
const outPath = resolve(ROOT, OUTPUT);
const check = process.argv.includes('--check');
const summary = `${FILES.length} files, ${byteLength(bundle)} bytes`;

if (check) {
  const current = existsSync(outPath) ? readFileSync(outPath, 'utf-8').replace(/\r\n/g, '\n') : null;
  if (current !== bundle) {
    console.error(`build-llms: ${OUTPUT} is out of date — run "npm run docs:llms".`);
    process.exit(1);
  }
  console.log(`build-llms: ${OUTPUT} is up to date (${summary}).`);
} else {
  writeFileSync(outPath, bundle);
  const rel = relative(ROOT, outPath).split(sep).join('/');
  console.log(`build-llms: wrote ${rel} (${summary}).`);
}
