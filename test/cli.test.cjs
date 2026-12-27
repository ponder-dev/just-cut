'use strict';

/*
 * The command line, end to end.
 *
 *   node test/cli.test.cjs
 *
 * Runs the real script as a subprocess, the way someone in a terminal would,
 * rather than calling into it, so the exit codes and the two output streams
 * are the things being checked. Tests that need real footage make it with
 * ffmpeg and skip themselves if there is none, bundled or on PATH.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLI = path.join(__dirname, '..', 'src', 'cli.cjs');
const binaries = require('../src/kit/binaries.cjs');
const LOOKUP = { root: path.join(__dirname, '..'), allowPath: true };

let FFMPEG = null;
try { FFMPEG = binaries.binary('ffmpeg', LOOKUP); } catch (err) { FFMPEG = null; }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justcut-cli-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

function makeClip(name, seconds = 6) {
  const out = path.join(dir, name);
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=640x360:rate=25`,
    '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', String(seconds), '-c:v', 'libx264', '-preset', 'ultrafast',
    '-c:a', 'aac', '-pix_fmt', 'yuv420p', out]);
  return out;
}

const run = (args, opts = {}) =>
  execFileSync(process.execPath, [CLI, ...args],
    { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts });

// What is in the folder, so a test can prove nothing appeared or changed.
const snapshot = () => fs.readdirSync(dir).sort()
  .map((f) => `${f}:${fs.statSync(path.join(dir, f)).size}`).join('|');

/* --- help --------------------------------------------------------------- */

const FLAGS = [
  '--trim', '--speed', '--transition', '--format', '--pan',
  '-o, --output', '--job', '--lossless', '--json', '--progress', '--dry-run', '--quiet', '--describe',
  '-h, --help', '-V, --version',
];

test('--help exits 0 and explains every flag', () => {
  const out = run(['--help']);
  assert.match(out, /justcut <clip>/);
  for (const flag of FLAGS) {
    assert.ok(out.includes(flag), `--help never mentions ${flag}`);
  }
  // The one promise the tool makes has to survive edits to the help text.
  assert.match(out, /nothing is\s+uploaded/i);
});

test('--help says where sound is handled instead of pretending it is not', () => {
  const out = run(['--help']);

  // Just Cut cuts audio and stops there. The help has to name the tool that
  // takes it from here, because a person reading it for a loudness flag needs
  // an answer rather than a gap.
  assert.match(out, /Just Sound/);
  assert.match(out, /justsound/);
});

// Written as escapes rather than as the characters themselves, so a sweep for
// em dashes across the tree does not keep finding the test that forbids them.
const DASHES = /[\u2014\u2013]/;

test('--help uses no em dashes, which is a house rule', () => {
  assert.doesNotMatch(run(['--help']), DASHES, 'found an em or en dash in the help text');
});

test('-V prints a version and exits 0', () => {
  assert.match(run(['-V']), /^\d+\.\d+\.\d+/);
});

/* --- --describe --------------------------------------------------------- */

// Everything below treats the JSON as a contract rather than as output. A
// script that reads it is entitled to assume these things, and the moment one
// of them stops being true somebody's pipeline breaks quietly.

const described = () => JSON.parse(run(['--describe']));

test('--describe is valid JSON on stdout and exits 0, with no clips given', () => {
  const manifest = described();
  assert.equal(manifest.schema, 'ponderdev.cli-describe/1');
  assert.equal(manifest.command, 'justcut');
  assert.equal(manifest.version, require('../package.json').version);
  assert.equal(manifest.network, false);
  assert.ok(Array.isArray(manifest.options) && manifest.options.length > 5);
});

test('--describe needs no input file and touches nothing', () => {
  const before = snapshot();
  run(['--describe']);
  assert.equal(snapshot(), before, '--describe changed something on disk');
});

