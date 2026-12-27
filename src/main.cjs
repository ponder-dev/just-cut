'use strict';

/*
 * Just Cut: cut a video down and put the pieces in order.
 *
 * This file is only wiring. plan.js decides, engine.cjs does the ffmpeg work,
 * and neither of them knows anything about Electron, so both run from a plain
 * node script and the command line is a wrapper rather than a second app.
 *
 * Two rules hold throughout. The clips you pick are only ever read, and the
 * app never touches the network: no updater, no telemetry, no version check.
 * The only thing that can leave this machine is a browser being told to open
 * one of two fixed ponderdev.com addresses (the site, and the start screen's
 * "How it works"), each from its own handler that takes no arguments.
 */

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');

const path = require('node:path');

// The tool's own version, from its package.json. Not app.getVersion(): run by
// a test or a harness, Electron reports its own version instead.
const APP_VERSION = (() => {
  try { return require(path.join(__dirname, '..', 'package.json')).version; } catch (e) { return app.getVersion(); }
})();
const fs = require('node:fs');

const engine = require('./engine.cjs');
const plan = require('./plan.js');
// ffmpeg and ffprobe: the family's one lookup (kit-sync writes it).
const binaries = require('./kit/binaries.cjs');
// The family's folder intake, one copy for every tool (kit-sync writes it).
const { scan, VIDEO } = require('./kit/scan.cjs');
// The frame: a dark title bar of the app's own on Windows and Linux, the traffic lights on a Mac.
const { frame, dress, fitToScreen, openLicences } = require('./kit/window.cjs');
// The one scheme the page may read the clips through, and the wall around it.
const { chosenFiles } = require('./kit/chosen.cjs');

// The window's language on this side too, so a picker, the licences window's
// title and every message sent to the window say the same language as the
// page. The window tells it the language as it starts; until then it is
// English. plan and the engine say things through the same words, so the
// problems, refusals and errors arrive translated (the command line never
// hands words over, and stays English). ffmpeg's own lines are passed on as
// they are.
const { language } = require('./kit/lang.cjs');
const { offerMenuEntry } = require('./kit/desktop.cjs');
// Your turn in a flow (CONTRACT.md section 13): the belt opens this window with files handed in.
const { create: createTurn } = require('./kit/turn.cjs');
const { family } = require('./kit/family.cjs');
const words = language({
  ipcMain, shell,
  strings: require('./renderer/strings.js'),
  issues: 'https://github.com/ponder-dev/just-cut/issues',
  tool: 'Just Cut',
});
plan.useWords(words);
// "Try Just Fits": a sibling's page on ponderdev.com, by id only.
family({ ipcMain, shell });

let win = null;
let running = null;
// Set when someone quits mid-export, so the quit waits for ffmpeg to stop and
// its part file to be deleted instead of leaving both behind.
let quitAfterExport = false;
// Where the last file came from, so the next Open window starts there. Left
// to itself, Windows starts an Open window in Downloads, which is usually
// empty and filtered to nothing.
let lastOpenDir = null;
// The flow the window was opened for, if any (set in registerHandlers, before the first window).
let beltTurn = null;

/* --- the bundled binaries --------------------------------------------- */

// The app must never fall back to a system ffmpeg: someone who downloaded a
// finished app should not discover it needs a video encoder installing. The
// command line is the opposite and does fall back, which is why the two share
// a lookup with a flag rather than each having their own.
function binary(name) {
  // Packaged, a person sees this, and has no npm to run: the copy they have is
  // broken and a fresh download is the fix. From a checkout it is a developer
  // who has not fetched the binaries yet, and the lookup says that itself.
  const missing = __dirname.includes('app.asar')
    ? (n) => plan.words().t('This copy of Just Cut is missing its {name}. Download Just Cut again from ponderdev.com.', { name: n })
    : undefined;
  return binaries.binary(name, { root: path.join(__dirname, '..'), allowPath: false, missing });
}

/* --- serving the clips to the page ------------------------------------ */

