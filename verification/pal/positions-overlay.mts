// Writes native/positions.c with PAL contracts and loop invariants added, for scripts/verify-pal.sh.
//
// PAL reads its contracts from the C text, and the production file carries none. Rather than edit it, this script
// inserts annotations at fixed anchors of a copy. Every insertion is a pal.h macro that expands to nothing unless
// C2PULSE is defined, so the copy is the production function; scripts/verify-pal.sh checks that by comparing the
// preprocessed copy with the preprocessed original. An anchor that is missing or repeated stops the script, so a
// change to positions.c cannot leave a stale contract behind silently.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const out = resolve(root, process.argv[2] ?? 'build/verify-c/pal');

// [anchor, text inserted at the start of the anchor (or `null`), text inserted at its end (or `null`), optional replacement]
const insertions: readonly [string, string | null, string | null, string?][] = [
  ['#include "parser.h"\n', null, '#include "pal.h"\n'],
  // The callee is F*-verified (proof/fstar/TmtPulseScan.fst); its contract is stated in include/parser.h.
  ['static bool unicode_line_separator(const uint8_t *source, uint32_t limit, uint32_t offset)',
    null, '\n  _requires(limit <= source._length)\n  _ensures(!return || (offset < limit && limit - offset > 2))'],
  ['unicode_line_separator(const uint8_t *source', null, null, 'unicode_line_separator(_array const uint8_t *source'],
  // Under TMT_DISABLE_SIMD the block test reads nothing; the contract is the one the SIMD forms need.
  ['static bool plain_ascii_block(const uint8_t *source)', null, '\n  _requires(source._length >= 16)'],
  ['plain_ascii_block(const uint8_t *source)', null, null, 'plain_ascii_block(_array const uint8_t *source)'],
  ['bool tmt_locate_positions(const uint8_t *source, uint32_t size, const uint32_t *offsets, size_t count, uint32_t *locations)',
    null,
    '\n  _requires(source._length == size && offsets._length == count && locations._length == 2 * count)' +
    '\n  _requires(size < 4294967295U)'],
  ['tmt_locate_positions(const uint8_t *source, uint32_t size, const uint32_t *offsets, size_t count, uint32_t *locations)',
    null, null,
    'tmt_locate_positions(_array const uint8_t *source, uint32_t size, _array const uint32_t *offsets, size_t count, _array uint32_t *locations)'],
  ['  for (size_t index = 0; index < count; index++)', null,
    '\n    _invariant(index <= count && at <= size)' +
    '\n    _invariant(source._length == size && offsets._length == count && locations._length == 2 * count)'],
  ['    while (at < target)', null,
    '\n      _invariant(at <= target && target <= size && index < count)' +
    '\n      _invariant(source._length == size && offsets._length == count && locations._length == 2 * count)'],
  // The join of the line-ending chain. Without it Pulse cannot join the one-armed `line++` inside it ("Cannot check
  // relation with uvars"); the same clause on that inner `if` fails too, because its join binds `line` and the
  // contents of `locations` as existentials the clause cannot name ("Cannot find witness ... Ill-typed term").
  ['if (byte == 13 || byte == 10)', null, ' _ensures(at < target && locations._length == 2 * count)'],
];

let text = readFileSync(resolve(root, 'native/positions.c'), 'utf8');
for (const [anchor, before, after, replacement] of insertions) {
  const count = text.split(anchor).length - 1;
  if (count !== 1) {
    console.error(`positions-overlay: expected the anchor once, found it ${count} times: ${anchor}`);
    process.exit(1);
  }
  const updated = replacement ?? `${before ?? ''}${anchor}${after ?? ''}`;
  text = text.replace(anchor, () => updated);
}
mkdirSync(out, { recursive: true });
writeFileSync(resolve(out, 'positions.c'), text);
console.log(`positions-overlay: ${insertions.length} annotations added to native/positions.c`);
