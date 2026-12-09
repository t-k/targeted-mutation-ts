// Writes the regression seeds of scripts/fuzz-native.sh to test/fuzz/corpus/{parse,positions}.
// Run it again after changing the seeds below: node test/fuzz/make-corpus.mjs
// Input layouts are described in test/native/fuzz_targets.c.
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const corpus = join(root, 'test/fuzz/corpus');
const TSX = 1;
const MODULE = 2;

function write(target, name, bytes) {
  mkdirSync(join(corpus, target), { recursive: true });
  writeFileSync(join(corpus, target, name), bytes);
}

const parse = (name, flags, source) => write('parse', name, Buffer.concat([Buffer.from([flags]), Buffer.from(source)]));

// Fixture sources, with the flags the extractor uses for their extension.
function* files(directory) {
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) yield* files(path);
    else yield path;
  }
}
rmSync(corpus, { recursive: true, force: true });
for (const path of files(join(root, 'fixtures'))) {
  const extension = extname(path);
  if (!['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.jsx'].includes(extension)) continue;
  const flags = (['.tsx', '.jsx'].includes(extension) ? TSX : 0) | MODULE;
  // No extension: these files start with a flag byte, so no tool should take them for TypeScript or tests.
  parse(`fixture-${relative(join(root, 'fixtures'), path).replaceAll('/', '-').replaceAll('.', '_')}`, flags, readFileSync(path));
}

const ls = ' ';
const run = (n, unit = 'x') => unit.repeat(n);
for (const flags of [0, TSX, MODULE, TSX | MODULE]) parse(`compare-flags-${flags}`, flags, 'const a = x < y;\nif (n >= 1) f(n <= 2, m > 3);\n');
// Fast-path scanners: long runs inside comments and strings, broken by a line separator, an escape or a newline.
parse('line-comment-separator', MODULE, `// ${run(40)}${ls} a < b;\n// ${run(40)}\nc > d;\n`);
parse('block-comment-separator', MODULE, `/* ${run(40)}${ls}${run(20)} */ a <= b; /* ${run(33)}*/ c >= d;\n`);
parse('string-escapes', MODULE, `const s = "${run(40)}\\u0041${run(30)}\\\\${run(17)}\\n${run(20)}"; a < b;\nconst t = '${run(40)}'; c > d;\n`);
// Declined by the native parser (a line separator in a string, a non-ASCII identifier); kept for the declining paths.
parse('string-line-separator', MODULE, `const t = '${run(20)}${ls}${run(20)}'; c > d;\n`);
parse('non-ascii-identifier', MODULE, 'const \u00e9 = 1; a < b;\n');
parse('string-unterminated', MODULE, `const s = "${run(40)}\n a < b;\n`);
parse('template', MODULE, `const s = \`${run(40)}\${a < b}${run(20)}\`; c > d;\n`);
parse('jsx', TSX | MODULE, `const e = <div title="${run(40)}" data-x='${run(20)}'>${run(40)} {a < b} &amp; </div>;\n`);
parse('crlf-and-astral', MODULE, `// \u{1F600}${run(20)}\r\nconst a = b < c;\r\nconst e = "€${run(18)}"; d > e;\r\n`);
// Candidate capacity: beyond the 64 reserve, beyond 128 from 16 KiB, beyond size / 3, and beyond 4096.
parse('candidates-100', MODULE, run(100, 'a<b;\n'));
parse('candidates-200-16k', MODULE, `/* ${run(16 * 1024)} */\n${run(200, 'a<b;\n')}`);
parse('candidates-chain', MODULE, `x${run(300, '<x')};\n`);
parse('candidates-4200', MODULE, run(4200, 'a<b;'));
// Found by libFuzzer (there with invalid UTF-8): a construct the parser declines after 255 candidates. A capacity
// below the candidate count stops at the limit before reaching it, so the status depends on the capacity; both
// statuses fall back to TypeScript.
parse('candidates-before-unsupported', MODULE, `x${run(255, '<x')};\nconst \u00e9 = 1;\n`);
// Other statuses.
parse('duplicate-lexical', MODULE, 'let a = 1;\nlet a = 2;\n');
parse('duplicate-lexical-const', MODULE, 'const a = 1; const a = 2;\n');
parse('depth', MODULE, `${run(3000, '(')}a < b${run(3000, ')')};\n`);
parse('invalid-utf8', MODULE, Buffer.from([0x61, 0x3c, 0x62, 0x3b, 0xff, 0xc0, 0x80, 0xe2, 0x80, 0x0a, 0x2f, 0x2f, 0xe2, 0x80]));
parse('empty', MODULE, '');

// positions: count | (unsorted ? 0x80 : 0), little-endian 16-bit offsets, then the source.
function positions(name, source, offsets, { unsorted = false } = {}) {
  const bytes = Buffer.from(source);
  const header = Buffer.alloc(1 + 2 * offsets.length);
  header[0] = offsets.length | (unsorted ? 0x80 : 0);
  offsets.forEach((offset, i) => header.writeUInt16LE(offset, 1 + 2 * i));
  write('positions', name, Buffer.concat([header, bytes]));
}
const at = (source, text) => Buffer.from(source.slice(0, source.indexOf(text))).length;
const mixed = `a\r\nb\rc\nd${ls}e f \u{1F600} é € g\r\n${run(40)}\u{1F600}h`;
positions('line-endings-and-widths', mixed, [0, at(mixed, 'b'), at(mixed, 'c'), at(mixed, 'd'), at(mixed, 'e'), at(mixed, 'f'),
  at(mixed, 'é'), at(mixed, 'g'), at(mixed, 'h'), Buffer.byteLength(mixed)]);
positions('crlf-split', 'a\r\nb', [2, 3, 4]);
positions('ascii-blocks', `${run(15)}\n${run(16)}\n${run(17)}`, [15, 16, 32, 33, 49, 50]);
positions('remaining-15-and-16', run(31), [15, 31]);
positions('astral-after-block', `${run(20)}\u{1F600}\u{1F600}x`, [20, 24, 28, 29]);
positions('unsorted', 'abc\ndef', [5, 2], { unsorted: true });
positions('continuation', 'aé', [2]);
positions('empty', '', [0]);
positions('no-offsets', 'abc', []);
console.log(`wrote ${readdirSync(join(corpus, 'parse')).length} parse and ${readdirSync(join(corpus, 'positions')).length} positions seeds`);