const MEDIA_SCHEME = 'justcut-media';
// Made here, as main loads: a scheme can only be registered before the app is ready.
const { allowMedia, requireAllowed, mediaUrl, serveMedia } = chosenFiles({
  scheme: MEDIA_SCHEME,
  types: {
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
    '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
    '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  },
  words,
  clipboard: true, // only Copy skill's clipboard write
});


/*
 * Choosing a folder is choosing the clips inside it. Main walks the folder
 * itself with the family's intake and admits exactly the files that walk
 * found, so the page never names a path main did not find, and a folder's own
 * path is never admitted. A file named on its own is admitted as it always
 * was (the probe says whether it is a video). A file found inside a folder
 * whose real place is outside that folder (a link out of it) is not taken,
 * because the person chose the folder, not wherever a link inside it points.
 */
function emptyGather() {
  return { paths: [], folders: 0, name: null, skipped: 0 };
}

async function gatherChosen(chosen) {
  const named = chosen.filter((p) => typeof p === 'string' && p);
  const { files, folders } = await scan(named, {
    extensions: VIDEO,
    ours: /-edit( \d+)?$/i,   // an earlier export is not a clip of the next one
    anyNamed: true,
  });
  const keep = [];
  let skipped = 0;
  for (const f of files) {
    if (f.from) {
      let real;
      let home;
      try { real = fs.realpathSync(f.path); home = fs.realpathSync(f.from); } catch (err) { skipped++; continue; }
      if (real !== home && !real.startsWith(home + path.sep)) { skipped++; continue; }
    }
    keep.push(f);
  }
  const paths = keep.map((f) => f.path);
  allowMedia(paths);
  if (named.length) lastOpenDir = path.dirname(path.resolve(named[0]));
  // Said as "from Holiday" only when one folder was named and nothing else.
  const onlyFolder = folders === 1 && named.length === 1 ? path.basename(path.resolve(named[0])) : null;
  return { paths, folders, name: onlyFolder, skipped };
}

/* --- wiring ------------------------------------------------------------ */

// The picker's list, without the dots: the one a folder is searched for.
const VIDEO_EXTENSIONS = VIDEO.map((e) => e.slice(1));

// The window options live out here so the window test can build its window
// from the same object the app does. A test that writes its own options is
// testing its own options.
const WINDOW_OPTIONS = {
  // The kit's frame, with backgroundColor the page's own, or the default light
  // grey flashes on launch and shows around the content while resizing.
  ...frame(),
  width: 1100,
  height: 800,
  minWidth: 900,
  minHeight: 640,
  webPreferences: {
    preload: path.join(__dirname, 'preload.cjs'),
    contextIsolation: true,
    nodeIntegration: false,
    // The version, from package.json, for the start screen and the footer.
    // A sandboxed preload cannot read package.json, so it comes on argv.
    additionalArguments: ['--app-version=' + APP_VERSION],
  },
};

/*
 * Exported so test/window.test.cjs can register the same handlers against its
 * own window. Without that the test would be checking a renderer that has
 * nothing to talk to, and would miss a handler going missing here.
 */
function registerHandlers({ argv = process.argv } = {}) {
  // Read before the first window is made. Files handed in go through the same
  // door a dropped file does, and once the person says Done or Skip the window
  // closes itself (a test keeps it open).
  beltTurn = createTurn({
    app, ipcMain, tool: 'justcut', argv,
    admit: (paths) => gatherChosen(paths),
    getWindow: () => win,
    afterAnswer: () => { if (process.env.JUST_TEST_NO_WINDOW !== '1') setTimeout(() => app.quit(), 1500); },
  });

  // Nothing in this app navigates and nothing opens a second window of its
  // own, so both are refused rather than filtered. There is no allowlist to
  // get wrong if there is no allowlist.
  app.on('web-contents-created', (_e, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (e) => e.preventDefault());
  });

  // Picked and dropped come through the same door. A Mac's picker takes files
  // and folders in one window; Windows and Linux cannot offer both, so there
  // pick-videos picks files and pick-folder picks folders.
  ipcMain.handle('pick-videos', async () => {
    const r = await dialog.showOpenDialog(win, {
      defaultPath: lastOpenDir || app.getPath('documents'),
      properties: process.platform === 'darwin'
        ? ['openFile', 'openDirectory', 'multiSelections']
        : ['openFile', 'multiSelections'],
      filters: [{ name: words.t('Video'), extensions: VIDEO_EXTENSIONS }],
    });
    if (r.canceled || !r.filePaths.length) return emptyGather();
    return gatherChosen(r.filePaths);
  });

  ipcMain.handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, {
      defaultPath: lastOpenDir || app.getPath('documents'),
      properties: ['openDirectory', 'multiSelections'],
    });
    if (r.canceled || !r.filePaths.length) return emptyGather();
    return gatherChosen(r.filePaths);
  });

  // Dropping is the same act of choosing as picking, so it grants the same
  // permission. The paths can only have come from webUtils in the preload.
  ipcMain.handle('admit-dropped', async (_e, paths) => {
    const list = (Array.isArray(paths) ? paths : [paths]).filter((p) => typeof p === 'string');
    return gatherChosen(list);
  });

  // A picture for a tray tile: only for a file the person chose, and kept, so
  // a tile drawn again does not run ffmpeg again.
  const thumbs = new Map();
  ipcMain.handle('thumbnail', async (_e, file, atSec) => {
    requireAllowed([file]);
    const at = Math.max(0, Math.round((Number(atSec) || 0) * 10) / 10);
    const key = file + '\n' + at;
    if (!thumbs.has(key)) {
      const jpeg = await engine.thumbnail(binary('ffmpeg'), file, at);
      thumbs.set(key, jpeg ? 'data:image/jpeg;base64,' + jpeg.toString('base64') : null);
    }
    return thumbs.get(key);
  });

  ipcMain.handle('probe', async (_e, paths) => {
    const files = Array.isArray(paths) ? paths : [paths];
    requireAllowed(files);
    // Both binaries, not just ffprobe: whether a clip was recorded onto one
    // channel only is a filter graph measurement, and ffprobe cannot run one.
    const bins = { ffprobe: binary('ffprobe'), ffmpeg: binary('ffmpeg') };
    // One file at a time, so a stray .mp3 or a broken file in a drop is
    // refused on its own instead of taking the good clips down with it.
    const clips = [];
    for (const file of files) {
      try {
        const { clips: [m] } = await engine.probe(bins, [file]);
        clips.push({ ...m, path: file, ok: true });
      } catch (err) {
        clips.push({ path: file, ok: false, error: String(err && err.message ? err.message : err) });
      }
    }
    return { clips };
  });

  ipcMain.handle('choose-output', async (_e, defaultName, firstClip) => {
    // In a flow the result goes into the flow's folder, under a free name, with no dialog.
    const inTheFlow = beltTurn && beltTurn.outputFor(defaultName || 'edit.mp4');
    if (inTheFlow) return inTheFlow;
    const r = await dialog.showSaveDialog(win, {
      // The command line's own default: beside the first clip, on a free name.
      defaultPath: firstClip ? plan.outputPath(firstClip, null, '.mp4', fs.existsSync, [firstClip]) : defaultName || 'edit.mp4',
      filters: [{ name: words.t('MP4 video'), extensions: ['mp4'] }],
    });
    if (r.canceled || !r.filePath) return null;
    // It is MP4 inside, so the name says so (the command line refuses any other).
    return path.extname(r.filePath).toLowerCase() === '.mp4' ? r.filePath : `${r.filePath}.mp4`;
  });

  ipcMain.handle('export', async (_e, { project, out }) => {
    if (running) return { ok: false, error: words.t('An export is already running') };
    try {
      const files = (project && project.clips ? project.clips : []).map((c) => c.src);
      if (!files.length) throw new Error(words.t('There is nothing on the timeline yet'));
      requireAllowed(files);

      // Second of the three places this is checked, and the one the app goes
      // through. A save dialog will happily offer a file that already exists,
      // so the refusal has to live behind it rather than in it.
      if (plan.isDeviceName(out)) {
        throw new Error(words.t('{name} is a name Windows keeps for a device, so nothing would be saved. Choose another name.', { name: path.basename(String(out)) }));
      }
      if (!plan.isSafeOutput(out, files)) {
        throw new Error(words.t('That is one of your own clips. Just Cut never writes over the footage it is reading, so pick another name.'));
      }
      if (fs.existsSync(out)) {
        throw new Error(words.t('There is already a file with that name, and Just Cut never writes over one. Pick another name.'));
      }

      // Said in a sentence before ffmpeg is asked, because ffmpeg's own words
      // for these are several lines of its internals.
      const dir = path.dirname(String(out));
      if (!fs.existsSync(dir)) {
        throw new Error(words.t('The folder {folder} is not there any more, so {name} could not be saved. Choose another place to save it.', { folder: dir, name: path.basename(String(out)) }));
      }
      try { fs.accessSync(dir, fs.constants.W_OK); } catch {
        throw new Error(words.t('Just Cut is not allowed to save in {folder}. Choose another place to save it.', { folder: dir }));
      }

      const ctl = engine.control();
      running = ctl;
      const measurements = await engine.probe(
        { ffprobe: binary('ffprobe'), ffmpeg: binary('ffmpeg') }, files, { ctl });
      await engine.render(binary('ffmpeg'), project, measurements, { out, ctl }, (p) => {
        if (win && !win.isDestroyed()) win.webContents.send('export-progress', p);
      });
      // Its size, so the window can point to Just Fits when it is too big to send.
      let bytes = 0;
      try { bytes = fs.statSync(out).size; } catch { /* said without a size */ }
      // The notes the command line gives: what will not read as expected, and
      // which private details of the clips went into the file.
      const notes = plan.validate(project, measurements).filter((p) => p.level === 'warning').map((p) => p.message);
      const kept = plan.keptNote(await engine.kept(binary('ffprobe'), out));
      if (kept) notes.push(kept);
      return { ok: true, path: out, bytes, notes };
    } catch (err) {
      if (err && err.cancelled) return { ok: false, cancelled: true, error: words.t('Cancelled') };
      return { ok: false, error: engine.plainExportError(err, out) };
    } finally {
      running = null;
      if (quitAfterExport) app.quit();
    }
  });

  ipcMain.handle('cancel-export', () => {
    if (running) running.cancel();
  });

  ipcMain.handle('reveal', (_e, file) => shell.showItemInFolder(path.resolve(String(file))));

  // Takes no argument on purpose. A handler that accepts a URL and passes it
  // to the operating system hands the page whatever the OS will open, which
  // is a great deal more than a web address. There is one destination and it
  // is written here.
  ipcMain.handle('open-site', () => shell.openExternal('https://ponderdev.com'));
  // The start screen's "How it works", for the skill line: the same rule, one
  // fixed address written here and nothing taken from the page.
  ipcMain.handle('open-how-it-works', () => shell.openExternal('https://ponderdev.com/tools/just-cut/how-it-works'));

  // The skill that ships with the app, as text, for the start screen's Copy
  // skill. One fixed file inside the app; the page names no path.
  ipcMain.handle('skill-text', () => fs.readFileSync(path.join(__dirname, '..', 'agents', 'skills', 'justcut', 'SKILL.md'), 'utf8'));

  ipcMain.handle('open-licences', () => openLicences(path.join(__dirname, 'renderer', 'licenses.html'), words.t('Licences and credits')));
}