test('every flag --describe lists is a flag the parser really accepts', () => {
  // The failure this catches is a table that has drifted ahead of the parser,
  // which would have a script confidently sending a flag that is refused.
  for (const opt of described().options) {
    for (const flag of opt.flags) {
      const result = spawnSync(process.execPath, [CLI, flag, 'x'],
        { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
      assert.doesNotMatch(result.stderr || '', new RegExp(`Unknown option "\\${flag}"`),
        `--describe lists ${flag} but the parser does not know it`);
    }
  }
});

test('--describe and --help agree about which flags exist', () => {
  // Both are rendered from one table, so this is really asserting that the
  // table is still the only source. It is the check that stops the two from
  // ever telling a person and a script different things.
  const help = run(['--help']);
  const manifest = described();
  for (const opt of manifest.options) {
    for (const flag of opt.flags) {
      assert.ok(help.includes(flag), `--describe lists ${flag} and --help does not`);
    }
  }
  const known = new Set(manifest.options.flatMap((o) => o.flags));
  for (const flag of help.match(/(?<![\w-])--[a-z][a-z-]+/g) || []) {
    assert.ok(known.has(flag), `--help names ${flag} and --describe does not`);
  }
});

test('the limits in --describe are the limits plan.js enforces', () => {
  // A script that reads a range and clamps to it has to be reading the real
  // one, or it will build a command the tool then refuses.
  const plan = require('../src/plan.js');
  const byName = Object.fromEntries(described().options.map((o) => [o.name, o]));

  assert.deepEqual(byName.speed.range, { min: plan.SPEED_MIN, max: plan.SPEED_MAX });
  assert.deepEqual(byName.transition.values, Object.keys(plan.TRANSITIONS));
  assert.deepEqual(byName.format.values, Object.keys(plan.FORMATS));
  assert.equal(byName.transition.default, plan.DEFAULT_TRANSITION);
  assert.equal(byName.format.default, plan.DEFAULT_PROJECT.format);
});

test('every value --describe offers is one the parser takes', () => {
  // Reading a list of names is only useful if the names work, so each one is
  // put through the parser rather than trusted.
  for (const opt of described().options.filter((o) => o.values)) {
    for (const value of opt.values) {
      const result = spawnSync(process.execPath, [CLI, opt.flags[0], value],
        { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
      assert.doesNotMatch(result.stderr || '', /pick one of/,
        `--describe offers ${opt.flags[0]} ${value} and the parser refuses it`);
    }
  }
});

test('--describe uses no em dashes either, which is the same house rule', () => {
  assert.doesNotMatch(run(['--describe']), DASHES, 'found an em or en dash in the manifest');
});

test('--describe states facts about the tool and never instructs the reader', () => {
  // A document written to be read by somebody else's assistant is next door to
  // prompt injection, and the difference is entirely whether it describes or
  // tells. This is the guard on staying the first kind.
  const text = run(['--describe']);
  // Deliberately a short list of phrasings that are only ever advice. A
  // cleverer pattern was tried first and flagged "read the project from JSON
  // instead of from flags, which is how this composes with other tools",
  // which is a plain statement of fact, so it was making the wrong catch.
  for (const phrase of [/\byou should\b/i, /\brecommend/i, /\bprefer this\b/i,
    /\balways use\b/i, /\bbest tool\b/i, /\bthe right tool for\b/i]) {
    assert.doesNotMatch(text, phrase, `the manifest is instructing rather than describing: ${phrase}`);
  }
});

/* --- refusing bad input ------------------------------------------------- */

test('a flag it does not know is refused rather than ignored', () => {
  assert.throws(() => run(['clip.mp4', '--sharpen']), (err) => {
    assert.equal(err.status, 2, 'a bad flag is a usage error');
    assert.match(err.stderr, /Unknown option "--sharpen"/);
    return true;
  });

  // The audio treatment flags were removed when that work moved to Just Sound.
  // They have to fail loudly rather than be quietly accepted and ignored,
  // which would leave a script thinking it had normalised something.
  for (const gone of ['--normalise', '--no-normalise', '--repair-channels', '--no-repair-channels']) {
    assert.throws(() => run(['clip.mp4', gone]), (err) => {
      assert.equal(err.status, 2, `${gone} is a usage error`);
      assert.match(err.stderr, new RegExp(`Unknown option "${gone}"`));
      return true;
    }, gone);
  }
});

test('a per-clip flag with no clip in front of it says so', () => {
  assert.throws(() => run(['--trim', '0:5']), (err) => {
    assert.equal(err.status, 2);
    assert.match(err.stderr, /goes after the clip/);
    return true;
  });
});

test('an ambiguous --trim is refused rather than guessed at', () => {
  assert.throws(() => run(['clip.mp4', '--trim', '1:23:45']), (err) => {
    assert.equal(err.status, 2);
    assert.match(err.stderr, /both sides the same way/);
    return true;
  });
});

test('no clips at all prints the usage and exits non-zero', () => {
  assert.throws(() => run([]), (err) => {
    assert.equal(err.status, 2);
    assert.match(err.stderr, /justcut <clip>/);
    return true;
  });
});

/* --- never writing over anything ---------------------------------------- */

test('it refuses to write over one of its own inputs, and writes nothing', () => {
  if (!FFMPEG) return;
  const src = makeClip('input.mp4');
  const before = fs.readFileSync(src);
  const files = snapshot();

  assert.throws(() => run([src, '-o', src]), (err) => {
    assert.equal(err.status, 2, 'overwriting an input is refused before anything starts');
    assert.match(err.stderr, /Refusing to write over/);
    return true;
  });

  assert.equal(snapshot(), files, 'something was written during a refusal');
  assert.ok(before.equals(fs.readFileSync(src)), 'the input changed');
});

test('it refuses a name that is already taken, even by a stranger', () => {
  if (!FFMPEG) return;
  const src = makeClip('taken-in.mp4');
  const taken = path.join(dir, 'taken-out.mp4');
  fs.writeFileSync(taken, 'not really a video');
  const files = snapshot();

  assert.throws(() => run([src, '-o', taken]), (err) => {
    assert.equal(err.status, 2);
    assert.match(err.stderr, /already exists/);
    return true;
  });

  assert.equal(snapshot(), files, 'something was written during a refusal');
  assert.equal(fs.readFileSync(taken, 'utf8'), 'not really a video');
});

test('a Windows device name is refused as the output, on every platform', () => {
  if (!FFMPEG) return;
  const src = makeClip('device-in.mp4', 1);
  const files = snapshot();

  // Windows 11 writes con.mp4 and nul.mp4 as real files, older Windows writes
  // them to the device, and a script written on a Mac may run on either.
  for (const name of ['con', 'nul', 'CON.mp4', 'nul.mp4', 'Lpt1.mp4', 'com9.x.mp4', 'aux .mp4']) {
    assert.throws(() => run([src, '-o', path.join(dir, name)]), (err) => {
      assert.equal(err.status, 2, `-o ${name}`);
      assert.match(err.stderr, /is a name Windows keeps for a device, so nothing would be saved\. Choose another name\./, `-o ${name}`);
      assert.equal(err.stderr.trim().split('\n').length, 1, `-o ${name} said more than one line`);
      return true;
    });
  }
  assert.equal(snapshot(), files, 'something was written during a refusal');
});

/* --- clips that are not clips ------------------------------------------- */

test('a broken image or a still picture is named in one line, not raw ffmpeg', () => {
  if (!FFMPEG) return;
  const src = makeClip('picture-in.mp4', 1);
  // ffprobe reads this as a 0x0 JPEG, so it got past the probe and failed in
  // the export with "[out#0/mp4 @ ...] ... Conversion failed!".
  const broken = path.join(dir, 'broken.jpg');
  fs.writeFileSync(broken, 'not a jpeg!!\n');
  const still = path.join(dir, 'still.jpg');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240', '-frames:v', '1', still]);
  const files = snapshot();

  const cases = [
    [broken, /^broken\.jpg could not be read: /],
    [still, /^still\.jpg is a picture, not a video/],
  ];
  for (const [clip, message] of cases) {
    assert.throws(() => run([src, clip, '-o', path.join(dir, 'picture-out.mp4')]), (err) => {
      assert.equal(err.status, 1);
      assert.match(err.stderr, message);
      assert.equal(err.stderr.trim().split('\n').length, 1, err.stderr);
      assert.doesNotMatch(err.stderr, /Conversion failed|@ 0x/);
      return true;
    });
  }
  assert.equal(snapshot(), files, 'something was written during a refusal');
});

/* --- dry run ------------------------------------------------------------ */

test('--dry-run prints a timeline and a command, and runs nothing', () => {
  if (!FFMPEG) return;
  const one = makeClip('dry-one.mp4');
  const two = makeClip('dry-two.mp4');
  const out = path.join(dir, 'dry-out.mp4');
  const files = snapshot();

  const printed = run([one, '--trim', '0:2', two, '--trim', '1:3', '--speed', '2',
    '--transition', 'fade', '--format', 'vertical', '-o', out, '--dry-run']);

  assert.match(printed, /^Timeline$/m);
  assert.ok(printed.includes('dry-one.mp4'), 'the first clip is not in the timeline');
  assert.ok(printed.includes('dry-two.mp4'), 'the second clip is not in the timeline');
  assert.match(printed, /^Command$/m);
  assert.match(printed, /ffmpeg/, 'no ffmpeg command was printed');
  assert.ok(printed.includes(out), 'the output path is not shown');

  // 2 seconds, then 2 seconds at double speed, less the half second the fade
  // overlaps them by, because a transition takes time from both sides at once.
  assert.match(printed, /2\.500s in total/);
  assert.ok(printed.includes('0:01.500'), 'the second clip should start inside the first');

  assert.equal(snapshot(), files, '--dry-run wrote something');
  assert.equal(fs.existsSync(out), false, '--dry-run created the output file');
});

test('a cut costs no time, and a fade costs half a second of it', () => {
  if (!FFMPEG) return;
  const one = makeClip('join-one.mp4');
  const two = makeClip('join-two.mp4');
  const args = (join) => [one, '--trim', '0:2', two, '--trim', '0:2',
    '--transition', join, '-o', path.join(dir, `join-${join}.mp4`), '--dry-run'];

  assert.match(run(args('cut')), /4\.000s in total/);
  assert.match(run(args('fade')), /3\.500s in total/);
});

/* --- sound is measured, said, and left alone ---------------------------- */

// A clip with the mic wired to the left and nothing at all on the right, which
// is what a lot of cameras produce. astats reports a channel like that as
// "-inf" rather than as a number, so this is also the case a reader has to
// actually match rather than one it can treat as exotic.
function makeOneSidedClip(name, seconds = 3) {
  const out = path.join(dir, name);
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=440,pan=stereo|c0=c0|c1=0*c0',
    '-t', String(seconds), '-c:v', 'libx264', '-preset', 'ultrafast',
    '-c:a', 'aac', '-pix_fmt', 'yuv420p', out]);
  return out;
}

// The RMS of each side of a finished file, so a test can prove the export was
// left as it was rather than quietly repaired.
function channelLevels(file) {
  // astats writes to stderr on a run that succeeds, which is why this is
  // spawnSync rather than execFileSync: the latter only hands back stdout.
  const done = spawnSync(FFMPEG, ['-hide_banner', '-i', file, '-af',
    'channelsplit=channel_layout=stereo[l][r];[l]astats=metadata=1:reset=0[la];' +
    '[r]astats=metadata=1:reset=0[ra];[la][ra]amix', '-f', 'null', '-'],
    { encoding: 'utf8' });
  const text = String(done.stderr || '');
  const levels = {};
  for (const line of text.split('\n')) {
    const m = line.match(/Parsed_astats_(\d+)[^\]]*\]\s*RMS level dB:\s*(-?inf|-?[0-9.]+)/);
    if (m && levels[m[1]] === undefined) levels[m[1]] = m[2].endsWith('inf') ? -120 : Number(m[2]);
  }
  return { left: levels['1'], right: levels['2'] };
}

