'use strict';

/*
 * The language path: what plan and the engine say to a person goes through
 * the words they are handed, and the command line, which never hands any
 * over, keeps its English.
 *
 *   node test/words.test.cjs
 *
 * The window hands over the kit's words (plan.useWords(Kit)), and so does
 * main; a stand-in here wraps every sentence in brackets, so a sentence that
 * missed the hook shows up bare. The command line is spawned, because what
 * matters there is the bytes it prints, and it is a separate process with
 * plan's own English.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const plan = require('../src/plan.js');
const engine = require('../src/engine.cjs');

const CLI = path.join(__dirname, '..', 'src', 'cli.cjs');

// Filled the way the kit fills a sentence, then wrapped.
const fill = (text, vars) => String(text).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m));
const bracketed = {
  t: (source, vars) => `[${fill(source, vars)}]`,
  tn: (n, one, other, vars = {}) => `[${fill(n === 1 ? one : other, { n, ...vars })}]`,
};

// Two clips, the second slid in for longer than either can give, at a speed
// far from normal, with sound on one side only, at two frame rates.
const PROJECT = {
  clips: [
    { src: '/clips/one.mp4', in: 0, out: 0.4, speed: 1, transition: 'cut' },
    { src: '/clips/two.mp4', in: 0, out: 0.4, speed: 0.2, transition: 'slide', transitionDuration: 2 },
  ],
  format: 'source',
};
const MEASURED = { clips: [{ duration: 3, fps: 25 }, { duration: 3, fps: 60, channelFix: 'left' }] };
const messages = () => plan.validate(PROJECT, MEASURED).map((p) => p.message);

test('until words are handed over, plan says its English', () => {
  assert.deepEqual(messages(), [
    'Clip 2 is set to 0.2x, far enough from normal that the sound will be strange.',
    'The slide into clip 2 is longer than the clips it joins, so it will be shortened to 0.20s.',
    'The audio on two.mp4 is only on one channel. Just Sound can fix that.',
    'These clips run at different frame rates (25 up to 60), so some will be resampled to match.',
  ]);
  assert.equal(plan.validate({ clips: [] })[0].message, 'There is nothing on the timeline yet.');
  const fade = { clips: [PROJECT.clips[0], { ...PROJECT.clips[1], speed: 1, transition: 'fade' }] };
  assert.equal(plan.validate(fade, { clips: [] })[0].message,
    'The fade into clip 2 is longer than the clips it joins, so it will be shortened to 0.20s.');
});

test('plan and the engine say what reaches the window through the words handed over', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justcut-words-'));
  try {
    plan.useWords(bracketed);
    assert.deepEqual(messages(), [
      '[Clip 2 is set to 0.2x, far enough from normal that the sound will be strange.]',
      '[The slide into clip 2 is longer than the clips it joins, so it will be shortened to 0.20s.]',
      '[The audio on two.mp4 is only on one channel. Just Sound can fix that.]',
      '[These clips run at different frame rates (25 up to 60), so some will be resampled to match.]',
    ]);
    const odd = { clips: [{ src: '', in: 2, out: 1, speed: 99, transition: 'wipe' }], format: 'round' };
    for (const message of plan.validate(odd).map((p) => p.message)) assert.match(message, /^\[.*\]$/, message);

    // the engine: refusals before anything runs
    assert.throws(() => engine.buildRender({ clips: [] }, { clips: [] }), /^Error: \[There is nothing on the timeline yet\]$/);
    await assert.rejects(engine.render('ffmpeg-not-needed', PROJECT, MEASURED, {}), /^Error: \[Nowhere to save to\]$/);
    const fine = { clips: [{ src: path.join(dir, 'a.mp4'), in: 0, out: 1, speed: 1, transition: 'cut' }], format: 'source' };
    await assert.rejects(engine.render('ffmpeg-not-needed', fine, { clips: [{ duration: 1 }] }, { out: path.join(dir, 'CON.mp4') }),
      /^Error: \[CON\.mp4 is a name Windows keeps for a device, so nothing would be saved\. Choose another name\.\]$/);
    await assert.rejects(engine.render('ffmpeg-not-needed', fine, { clips: [{ duration: 1 }] }, { out: fine.clips[0].src }),
      /^Error: \[That would write over one of your own clips\]$/);
  } finally {
    plan.useWords(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handing over nothing goes back to English', () => {
  plan.useWords(bracketed);
  plan.useWords(null);
  assert.equal(plan.words().t('Exporting'), 'Exporting');
  assert.equal(plan.words().tn(2, '{n} clip', '{n} clips'), '2 clips');
  assert.equal(messages()[0], 'Clip 2 is set to 0.2x, far enough from normal that the sound will be strange.');
});

test('the command line still prints plain English', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justcut-words-'));
  try {
    const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: dir, encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^Just Cut \d/);
    assert.doesNotMatch(help.stdout, /\[[A-Z][a-z]+ [a-z]/);

    // A bad edit is refused in plan's words: English, not bracketed.
    const job = path.join(dir, 'job.json');
    fs.writeFileSync(job, JSON.stringify({ clips: [{ src: 'gone.mp4', in: 0, out: 1 }], format: 'round' }));
    const refused = spawnSync(process.execPath, [CLI, '--job', job, '--dry-run'], { cwd: dir, encoding: 'utf8' });
    assert.notEqual(refused.status, 0);
    assert.doesNotMatch(refused.stdout + refused.stderr, /^\[/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
