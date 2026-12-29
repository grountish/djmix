const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

/** The splitter holds a gigabyte or two; it goes when it has had nothing to do for this long. */
const IDLE_MS = 60_000;
/** An app started from the Dock has only the system's own PATH; ffmpeg comes from Homebrew. */
const PATH = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':');

/**
 * Each track's bassline and drums as audio files, and how loud its voices are through it, under
 * userData/stems, named by the hash of the track's fingerprint key. Made by stemSplitter.py in the Python environment that
 * `npm run stems:setup` puts beside them; without it nothing is split and everything else works.
 */
function stemStore(userData, { python = path.join(userData, 'stems', 'env', 'bin', 'python') } = {}) {
  const root = path.join(userData, 'stems');
  const filesFor = (key) => {
    const name = crypto.createHash('sha1').update(String(key)).digest('hex');
    return { bass: path.join(root, 'bass', `${name}.flac`), drums: path.join(root, 'drums', `${name}.flac`), voice: path.join(root, 'voice', `${name}.json`) };
  };
  const has = (key) => Object.values(filesFor(key)).every((file) => fs.existsSync(file));
  const waiting = new Map();
  let splitter = null;
  let idle = null;
  let nextId = 1;

  function start() {
    // The script is handed over as text: Python can't read inside the packaged app.
    const script = fs.readFileSync(path.join(__dirname, 'stemSplitter.py'), 'utf-8');
    const child = spawn(python, ['-c', script], {
      env: { ...process.env, PATH, TORCH_HOME: path.join(root, 'model') },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let complaint = '';
    child.stderr.on('data', (text) => (complaint = (complaint + text).slice(-2000)));
    child.stdin.on('error', () => {}); // It ended first; 'close' tells.
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const { id, ...answer } = JSON.parse(line);
        settle(id, answer);
      } catch {
        console.warn('[stems]', line);
      }
    });
    const ended = (reason) => {
      if (splitter === child) splitter = null;
      for (const [id, job] of [...waiting]) if (job.child === child) settle(id, { ok: false, error: reason, stopped: true });
    };
    child.on('error', (error) => ended(error.message));
    child.on('close', (code) => ended(`the splitter ended (${code}) ${complaint}`.trim()));
    return child;
  }

  function settle(id, answer) {
    const job = waiting.get(id);
    if (!job) return;
    waiting.delete(id);
    job.resolve(answer);
    if (waiting.size === 0) idle = setTimeout(stop, IDLE_MS);
  }

  function stop() {
    clearTimeout(idle);
    splitter?.kill();
    splitter = null;
  }

  return {
    ready: () => fs.existsSync(python),
    /** Those of the keys whose track has been split. */
    have: (keys) => keys.filter(has),
    read(key) {
      if (!has(key)) return null;
      const { bass, drums, voice } = filesFor(key);
      return { bass: fs.readFileSync(bass), drums: fs.readFileSync(drums), voice: JSON.parse(fs.readFileSync(voice, 'utf-8')) };
    },
    /** Splits one track; resolves with {ok} or {ok: false, error}, never rejects. */
    split: (key, file) =>
      new Promise((resolve) => {
        clearTimeout(idle);
        splitter ??= start();
        const id = nextId++;
        waiting.set(id, { resolve, child: splitter });
        splitter.stdin.write(`${JSON.stringify({ id, file, ...filesFor(key) })}\n`);
      }),
    stop,
  };
}

function connectStems(ipcMain, app) {
  const stems = stemStore(app.getPath('userData'));
  ipcMain.handle('stems:ready', () => stems.ready());
  ipcMain.handle('stems:have', (_, keys) => stems.have(keys));
  ipcMain.handle('stems:read', (_, key) => stems.read(key));
  ipcMain.handle('stems:split', async (_, key, file) => {
    const answer = await stems.split(key, file);
    if (!answer.ok) console.error(`[stems] ${file}: ${answer.error}`);
    return answer;
  });
  app.on('will-quit', stems.stop);
}

module.exports = { connectStems, stemStore };