test('a one sided clip is named on stderr, and names the tool that fixes it', () => {
  if (!FFMPEG) return;
  const src = makeOneSidedClip('warned.mp4');
  const out = path.join(dir, 'warned-out.mp4');

  // --dry-run, because the warning is worked out from the probe and is said
  // before anything is spawned to write with, so this costs no encode.
  const child = spawnSync(process.execPath, [CLI, src, '--trim', '0:2', '-o', out, '--dry-run'],
    { encoding: 'utf8' });

  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stderr, /warned\.mp4/);
  assert.match(child.stderr, /only on one channel/i);
  assert.match(child.stderr, /Just Sound/);

  // A warning rather than an error, so it is said and then got on with.
  assert.match(child.stdout, /^Timeline$/m);
});

test('a one sided clip is exported exactly as one sided as it arrived',
  { timeout: 300000 }, () => {
    if (!FFMPEG) return;
    const src = makeOneSidedClip('one-sided.mp4');
    const out = path.join(dir, 'one-sided-out.mp4');

    assert.equal(run([src, '--trim', '0:2', '-o', out, '--quiet']).trim(), out);

    const before = channelLevels(src);
    const after = channelLevels(out);

    // Just Cut used to promote the live channel to both sides here. It must
    // not any more: repairing a recording is changing how it sounds, and the
    // whole point of the warning above is that the file is handed on intact
    // for Just Sound to deal with.
    assert.ok(before.left - before.right > 12, 'the fixture is not actually one sided');
    assert.ok(after.left - after.right > 12, 'the export was repaired, which it must not be');
  });

