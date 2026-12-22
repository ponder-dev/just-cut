'use strict';

/*
 * Which ffmpeg the app and the command line use.
 *
 *   node test/binaries.test.cjs
 *
 * The Tool Belt keeps one ffmpeg for every tool and names its folder in
 * JUST_SHARED_FFMPEG, so that copy comes first. The desktop app never takes
 * one from the PATH.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EXE = process.platform === 'win32' ? '.exe' : '';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justcut-binaries-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

// The desktop side, loaded without Electron and without a window.
function desktop() {
  const nothing = () => {};
  const electron = {
    app: { isPackaged: false, getVersion: () => '0', on: nothing },
    ipcMain: { handle: nothing, on: nothing },
    protocol: { registerSchemesAsPrivileged: nothing },
    shell: {},
  };
  const load = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'electron' ? electron : load.call(this, request, ...rest);
  };
  process.env.JUST_TEST_NO_WINDOW = '1';
  try { return require('../src/main.cjs'); } finally { Module._load = load; }
}

test('the app takes the shared ffmpeg first', (t) => {
  const shared = path.join(dir, 'shared');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'ffmpeg' + EXE), '', { mode: 0o755 });
  process.env.JUST_SHARED_FFMPEG = shared;
  t.after(() => { delete process.env.JUST_SHARED_FFMPEG; });
  assert.equal(desktop().binary('ffmpeg'), path.join(shared, 'ffmpeg' + EXE));
});

test('the app never takes a program from the PATH', (t) => {
  const onPath = path.join(dir, 'on-path');
  fs.mkdirSync(onPath);
  fs.writeFileSync(path.join(onPath, 'just-only-on-path' + EXE), '', { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = onPath + path.delimiter + before;
  t.after(() => { process.env.PATH = before; });
  assert.throws(() => desktop().binary('just-only-on-path'), /not found in vendor\/ffmpeg/);
});

// The stand-ins are shell scripts, which Windows cannot run by these names.
test('the command line takes the shared ffmpeg first', { skip: process.platform === 'win32' }, () => {
  const shared = path.join(dir, 'cli-shared');
  const used = path.join(dir, 'used.txt');
  fs.mkdirSync(shared);
  for (const name of ['ffmpeg', 'ffprobe']) {
    fs.writeFileSync(path.join(shared, name), `#!/bin/sh\necho ${name} >> '${used}'\nexit 1\n`, { mode: 0o755 });
  }
  const clip = path.join(dir, 'clip.mp4');
  fs.writeFileSync(clip, 'not a video');
  spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.cjs'), clip, '-o', path.join(dir, 'out.mp4')], {
    env: { ...process.env, JUST_SHARED_FFMPEG: shared }, timeout: 60000,
  });
  assert.ok(fs.existsSync(used), 'the shared copy was never run');
  assert.match(fs.readFileSync(used, 'utf8'), /ffprobe/);
});
