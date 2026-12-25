interface NamedTest {
  id?: string;
  name?: string;
  status?: string;
}

export const inventoryPrefix = 'Test inventory: ';

function title(test: NamedTest): string {
  const name = (test.name || test.id || '(unnamed)').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ');
  const characters = Array.from(name);
  return JSON.stringify(characters.length > 72 ? characters.slice(0, 71).join('') + '…' : name);
}

// Keep one example of each kind before filling any remaining slots.
export function inventoryReason<T extends NamedTest>(baseline: Iterable<T>, trial: T[] | undefined,
  key: (test: T) => string = test => test.id ?? '', reason?: string,
  options: { bailed?: boolean; isolatedBaseline?: ReadonlyMap<string, unknown> } = {}): string | undefined {
  if (!trial) return reason;
  const remaining = new Map(Array.from(baseline, test => [key(test), test]));
  const renamed: string[] = [];
  const changed: string[] = [];
  const extra: string[] = [];
  let count = 0;
  for (const test of trial) {
    const id = key(test);
    const original = remaining.get(id);
    remaining.delete(id);
    if (!original) {
      if (options.isolatedBaseline && (options.isolatedBaseline.has(id) ||
          ['skipped', 'skip', 'todo', 'pending'].includes(test.status ?? ''))) continue;
      count++;
      if (extra.length < 3) extra.push('extra ' + title(test));
    } else if (original.name !== undefined && test.name !== undefined && original.name !== test.name) {
      count++;
      if (renamed.length < 3) renamed.push('renamed ' + title(original) + ' → ' + title(test));
    } else {
      const before = original.status ?? (options.isolatedBaseline ? 'passed' : undefined);
      if (!before || !test.status || before === test.status ||
          (before === 'passed' && (test.status === 'failed' || (options.bailed && test.status === 'skipped')))) continue;
      count++;
      if (changed.length < 3) changed.push(`status changed ${title(test)} (${before} → ${test.status})`);
    }
  }
  if (options.bailed) remaining.clear();
  count += remaining.size;
  if (!count) return reason;
  const missing: string[] = [];
  for (const test of remaining.values()) {
    missing.push('missing ' + title(test));
    if (missing.length === 3) break;
  }
  const examples = [0, 1, 2].flatMap(i => [renamed[i], missing[i], extra[i], changed[i]]).filter(Boolean).slice(0, 3);
  const suffix = count > 3 ? ` (+${count - 3} more)` : '';
  return inventoryPrefix + examples.join(', ') + suffix + (reason ? '. ' + reason : '');
}