/* Undo and redo keys. Electron's default menu owns Cmd+Z on the Mac and
   answers it with the text-field undo, which this page has nothing for, so
   the keys are caught here, before the menu, and handed to the page as a
   plain 'undo' or 'redo'. Ctrl on Windows and Linux, where Ctrl+Y is redo too. */
function historyKey(input, platform = process.platform) {
  if (input.type !== 'keyDown' || input.alt) return null;
  const mod = platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta;
  if (!mod) return null;
  const key = String(input.key || '').toLowerCase();
  if (key === 'z') return input.shift ? 'redo' : 'undo';
  if (key === 'y' && platform !== 'darwin' && !input.shift) return 'redo';
  return null;
}

function wireHistoryKeys(contents) {
  contents.on('before-input-event', (e, input) => {
    const which = historyKey(input);
    if (!which) return;
    e.preventDefault();
    contents.send('history', which);
  });
}

function createWindow() {
  win = new BrowserWindow(fitToScreen(WINDOW_OPTIONS));
  dress(win);
  win.setMenuBarVisibility(false);
  wireHistoryKeys(win.webContents);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // A Linux AppImage asks once to be in the applications menu. After the
  // page has told main its language, so the question is in it.
  win.webContents.once('did-finish-load', () => {
    setTimeout(() => { offerMenuEntry({ app, dialog, win, words }).catch(() => {}); }, 1500);
  });
}

// A test sets JUST_TEST_NO_WINDOW so requiring this file registers the
// handlers without also opening a window. require.main is not this file when
// Electron 43 runs from source (npm start), so it cannot be the guard.
if (process.env.JUST_TEST_NO_WINDOW !== '1') {
  registerHandlers();
  app.whenReady().then(() => {
    serveMedia();
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (e) => {
    if (!running) return;
    e.preventDefault();
    quitAfterExport = true;
    running.cancel();
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

module.exports = {
  registerHandlers, serveMedia, allowMedia, gatherChosen, binary, mediaUrl,
  historyKey, wireHistoryKeys, plainExportError: engine.plainExportError, WINDOW_OPTIONS, MEDIA_SCHEME,
  turn: () => beltTurn,
};
