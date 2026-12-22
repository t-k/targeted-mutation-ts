export function byteOffsets(source: string): Uint32Array {
  const offsets = new Uint32Array(source.length + 1);
  let byte = 0;
  for (let unit = 0; unit < source.length; unit++) {
    offsets[unit] = byte;
    const code = source.charCodeAt(unit);
    if (code < 0x80) byte++;
    else if (code < 0x800) byte += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = source.charCodeAt(unit + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        byte += 4;
        unit++;
      } else byte += 3;
    } else byte += 3;
  }
  offsets[source.length] = byte;
  return offsets;
}

export function sourceDialect(file: string): 'ts' | 'tsx' {
  return /\.[jt]sx$/i.test(file) ? 'tsx' : 'ts';
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function optionsFor(options: { dialect?: unknown; mode?: unknown; file?: string }): { dialect: string; mode: string } {
  const dialect = options.dialect ?? sourceDialect(options.file as string);
  const mode = options.mode ?? 'module';
  if (!['ts', 'tsx'].includes(dialect as string) || !['script', 'module'].includes(mode as string)) {
    throw new Error('Expected ts/tsx and script/module dialect options');
  }
  return { dialect: dialect as string, mode: mode as string };
}

export function normalize(input: unknown): string | null {
  if (typeof input === 'string') return input.isWellFormed() ? input : null;
  try {
    return decoder.decode(input as AllowSharedBufferSource);
  } catch {
    return null;
  }
}

export function invalidEncoding() {
  return { path: 'diagnostic', reason: 'invalid-utf8', candidates: [], diagnostics: [
    { severity: 'error', message: 'Expected well-formed UTF-8', start: 0, end: 0 },
  ] };
}
