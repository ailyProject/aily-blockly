interface BuildRequestFiles {
  join: (...parts: string[]) => string;
  exists: (path: string) => boolean;
  mkdir: (path: string) => Promise<unknown>;
  write: (path: string, text: string) => unknown | Promise<unknown>;
}

export type BuildSourceChange = 'project' | 'workspace' | 'busy' | 'page' | 'generator' | 'blocks' | 'settings' | 'inputs';

export function buildSourceStale(sourceReason: BuildSourceChange, detail: string) {
  return Object.assign(new Error(`BUILD_SOURCE_STALE: ${detail}`), { code: 'BUILD_SOURCE_STALE', sourceReason });
}

/** The queued Blockly save can still be publishing its block usage index
 * after writing the ABI. During generation keep guarding actual dependencies
 * and local sources, then freeze the index and generator macros for launch. */
export function buildManifestForGuard(text: string, preparingGenerator = false): unknown {
  const manifest = JSON.parse(text);

  delete manifest.codeHash;
  delete manifest.buildInfo;

  if (preparingGenerator) {
    delete manifest.ailyBlocklyUsedLibraries;
    delete manifest.MACROS;
    delete manifest.ailyGeneratorMacros;
  }

  return manifest;
}

/** Guard the small live configuration used to create a request across awaits.
 * This is a capture boundary, not a lock for the compiler's entire lifetime.
 */
export function captureBuildRequestGuard(read: () => unknown): () => void {
  const captured = JSON.stringify(read());

  return () => {
    if (JSON.stringify(read()) !== captured) throw buildSourceStale('inputs', 'Build configuration changed while preparing the request.');
  };
}

/** Freeze before the first await. A later UI/background request cannot overwrite
 * another process's input before that process gets scheduled. The child consumes
 * only this reserved request, retaining it when delivery needs to verify the original bytes.
 */
export async function writeBuildRequest(projectPath: string, config: unknown, files: BuildRequestFiles): Promise<string> {
  const text = JSON.stringify(config, null, 2);
  const directory = files.join(projectPath, '.temp');
  const filename = files.join(directory, `compile-request-${crypto.randomUUID()}.json`);

  if (!files.exists(directory)) await files.mkdir(directory);

  await files.write(filename, text);

  return filename;
}

/** The worker validates the entire dependency tree. Recheck the decision's
 * inputs at delivery too, including edits made while the IPC was in flight. */
export function captureUploadInputGuard(root: string, board: string, join: (...parts: string[]) => string): () => void {
  const fs = window['fs'];
  return captureBuildRequestGuard(() => {
    const lock = join(root, 'package-lock.json');
    return [
      buildManifestForGuard(fs.readFileSync(join(root, 'package.json'), 'utf8')),
      fs.existsSync(lock) ? fs.readFileSync(lock, 'utf8') : null,
      ...['package.json', 'board.json'].map(file =>
        fs.readFileSync(join(root, 'node_modules', board, file), 'utf8')),
    ];
  });
}
