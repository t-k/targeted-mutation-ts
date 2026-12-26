import { it } from 'node:test';
import assert from 'node:assert/strict';
import { loadTypeScript } from '../src/typescript-compiler.mjs';
import { createLoopCounterLookup, extractLoopCounterNonNegative } from '../src/reachability.mjs';

for (const [file, prefix] of [['view.tsx', 'const view = <div />;'], ['bom.ts', '\uFEFF'], ['unicode.ts', '/*あ😀😀*/']] as const) {
  it(`reuses loop.ts for every comparison in ${file}`, () => {
    const source = prefix + 'for(let i=0;i<2;i++){if(i>0)break;} if(i<5){}';
    const ts = loadTypeScript();
    const files: unknown[] = [];
    const compiler = {
      ...ts,
      createSourceFile(...args: Parameters<typeof ts.createSourceFile>) {
        files.push(args[0]);
        return ts.createSourceFile(...args);
      },
    };
    const lookup = createLoopCounterLookup(Buffer.from(source), compiler);
    assert.equal(lookup.lookup(0, 'i.x'), null);
    assert.deepEqual(files, []);
    for (const token of ['i<2', 'i>0', 'i<5']) {
      const offset = source.indexOf(token);
      const byte = Buffer.byteLength(source.slice(0, offset));
      assert.equal(lookup.charOffset(byte), offset);
      const expected = extractLoopCounterNonNegative(source, offset, 'i');
      assert.deepEqual(expected, file === 'view.tsx' || token === 'i<5' ? null : { kind: 'nonNegative', min: 0 });
      assert.deepEqual(lookup.lookup(offset, 'i'), expected);
    }
    assert.deepEqual(files, ['loop.ts']);
  });
}

it('maps every code point boundary around adjacent surrogate pairs without parsing', () => {
  const source = 'a😀😀b';
  const lookup = createLoopCounterLookup(source);
  assert.equal(createLoopCounterLookup('a😀b').charOffset(1), 1);
  assert.equal(lookup.lookup(0, undefined), null);
  assert.deepEqual([0, 1, 5, 9, 10].map(lookup.charOffset), [0, 1, 3, 5, 6]);
});
