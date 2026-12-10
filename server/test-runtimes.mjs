// Unit tests for multi-runtime path mapping and spawn command builders.
//   node server/test-runtimes.mjs
import assert from 'node:assert/strict';
import {
  parsePathMap,
  winToWslPath,
  mapHostToRemotePath,
  buildSpawnSpec,
  buildCliCandidates,
} from './agy-opencode-bridge.mjs';

// 1. parsePathMap
assert.deepEqual(parsePathMap('/mnt/data/projects=/workspace'), {
  host: '/mnt/data/projects',
  remote: '/workspace',
});
assert.deepEqual(parsePathMap('/mnt/data/projects:/workspace'), {
  host: '/mnt/data/projects',
  remote: '/workspace',
});
assert.deepEqual(parsePathMap('D:\\Work\\Repos=/workspace'), {
  host: 'D:\\Work\\Repos',
  remote: '/workspace',
});
assert.equal(parsePathMap(''), null);

// 2. winToWslPath
assert.equal(winToWslPath('D:\\Projects\\my-app'), '/mnt/d/Projects/my-app');
assert.equal(winToWslPath('c:/Users/dev/repo'), '/mnt/c/Users/dev/repo');
assert.equal(winToWslPath('/already/posix'), '/already/posix');

// 3. mapHostToRemotePath
const linuxMap = parsePathMap('/mnt/data/projects=/workspace');
assert.equal(mapHostToRemotePath('/mnt/data/projects', { pathMap: linuxMap, runtime: 'docker' }), '/workspace');
assert.equal(mapHostToRemotePath('/mnt/data/projects/app1', { pathMap: linuxMap, runtime: 'docker' }), '/workspace/app1');
assert.equal(mapHostToRemotePath('/other/dir', { pathMap: linuxMap, runtime: 'docker' }), '/other/dir');

const winMap = parsePathMap('D:\\Projects=/workspace');
assert.equal(mapHostToRemotePath('d:\\projects\\demo', { pathMap: winMap, runtime: 'docker' }), '/workspace/demo');
assert.equal(mapHostToRemotePath('E:\\Repo\\sub', { pathMap: null, runtime: 'wsl' }), '/mnt/e/Repo/sub');

// 4. buildSpawnSpec - docker
const dockerSpec = buildSpawnSpec(['run', '--format', 'json', '--', 'hi'], '/mnt/data/projects/app1', {
  runtime: 'docker',
  dockerContainer: 'opencode-worker-ctr',
  dockerBin: 'docker',
  cli: 'opencode',
  pathMap: linuxMap,
});
assert.equal(dockerSpec.cmd, 'docker');
assert.deepEqual(dockerSpec.args, [
  'exec', '-w', '/workspace/app1', 'opencode-worker-ctr', 'opencode',
  'run', '--format', 'json', '--', 'hi',
]);
assert.equal(dockerSpec.spawnCwd, undefined);

// 5. buildSpawnSpec - wsl
const wslSpec = buildSpawnSpec(['run', '--', 'hi'], 'D:\\Repo\\app', {
  runtime: 'wsl',
  wslDistro: 'Ubuntu-24.04',
  cli: 'opencode',
  pathMap: null,
});
assert.equal(wslSpec.cmd, 'wsl.exe');
assert.deepEqual(wslSpec.args, [
  '-d', 'Ubuntu-24.04', '--cd', '/mnt/d/Repo/app', '--', 'opencode', 'run', '--', 'hi',
]);

// 6. buildSpawnSpec - local
const localSpec = buildSpawnSpec(['run', '--', 'hi'], '/tmp/repo', {
  runtime: 'local',
  cli: '/usr/local/bin/opencode',
});
assert.equal(localSpec.cmd, '/usr/local/bin/opencode');
assert.equal(localSpec.spawnCwd, '/tmp/repo');

// 7. buildCliCandidates - Windows desktop resources fallback & priority
const winCandidates = buildCliCandidates({
  platform: 'win32',
  home: 'C:\\Users\\Alice',
  env: { LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' },
  desktopCli: null,
});
assert.ok(
  winCandidates.some((p) => p.endsWith('Programs\\ai.opencode.desktop\\resources\\opencode-cli.exe') || p.endsWith('Programs/ai.opencode.desktop/resources/opencode-cli.exe')),
  'includes Windows OpenCode Desktop resources/opencode-cli.exe fallback',
);
assert.equal(winCandidates[winCandidates.length - 1], 'opencode');

const explicitCandidates = buildCliCandidates({
  platform: 'win32',
  home: 'C:\\Users\\Alice',
  env: {
    OPENCODE_CLI: 'D:\\Tools\\opencode-cli.exe',
    LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
  },
  desktopCli: 'C:\\Users\\Alice\\AppData\\Roaming\\ai.opencode.desktop\\cli\\1.0\\opencode-cli.exe',
});
assert.equal(explicitCandidates[0], 'D:\\Tools\\opencode-cli.exe');

console.log('PASS  all runtime unit tests passed');