/* --- the job file ------------------------------------------------------- */

test('--job round-trips a project, describing the same edit as the flags', () => {
  if (!FFMPEG) return;
  const one = makeClip('json-one.mp4');
  const two = makeClip('json-two.mp4');
  const out = path.join(dir, 'json-out.mp4');

  const project = {
    clips: [
      { src: one, in: 0, out: 2, speed: 1, transition: 'cut' },
      { src: two, in: 1, out: 3, speed: 2, transition: 'fade' },
    ],
    format: 'vertical',
    pan: { x: 0.5, y: 0.5 },
  };
  const file = path.join(dir, 'project.json');
  fs.writeFileSync(file, JSON.stringify(project, null, 2));

  const fromJson = run(['--job', file, '-o', out, '--dry-run']);
  const fromFlags = run([one, '--trim', '0:2', two, '--trim', '1:3', '--speed', '2',
    '--transition', 'fade', '--format', 'vertical', '-o', out, '--dry-run']);
  assert.equal(fromJson, fromFlags, 'the same edit described two ways came out different');

  // And the same project arriving on stdin, which is how it composes.
  const piped = run(['--job', '-', '-o', out, '--dry-run'], { input: JSON.stringify(project) });
  assert.equal(piped, fromJson);
});

test('flags given alongside --job win, so a saved project can be re-aimed', () => {
  if (!FFMPEG) return;
  const src = makeClip('aim.mp4');
  const file = path.join(dir, 'aim.json');
  fs.writeFileSync(file, JSON.stringify({
    clips: [{ src, in: 0, out: 2, speed: 1, transition: 'cut' }],
    format: 'source', pan: { x: 0.5, y: 0.5 },
  }));

  const printed = run(['--job', file, '--format', 'square',
    '-o', path.join(dir, 'aim-out.mp4'), '--dry-run']);
  assert.match(printed, /square format/);
});

test('clips as arguments and clips in a job file are not mixed', () => {
  assert.throws(() => run(['a.mp4', '--job', 'p.json']), (err) => {
    assert.equal(err.status, 2);
    assert.match(err.stderr, /not both/);
    return true;
  });
});

/* --- the real thing ----------------------------------------------------- */

test('with no -o it writes beside the first clip, never onto it', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const src = makeClip('beside.mp4');
  const before = fs.readFileSync(src);

  const written = run([src, '--trim', '0:2', '--quiet']).trim();

  assert.equal(path.dirname(written), dir, 'it landed somewhere other than beside the clip');
  assert.notEqual(written.toLowerCase(), src.toLowerCase(), 'it wrote onto the clip');
  assert.ok(fs.existsSync(written) && fs.statSync(written).size > 0, 'nothing was written');
  assert.ok(before.equals(fs.readFileSync(src)), 'the clip changed');
});

test('it actually exports, and leaves both clips untouched', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const one = makeClip('real-one.mp4');
  const two = makeClip('real-two.mp4');
  const out = path.join(dir, 'real-out.mp4');
  const before = [fs.readFileSync(one), fs.readFileSync(two)];

  const printed = run([one, '--trim', '0:2', two, '--trim', '0:2', '-o', out, '--quiet']);

  assert.equal(printed.trim(), out, 'stdout should carry the path and nothing else');
  assert.ok(fs.existsSync(out) && fs.statSync(out).size > 0, 'nothing was exported');
  assert.ok(before[0].equals(fs.readFileSync(one)), 'the first clip changed');
  assert.ok(before[1].equals(fs.readFileSync(two)), 'the second clip changed');
});

test('a fade after a cut exports, which needs the joins to agree on a timebase', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const one = makeClip('join-one.mp4', 3);
  const two = makeClip('join-two.mp4', 3);
  const three = makeClip('join-three.mp4', 3);
  const out = path.join(dir, 'join-out.mp4');

  // concat hands on a different timebase from a clip's own, and xfade refuses
  // two inputs that disagree, so cut-then-fade once wrote nothing at all.
  run([one, two, three, '--transition', 'fade', '-o', out, '--quiet']);

  assert.ok(fs.existsSync(out) && fs.statSync(out).size > 0, 'nothing was exported');
});

test('a folder named as a clip means its videos, in the intake order, with options applied to each', () => {
  if (!FFMPEG) return;
  const folder = path.join(dir, 'Holiday');
  fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
  for (const f of ['clip 10.mp4', 'clip 2.mp4', 'sub/clip 3.mp4']) {
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10',
      '-t', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(folder, f)]);
  }
  fs.writeFileSync(path.join(folder, 'notes.txt'), 'x');
  fs.writeFileSync(path.join(folder, '.hidden.mp4'), 'x');
  const out = path.join(dir, 'folder-out.mp4');
  const r = JSON.parse(run([folder, '--trim', '0:1', '-o', out, '--dry-run', '--json']).trim().split('\n')[0]);
  const names = r.inputs.map((p) => path.relative(folder, p));
  assert.deepEqual(names, ['clip 2.mp4', 'clip 10.mp4', path.join('sub', 'clip 3.mp4')].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })));
  assert.equal(r.duration, 3, 'a trim after the folder applies to each clip');

  const empty = path.join(dir, 'Nothing here');
  fs.mkdirSync(empty);
  const bad = spawnSync(process.execPath, [CLI, empty, '-o', out, '--dry-run'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /No videos found in/);
});

/* --- faults that were in a released version ------------------------------ */

