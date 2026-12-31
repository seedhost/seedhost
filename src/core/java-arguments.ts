// A bounded, deliberately supported subset of one-token JVM options. Never a shell command.
const GC_OPTIONS = new Set(['UseG1GC', 'UseZGC', 'UseShenandoahGC', 'UseParallelGC', 'UseSerialGC',
  'MaxGCPauseMillis', 'DisableExplicitGC', 'AlwaysPreTouch', 'UseStringDeduplication', 'ParallelRefProcEnabled',
  'UnlockExperimentalVMOptions', 'UnlockDiagnosticVMOptions', 'G1NewSizePercent', 'G1MaxNewSizePercent',
  'G1HeapRegionSize', 'G1ReservePercent', 'G1HeapWastePercent', 'G1MixedGCCountTarget', 'InitiatingHeapOccupancyPercent',
  'G1MixedGCLiveThresholdPercent', 'G1RSetUpdatingPauseTimePercent', 'SurvivorRatio', 'PerfDisableSharedMem',
  'MaxTenuringThreshold', 'ParallelGCThreads', 'ConcGCThreads', 'UseNUMA', 'UseNUMAInterleaving', 'UseCompactObjectHeaders', 'ZGenerational']);
function supportedArgument(arg: unknown): arg is string {
  if (typeof arg !== 'string' || !arg || arg.length > 1024 || /[\x00-\x1f\x7f]/.test(arg)) return false;
  const property = /^-D([A-Za-z0-9_.-]{1,128})=(.*)$/.exec(arg);
  if (property) return property[1] === 'java.awt.headless' || !/^(?:java|javax|jdk|sun)\./i.test(property[1]!);
  const flag = /^-XX:(?:[+-]([A-Za-z][A-Za-z0-9]{0,63})|([A-Za-z][A-Za-z0-9]{0,63})=([A-Za-z0-9.+-]{1,64}))$/.exec(arg);
  return Boolean(flag && GC_OPTIONS.has(flag[1] ?? flag[2]!)) || /^(?:-ea|-da|-server|-Xss\d+[kKmMgG])$/.test(arg);
}
export function validateCustomJavaArgs(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 32 || !value.every(supportedArgument) || value.join('').length > 8192) {
    throw new Error('Custom Java arguments must be a bounded JSON string array of supported JVM tuning options or -D properties. Heap, launcher, classpath, argument files, agents and executable hooks are not allowed; use advanced launch settings for other options.');
  }
  return [...value];
}
export interface SimpleProfileInput { javaExecutable: string; memoryMiB: number; customJavaArgs?: string[] }
export function validateSimpleProfileInput(value: unknown): SimpleProfileInput {
  const input = value as SimpleProfileInput;
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).sort().join(',') !== ('customJavaArgs' in input ? 'customJavaArgs,javaExecutable,memoryMiB' : 'javaExecutable,memoryMiB') ||
      typeof input.javaExecutable !== 'string' || !input.javaExecutable.trim() || input.javaExecutable.length > 4096 || /[\x00-\x1f\x7f]/.test(input.javaExecutable) ||
      !Number.isInteger(input.memoryMiB) || input.memoryMiB < 512 || input.memoryMiB > 65536) throw new Error('Invalid simple launch profile');
  return { javaExecutable: input.javaExecutable, memoryMiB: input.memoryMiB,
    ...('customJavaArgs' in input ? { customJavaArgs: validateCustomJavaArgs(input.customJavaArgs) } : {}) };
}
// A classpath or module path takes a value, but is not the main class. Flags after it
// still affect the VM. Do not treat that value (or anything after the entrypoint) as tuning.
const WITH_VALUE = new Set(['-cp', '-classpath', '--class-path', '-p', '--module-path', '--upgrade-module-path',
  '--add-modules', '--limit-modules', '--add-reads', '--add-exports', '--add-opens', '--patch-module', '--enable-native-access']);
/** Inspect only JVM arguments, not similarly named flags sent to the game. An
 * argument file can supply the entrypoint itself, so do not silently rewrite later options. */
export function simpleCommand(args: string[]) {
  const files: string[] = [];
  let jar: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith('@') && !arg.startsWith('@@')) { files.push(arg.slice(1)); continue; }
    if (arg === '-jar') { jar = args[i + 1]; break; }
    if (!arg.startsWith('-') || ['-m', '--module', '--'].includes(arg) || arg.startsWith('--module=')) break;
    if (WITH_VALUE.has(arg)) { i++; continue; }
    if (files.length && /^-(?:Xm[sx]|XX:(?:InitialHeapSize|MaxHeapSize)=)/.test(arg)) {
      throw new Error('Use advanced Launch profile: a RAM option follows an argument file.');
    }
  }
  return { jar, files };
}
function jvmOptions(args: string[], match: (arg: string) => boolean): Set<number> {
  const indices = new Set<number>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('-') || ['-jar', '-m', '--module', '--'].includes(arg) || arg.startsWith('--module=')) break;
    if (WITH_VALUE.has(arg)) { i++; continue; }
    if (match(arg)) indices.add(i);
  }
  return indices;
}
export function customJavaArgsFromProfile(args: string[]): string[] {
  return [...jvmOptions(args, supportedArgument)].map(index => args[index]!);
}
/** Only replace supported options when the user explicitly edits them; preserve imported unknown options. */
export function withCustomJavaArgs(args: string[], custom: string[]): string[] {
  const remove = jvmOptions(args, supportedArgument);
  return [...validateCustomJavaArgs(custom), ...args.filter((_, index) => !remove.has(index))];
}
export function withoutJvmHeapArgs(args: string[]): string[] {
  const remove = jvmOptions(args, arg => /^-(?:Xm[sx]|XX:(?:InitialHeapSize|MaxHeapSize)=)/.test(arg));
  return args.filter((_, index) => !remove.has(index));
}
