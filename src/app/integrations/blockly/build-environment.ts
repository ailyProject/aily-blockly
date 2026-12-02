import { findToolPayload, platformResourcePaths, selectBoardResourceDirectory } from '../../../../child/scripts/platform-resource-layout.cjs';

/** Read-only projection of the effective dependencies used by child/scripts/preprocess.js. */
export interface BuildEnvironmentInput {
  project: string;
  appDataPath: string;
  boardModule: string;
  board: Record<string, any>;
  dependencies: Record<string, string>;
  packageJson: Record<string, any>;
  coder: boolean;
  backend?: 'local' | 'cloud';
  platformRoots?: { sdkPath: string; compilerPath: string; toolsPath: string };
}

export interface BuildEnvironmentPaths {
  join(...segments: string[]): string;
  exists(path: string): boolean;
  list?(path: string): string[];
  isFile?(path: string): boolean;
  windows?: boolean;
}

function describeCoderArtifact(
  input: BuildEnvironmentInput, paths: BuildEnvironmentPaths, kind: string, name: string, version: string,
) {
  const { sdkPath, compilerPath, toolsPath } = input.platformRoots ?? {
    sdkPath: paths.join(input.appDataPath, 'sdk'),
    compilerPath: paths.join(input.appDataPath, 'compiler'),
    toolsPath: paths.join(input.appDataPath, 'tools'),
  };
  if (kind === 'sdk' || kind === 'compiler') {
    return selectBoardResourceDirectory(kind === 'sdk' ? sdkPath : compilerPath, kind, name, version, paths);
  }
  const entries = paths.exists(toolsPath) ? paths.list?.(toolsPath) : undefined;
  const candidates = platformResourcePaths('tool', name, version, entries)
    .map(relative => paths.join(toolsPath, ...relative.split('/')));
  const installed = candidates.find(directory => paths.exists(directory) && findToolPayload(name, !!paths.windows,
    file => !!paths.isFile?.(paths.join(directory, ...file.split('/'))),
    folder => paths.list?.(paths.join(directory, ...folder.split('/').filter(Boolean))) ?? []).length > 0);
  return { root: installed ?? candidates[0], installed: !!installed };
}

export function describeBuildEnvironment(input: BuildEnvironmentInput, paths: BuildEnvironmentPaths) {
  const artifacts = Object.entries(input.dependencies).flatMap(([name, version]) => {
    const match = /^@aily-project\/(sdk|compiler|tool)-([A-Za-z0-9_.-]+)$/.exec(name);
    if (!match) return [];
    const kind = match[1];
    // Dependency ranges are not resolved install versions; never invent an installed path for them.
    const resolved = typeof version === 'string' && /^[A-Za-z0-9][A-Za-z0-9.+_-]*$/.test(version);
    if (input.coder) {
      return [{
        package: name, version, kind,
        ...(resolved ? describeCoderArtifact(input, paths, kind, match[2], version) : { root: null, installed: false }),
      }];
    }
    const basename = kind === 'tool' && match[2].startsWith('idf_') ? 'esp32-arduino-libs' : match[2];
    const root = resolved ? paths.join(input.appDataPath, kind === 'tool' ? 'tools' : kind,
      `${basename}${kind === 'sdk' ? '_' : '@'}${version}`) : null;
    return [{ package: name, version, kind, root, installed: !!root && paths.exists(root) }];
  });
  const sketch = input.coder ? null : paths.join(input.project, '.temp', 'sketch', 'sketch.ino');
  const macros = input.packageJson['macros'] ?? input.packageJson['MACROS'] ?? input.packageJson['projectConfig']?.macros ?? [];
  const targetCompilePath = paths.join(input.project, input.coder ? 'sketch' : '.temp', 'target-compile.json');
  const backend = input.backend ?? 'local';
  const cloud = input.coder && backend === 'cloud';
  return {
    version: 1,
    source: 'effective-board-dependencies',
    ...(input.coder ? { backend } : {}),
    status: !cloud && artifacts.some(item => item.kind === 'sdk' && item.installed) ? 'available' : 'unavailable',
    boardModule: input.boardModule,
    core: input.board['core'] ?? null,
    target: /(?:^|\s)(?:-b|--board)\s+(\S+)/.exec(input.board['compilerParam'] ?? '')?.[1] ?? null,
    artifacts,
    searchRoots: cloud ? [] : [...new Set(artifacts.filter(item => item.installed && item.kind !== 'compiler').map(item => item.root!))],
    macros,
    generatedSketch: sketch ? { path: sketch, exists: paths.exists(sketch), readOnly: true } : null,
    targetCompileContext: {
      path: targetCompilePath,
      ...(input.coder ? { exists: paths.isFile?.(targetCompilePath) ?? paths.exists(targetCompilePath) } : {}),
      readOnly: true,
      note: 'Produced by project_build preprocessing. The C++ test template verifies configuration hashes before use; do not hand-copy compiler flags.',
    },
    note: cloud
      ? 'Cloud compilation does not use the SDK installed on this host. The listed artifacts describe local packages only.'
      : 'Paths describe the current build selection, not API compatibility or successful compilation. Search only the relevant installed roots for public headers/examples. Missing artifacts require dependency repair; do not guess another SDK version.',
  };
}