const FFPROBE = (() => { try { return binaries.binary('ffprobe', LOOKUP); } catch (err) { return null; } })();
const media = (args) => execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { cwd: dir });
const probed = (file) => JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { encoding: 'utf8' }));
const cli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: dir });
function cut(args) {
  const r = cli(args);
  assert.equal(r.status, 0, r.stderr);
  return r;
}

// How bright each picture is, and when it is shown.
function pictures(file) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-nostdin', '-i', file, '-an', '-vf', 'signalstats,metadata=print', '-fps_mode', 'passthrough', '-f', 'null', '-'],
    { encoding: 'utf8', cwd: dir, maxBuffer: 1 << 26 });
  const at = [...r.stderr.matchAll(/pts_time:(-?[\d.]+)/g)].map((m) => Number(m[1]));
  return [...r.stderr.matchAll(/YAVG=([\d.]+)/g)].map((m, i) => ({ at: at[i], luma: Number(m[1]) }));
}
const flashAt = (file) => pictures(file).find((p) => p.luma > 200)?.at;
function beepAt(file) {
  const raw = execFileSync(FFMPEG, ['-v', 'error', '-nostdin', '-i', file, '-vn', '-ac', '1', '-af', 'aresample=48000:async=1:first_pts=0', '-f', 's16le', '-'], { cwd: dir, maxBuffer: 1 << 26 });
  for (let i = 0; i < raw.length; i += 2) if (Math.abs(raw.readInt16LE(i)) > 1500) return i / 2 / 48000;
  return null;
}
const near = (got, want, what) => assert.ok(got !== undefined && got !== null && Math.abs(got - want) < 0.07, `${what}: ${got}, wanted ${want}`);

// Black with a flash and a beep at the same moment.
const flashAndBeep = (at, seconds) => [
  '-f', 'lavfi', '-i', `color=black:s=160x120:r=30:d=${seconds},drawbox=color=white:t=fill:enable='between(t,${at},${at + 0.1})'`,
  '-f', 'lavfi', '-i', `aevalsrc='if(between(t,${at},${at + 0.1}),sin(2*PI*1000*t),0)':s=48000:d=${seconds}`,
];
const ENCODE = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'];
const plain = (name, seconds, sound = seconds) => media(['-f', 'lavfi', '-i', `color=blue:s=160x120:r=30:d=${seconds}`,
  '-f', 'lavfi', '-i', `sine=frequency=440:r=48000:d=${sound}`, ...ENCODE, name]);

