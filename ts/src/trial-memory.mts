import { totalmem } from 'node:os';

const memoryBytes = () => Math.min(totalmem(), process.constrainedMemory?.() || Infinity);

function hasHeapLimit(options: string): boolean {
  return /(?:^|\s)["']?--max[-_]old[-_]space[-_]size(?:[-_]percentage)?(?:=|\s)/.test(options);
}

// The warm Vite server retains the entire module graph across trials; cap at 4096 MiB so runaway workers never exhaust large-RAM hosts.
export function warmNodeOptions(options = '', bytes = memoryBytes()): string {
  if (hasHeapLimit(options)) return options;
  const mb = bytes / 1024 ** 2;
  const heap = Math.floor(Math.min(4096, mb * 0.75, Math.max(2048, mb / 2)));
  return [options, '--max-old-space-size=' + heap].filter(Boolean).join(' ');
}

export function warmOomReason(output: string): string | undefined {
  const reason = oomReason(output);
  return reason && reason + '. Reduce --concurrency or increase --max-old-space-size in NODE_OPTIONS.';
}

// Reserve half for the parent, runner, young generations and native allocations.
export function trialNodeOptions(options = '', concurrency = 1, bytes = memoryBytes()): string {
  if (hasHeapLimit(options)) return options;
  const share = Math.floor(bytes / (2 * 1024 ** 2 * Math.max(1, concurrency)));
  return [options, '--max-old-space-size=' + Math.max(128, Math.min(4096, share))].filter(Boolean).join(' ');
}

export function oomReason(output: string): string | undefined {
  if (/^\s*FATAL ERROR:.*(?:heap limit|heap out of memory)|ERR_WORKER_OUT_OF_MEMORY|Worker terminated due to reaching memory limit/im.test(output)) {
    return 'Node.js heap out of memory (OOM)';
  }
}