test('sound or picture that starts late stays where it was against the other', () => {
  if (!FFMPEG || !FFPROBE) return;
  media([...flashAndBeep(3, 8), ...ENCODE, 'sync.mp4']);
  media(['-i', 'sync.mp4', '-af', 'atrim=1:8,asetpts=PTS-STARTPTS', 'later.wav']);
  media(['-i', 'sync.mp4', '-itsoffset', '1', '-i', 'later.wav', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', 'late-sound.mp4']);
  media(['-i', 'sync.mp4', '-ss', '1', '-an', ...ENCODE, 'rest.mp4']);
  media(['-itsoffset', '1', '-i', 'rest.mp4', '-i', 'sync.mp4', '-map', '0:v', '-map', '1:a', '-c', 'copy', 'late-picture.mp4']);
  for (const name of ['late-sound', 'late-picture']) {
    cut([`${name}.mp4`, '-o', `${name}-out.mp4`]);
    near(flashAt(`${name}-out.mp4`), 3, `${name}: flash`);
    near(beepAt(`${name}-out.mp4`), 3, `${name}: beep`);
  }
});

test('a trim while the screen stands still keeps the picture with the sound', () => {
  if (!FFMPEG || !FFPROBE) return;
  media([...flashAndBeep(8, 10), '-vf', "select='lt(t,2)+gte(t,7)'", '-fps_mode', 'vfr', ...ENCODE, 'still-trim.mp4']);
  cut(['still-trim.mp4', '--trim', '4:9.5', '-o', 'still-trim-out.mp4']);
  near(flashAt('still-trim-out.mp4'), 4, 'flash');
  near(beepAt('still-trim-out.mp4'), 4, 'beep');
});

test('a mostly still recording is exported at its own rate, not its average', () => {
  if (!FFMPEG || !FFPROBE) return;
  media(['-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=30:d=8', '-f', 'lavfi', '-i', 'sine=d=8',
    '-vf', "select='lt(t,2)+gte(t,7)'", '-fps_mode', 'vfr', ...ENCODE, '-shortest', 'uneven.mp4']);
  cut(['uneven.mp4', '-o', 'uneven-out.mp4']);
  const v = probed(path.join(dir, 'uneven-out.mp4')).streams[0];
  assert.equal(v.r_frame_rate, '30/1');
  assert.ok(Math.abs(Number(v.nb_frames) - 240) <= 1, `${v.nb_frames} pictures`);
});

test('HDR is converted to ordinary video, and it says so', (t) => {
  if (!FFMPEG || !FFPROBE) return;
  if (!/ zscale /.test(execFileSync(FFMPEG, ['-hide_banner', '-filters'], { encoding: 'utf8' }))) return t.skip('this ffmpeg cannot convert HDR');
  media(['-f', 'lavfi', '-i', 'color=0x808080:s=160x120:r=30:d=1,format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc',
    '-c:v', 'libx264', '-preset', 'ultrafast', 'hlg.mp4']);
  plain('sdr.mp4', 1);
  const r = cut(['hlg.mp4', 'sdr.mp4', '-o', 'hdr-out.mp4']);
  assert.match(r.stderr, /This is HDR video\. It is converted to ordinary video\./);
  assert.equal(probed(path.join(dir, 'hdr-out.mp4')).streams[0].color_transfer, 'bt709');
  const [before, after] = [pictures('hlg.mp4')[0].luma / 4, pictures('hdr-out.mp4')[0].luma];
  assert.ok(Math.abs(before - after) > 10, `the HDR picture came out as it went in: ${before}, ${after}`);
});

test('a fade or slide after a clip whose sound outlasts its picture keeps the next picture', () => {
  if (!FFMPEG || !FFPROBE) return;
  for (const ext of ['mp4', 'ts', 'mts']) plain(`long.${ext}`, 3, 5);
  plain('next.mp4', 4);
  for (const ext of ['mp4', 'ts', 'mts']) {
    for (const join of ['fade', 'slide']) {
      const out = `held-${ext}-${join}.mp4`;
      cut([`long.${ext}`, 'next.mp4', '--transition', join, '-o', out]);
      const v = probed(path.join(dir, out)).streams[0];
      assert.ok(Number(v.duration) > 8.2, `${ext} ${join}: only ${v.duration}s of picture`);
    }
  }
  cut(['long.mp4', 'next.mp4', 'next.mp4', '--trim', '0:2', '--transition', 'fade', '-o', 'held-chain.mp4']);
  assert.ok(Number(probed(path.join(dir, 'held-chain.mp4')).streams[0].duration) > 10.3);
});

test('a WebM with no length in its header, as a browser records it, can be cut', () => {
  if (!FFMPEG || !FFPROBE) return;
  // Written to a pipe, so ffmpeg cannot go back and state the length.
  for (const [name, sound] of [['rec.webm', ['-f', 'lavfi', '-i', 'sine=d=4', '-c:a', 'libopus']], ['silent.webm', []]]) {
    fs.writeFileSync(path.join(dir, name), execFileSync(FFMPEG, ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=30:d=4',
      ...sound, '-c:v', 'libvpx', '-f', 'webm', '-'], { maxBuffer: 1 << 26 }));
    assert.equal(probed(path.join(dir, name)).format.duration, undefined, 'the made file has a length after all');
    cut([name, '-o', `${name}.mp4`]);
    near(Number(probed(path.join(dir, `${name}.mp4`)).format.duration), 4, name);
  }
});

test('a join for the whole edit says nothing about the first clip', () => {
  if (!FFMPEG) return;
  const folder = path.join(dir, 'Pair');
  fs.mkdirSync(folder);
  plain(path.join('Pair', 'a.mp4'), 2);
  plain(path.join('Pair', 'b.mp4'), 2);
  const a = path.join('Pair', 'a.mp4');
  const b = path.join('Pair', 'b.mp4');
  for (const args of [['--transition', 'fade', a, b], ['--transition', 'fade', folder], [folder, '--transition', 'fade']]) {
    const r = cut([...args, '-o', 'note.mp4', '--dry-run', '--json']);
    const result = JSON.parse(r.stdout.split('\n')[0]);
    assert.deepEqual(result.notes, [], args.join(' '));
    assert.deepEqual(result.timeline.map((c) => c.transition), ['cut', 'fade'], args.join(' '));
  }
  // A join written onto the first clip itself is still answered.
  assert.match(cut([a, '--transition', 'fade', b, '-o', 'note.mp4', '--dry-run']).stderr, /first clip has nothing before it/);
});

test('a folder done once is not joined on top of its own result', () => {
  if (!FFMPEG) return;
  const folder = path.join(dir, 'Twice');
  fs.mkdirSync(folder);
  plain(path.join('Twice', 'a.mp4'), 2);
  plain(path.join('Twice', 'b.mp4'), 2);
  const clips = (args) => JSON.parse(cut([...args, '--dry-run', '--json']).stdout.split('\n')[0]).inputs.map((p) => path.basename(p));
  cut(['Twice']);
  fs.copyFileSync(path.join(folder, 'a-edit.mp4'), path.join(folder, 'a-edit 2.mp4'));
  assert.deepEqual(clips(['Twice']), ['a.mp4', 'b.mp4']);
  assert.deepEqual(clips([path.join('Twice', 'a-edit.mp4')]), ['a-edit.mp4'], 'a file named by hand is taken');
});

test('=false turns a switch off', () => {
  if (!FFMPEG || !FFPROBE) return;
  plain('switch.mp4', 1);
  cut(['switch.mp4', '--lossless=false', '-o', 'switch-lossy.mp4']);
  assert.equal(probed(path.join(dir, 'switch-lossy.mp4')).streams[1].codec_name, 'aac');
  cut(['switch.mp4', '--dry-run=false', '-o', 'switch-written.mp4']);
  assert.ok(fs.existsSync(path.join(dir, 'switch-written.mp4')), '--dry-run=false wrote nothing');
  assert.match(cut(['switch.mp4', '--json=true', '--dry-run']).stdout, /^\{"type":"result"/);
  assert.doesNotMatch(cut(['switch.mp4', '--json=false', '--dry-run']).stdout, /"type"/);
  assert.match(cli(['nothere.mp4', '--json=true']).stdout, /^\{"type":"error"/);
  assert.equal(cli(['switch.mp4', '--lossless=maybe']).status, 2);
});

test('a name with a colon, or one starting with a dash after --, is a file like any other', () => {
  if (!FFMPEG) return;
  plain('named.mp4', 1);
  fs.copyFileSync(path.join(dir, 'named.mp4'), path.join(dir, '-dash.mp4'));
  cut(['-o', 'dash-out.mp4', '--', '-dash.mp4']);
  if (process.platform === 'win32') return;   // a colon cannot be in a name there
  fs.copyFileSync(path.join(dir, 'named.mp4'), path.join(dir, 'take:2.mp4'));
  cut(['take:2.mp4', '-o', 'colon-out.mp4']);
});

test('a folder includes camcorder, recorder and phone videos, and no GIF', () => {
  if (!FFMPEG) return;
  const folder = path.join(dir, 'Kinds');
  fs.mkdirSync(folder);
  plain(path.join('Kinds', 'a.mp4'), 1);
  for (const name of ['b.ts', 'c.mts', 'd.3gp']) media(['-i', path.join('Kinds', 'a.mp4'), '-c', 'copy', path.join('Kinds', name)]);
  media(['-f', 'lavfi', '-i', 'testsrc=s=64x64:d=1', path.join('Kinds', 'e.gif')]);
  const result = JSON.parse(cut(['Kinds', '--dry-run', '--json']).stdout.split('\n')[0]);
  assert.deepEqual(result.inputs.map((p) => path.basename(p)), ['a.mp4', 'b.ts', 'c.mts', 'd.3gp']);
});

test('private details carried into the result are named in a note', () => {
  if (!FFMPEG || !FFPROBE) return;
  plain('bare.mp4', 1);
  media(['-i', 'bare.mp4', '-c', 'copy', '-metadata', 'title=Home', '-metadata', 'location=+40.7-074.0/',
    '-metadata', 'comment=kitchen', '-metadata', 'date=2026-01-02', 'meta.mp4']);
  const said = 'Kept from the original: location, title, date, comment.';
  assert.match(cut(['meta.mp4', '-o', 'meta-out.mp4']).stderr, new RegExp(`Note: ${said}`));
  const result = JSON.parse(cut(['meta.mp4', '-o', 'meta-json.mp4', '--json']).stdout.split('\n')[0]);
  assert.deepEqual(result.notes, [said]);
  assert.doesNotMatch(cut(['bare.mp4', '-o', 'bare-out.mp4']).stderr, /Kept from/);
});

test('a job file reads each value the way the option of the same name does', (t) => {
  if (!FFMPEG) return t.skip('no ffmpeg');
  makeClip('job-values.mp4', 3);
  const read = (project) => {
    const r = spawnSync(process.execPath, [CLI, '--job', '-', '--dry-run', '--json'],
      { encoding: 'utf8', cwd: dir, input: JSON.stringify({ clips: ['job-values.mp4'], ...project }) });
    return { code: r.status, line: JSON.parse(r.stdout.split('\n')[0]) };
  };
  const taken = read({
    format: 'Square', pan: '0.25, 1',
    clips: [{ src: 'job-values.mp4', in: '0:01', out: ' 2.5 ', speed: '1.5', transition: 'CUT' }],
  });
  assert.equal(taken.code, 0, taken.line.message);
  assert.equal(taken.line.format, 'square');
  assert.match(taken.line.command.join(' '), /\*0\.250':y='\(ih-oh\)\*1\.000'/);
  const [clip] = taken.line.timeline;
  assert.deepEqual([clip.in, clip.out, clip.speed, clip.transition], [1, 2.5, 1.5, 'cut']);

  const one = (fields) => ({ clips: [{ src: 'job-values.mp4', ...fields }] });
  for (const [field, project] of [
    ['format', { format: ' square ' }], ['format', { format: '' }], ['format', { format: ['square'] }],
    ['pan', { pan: { x: 'left' } }], ['pan', { pan: { x: 7 } }], ['pan', { pan: [0, 1] }], ['pan', { pan: '2,0' }],
    ['in', one({ in: 'soon' })], ['out', one({ out: '' })], ['speed', one({ speed: 'fast' })],
    ['transition', one({ transition: '' })], ['transition', one({ transition: ' fade' })],
    ['transitionDuration', one({ transitionDuration: 'long' })],
  ]) {
    const { code, line } = read(project);
    assert.equal(code, 2, `${JSON.stringify(project)} was taken`);
    assert.match(line.message, new RegExp(`"${field}"`), JSON.stringify(project));
  }
});

test('--help, --version and --describe may be written with =true or =false', () => {
  assert.match(run(['--help=true']), /justcut <clip>/);
  assert.match(run(['--version=yes']), /^\d+\.\d+\.\d+/);
  assert.equal(JSON.parse(run(['--describe=1'])).command, 'justcut');
  for (const off of ['--help=false', '--version=false', '--describe=off']) {
    const r = spawnSync(process.execPath, [CLI, off], { encoding: 'utf8' });
    assert.equal(r.status, 2, off);
    assert.match(r.stderr, /Nothing to cut/, off);
  }
  const r = spawnSync(process.execPath, [CLI, '--help=maybe'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--help is a switch/);
});

test('the result takes the dates of the first clip in the finished order', { timeout: 300000 }, (t) => {
  if (!FFMPEG) return t.skip('no ffmpeg');
  const old = makeClip('dated-old.mp4', 2);
  const later = makeClip('dated-later.mp4', 2);
  // Twice, older first, which is how a Mac gets a created time of its own.
  const date = (file, created, modified) => {
    fs.utimesSync(file, new Date(), new Date(created));
    fs.utimesSync(file, new Date(), new Date(modified));
  };
  date(old, '2021-03-04T10:00:00Z', '2022-05-06T11:00:00Z');
  date(later, '2023-01-01T00:00:00Z', '2023-01-01T00:00:00Z');
  const out = path.join(dir, 'dated-result.mp4');
  run([old, later, '-o', out, '--quiet']);
  const made = fs.statSync(out);
  assert.equal(made.mtime.toISOString(), '2022-05-06T11:00:00.000Z');
  if (process.platform === 'darwin') assert.equal(made.birthtime.toISOString(), '2021-03-04T10:00:00.000Z');
});

test('a folder that may not be written in is refused in words, before the encode',
  { skip: process.platform === 'win32' || process.getuid() === 0 }, (t) => {
    if (!FFMPEG) return t.skip('no ffmpeg');
    const clip = makeClip('for-locked.mp4', 1);
    const locked = path.join(dir, 'locked');
    fs.mkdirSync(locked);
    fs.chmodSync(locked, 0o555);
    try {
      const r = spawnSync(process.execPath, [CLI, clip, '-o', path.join(locked, 'out.mp4')], { encoding: 'utf8' });
      assert.equal(r.status, 2);
      assert.equal(r.stderr, `Just Cut is not allowed to save in ${locked}. Choose another place to save it.\n`);
    } finally { fs.chmodSync(locked, 0o755); }
  });

test('an unreadable video in a folder is left out and said, and the rest is cut', { timeout: 300000 }, (t) => {
  if (!FFMPEG) return t.skip('no ffmpeg');
  const folder = path.join(dir, 'one-bad');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'a-broken.mp4'), 'hello');
  fs.copyFileSync(makeClip('for-one-bad.mp4', 2), path.join(folder, 'b.mp4'));
  fs.copyFileSync(path.join(folder, 'b.mp4'), path.join(folder, 'c.mp4'));
  const go = (...args) => spawnSync(process.execPath, [CLI, ...args, '--json'], { encoding: 'utf8' });
  for (const extra of [['--dry-run'], []]) {
    const r = go(folder, '--trim', ':1', '--transition', 'fade', ...extra);
    assert.equal(r.status, 3, r.stderr);
    const [line, done] = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.match(line.notes.join('\n'), /^Left out: a-broken\.mp4 could not be read: /);
    assert.equal(line.notes.length, 1, JSON.stringify(line.notes));
    assert.match(r.stderr, /Note: Left out: a-broken\.mp4/);
    // The trim reaches both that are left, and the new first one starts on a cut.
    assert.equal(line.clips, 2);
    assert.equal(line.duration, 1.5);
    assert.equal(line.output, path.join(folder, 'b-edit.mp4'));
    assert.deepEqual([done.skipped, done.exit], [1, 3]);
  }
  // Named by itself it still stops the run, and so does a folder with nothing readable.
  assert.equal(go(path.join(folder, 'a-broken.mp4'), path.join(folder, 'b.mp4')).status, 1);
  const none = path.join(dir, 'all-bad');
  fs.mkdirSync(none);
  fs.writeFileSync(path.join(none, 'x.mp4'), 'hello');
  const r = go(none, path.join(folder, 'b.mp4'));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /not-a-video/);
});

test('a failed encode is the window\'s one sentence, with ffmpeg\'s lines on the JSON error only',
  { skip: process.platform === 'win32' }, (t) => {
    if (!FFMPEG) return t.skip('no ffmpeg');
    const clip = makeClip('for-full-disk.mp4', 1);
    // An ffmpeg that does all the measuring and then fails to write, as on a full disk.
    const shared = path.join(dir, 'failing-ffmpeg');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'ffmpeg'), `#!/bin/sh
for a in "$@"; do case "$a" in *.part.mp4)
  echo "[out#0/mp4 @ 0x1f] Error writing trailer: No space left on device" >&2
  echo "Conversion failed!" >&2
  exit 1;; esac; done
exec '${path.resolve(FFMPEG)}' "$@"
`, { mode: 0o755 });
    const env = { ...process.env, JUST_SHARED_FFMPEG: shared };
    const out = path.join(dir, 'full.mp4');
    const sentence = 'Just Cut could not finish full.mp4: error writing trailer: No space left on device. Try again, or choose another place to save it.';
    const r = spawnSync(process.execPath, [CLI, clip, '-o', out], { encoding: 'utf8', env });
    assert.equal(r.status, 1);
    assert.equal(r.stderr, `${sentence}\n`);
    const j = spawnSync(process.execPath, [CLI, clip, '-o', out, '--json'], { encoding: 'utf8', env });
    const line = JSON.parse(j.stdout.split('\n')[0]);
    assert.deepEqual([line.code, line.message], ['encode-failed', sentence]);
    assert.match(line.detail, /@ 0x1f\][^]*Conversion failed!/);
    assert.equal(j.stderr, `${sentence}\n`);
  });

test('a job file key it does not know is named, and the job still runs', (t) => {
  if (!FFMPEG) return t.skip('no ffmpeg');
  makeClip('keys.mp4', 2);
  const go = (job) => spawnSync(process.execPath, [CLI, '--job', '-', '--dry-run', '--json'],
    { encoding: 'utf8', cwd: dir, input: JSON.stringify(job) });
  const r = go({ clips: ['keys.mp4', { src: 'keys.mp4', sped: 2 }], transition: 'fade', pan: { x: 0.5, z: 1 } });
  assert.equal(r.status, 0, r.stderr);
  const wanted = ['--job: unknown key "transition", ignored.', '--job: "pan": unknown key "z", ignored.',
    '--job: clip 2: unknown key "sped", ignored.'];
  assert.deepEqual(JSON.parse(r.stdout.split('\n')[0]).notes, wanted);
  assert.equal(r.stderr, wanted.map((n) => `Note: ${n}\n`).join(''));
  // Its own shapes are not strangers: the --describe example, a --dry-run timeline, a clip as the window holds it.
  const example = JSON.parse(run(['--describe'])).jobFile.example;
  example.clips[0] = { ...example.clips[0], src: 'keys.mp4', out: 1, transitionDuration: 0.5 };
  const printed = JSON.parse(r.stdout.split('\n')[0]).timeline;
  const held = { src: 'keys.mp4', name: 'keys.mp4', in: 0, out: 1, speed: 1, transition: 'cut', duration: 2, w: 640, h: 360, fps: 25, hasAudio: true };
  for (const job of [example, { clips: printed }, { clips: [held], format: 'source', pan: { x: 0.5, y: 0.5 } }]) {
    const clean = go(job);
    assert.equal(clean.status, 0, clean.stdout);
    assert.doesNotMatch(clean.stderr, /unknown key/);
  }
});
