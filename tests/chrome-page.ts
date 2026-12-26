import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

function isElf(path: string): boolean {
  try {
    const fd = openSync(path, 'r');
    const magic = Buffer.alloc(4);
    readSync(fd, magic, 0, 4, 0);
    closeSync(fd);
    return magic[0] === 0x7f && magic[1] === 0x45 && magic[2] === 0x4c && magic[3] === 0x46;
  } catch {
    return false;
  }
}

function unwrapChrome(binary: string): string {
  let resolved = binary;
  try {
    resolved = realpathSync(binary);
  } catch {
    resolved = binary;
  }
  if (isElf(resolved)) return resolved;
  const directory = dirname(resolved);
  for (const name of ['chrome', 'chromium', 'chromium-browser', 'google-chrome']) {
    const candidate = join(directory, name);
    if (existsSync(candidate) && isElf(candidate)) return candidate;
  }
  for (const candidate of ['/opt/google/chrome/chrome', '/usr/lib/chromium/chromium', '/usr/lib/chromium-browser/chromium-browser']) {
    if (existsSync(candidate) && isElf(candidate)) return candidate;
  }
  return resolved;
}

function chromeBinary(): string {
  const fromEnv = process.env.CHROME_PATH;
  const candidates = [fromEnv, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].filter(
    (item): item is string => Boolean(item),
  );
  for (const candidate of candidates) {
    if (candidate.includes('/') && existsSync(candidate)) return unwrapChrome(candidate);
    const found = spawnSync('which', [candidate], { encoding: 'utf8' });
    if (found.status === 0 && found.stdout.trim()) return unwrapChrome(found.stdout.trim());
  }
  throw new Error(`Chrome was not found. Tried ${candidates.join(', ')}`);
}

function chromeEnv(profile: string): NodeJS.ProcessEnv {
  const runtime = join(profile, 'runtime');
  const cache = join(runtime, 'cache');
  const config = join(runtime, 'config');
  const data = join(runtime, 'data');
  for (const directory of [runtime, cache, config, data, join(cache, 'fontconfig'), join(runtime, '.fontconfig')]) {
    mkdirSync(directory, { recursive: true });
  }
  return {
    ...process.env,
    HOME: runtime,
    XDG_CACHE_HOME: cache,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: data,
    FONTCONFIG_PATH: process.env.FONTCONFIG_PATH || '/etc/fonts',
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type DebugTarget = { type?: string; webSocketDebuggerUrl?: string };

async function pageSocketFromList(port: number): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!response.ok) return '';
  const targets = (await response.json()) as DebugTarget[];
  const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
  if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
  const fallback = targets.find(
    (target) => target.webSocketDebuggerUrl && target.type !== 'browser_ui' && target.type !== 'service_worker',
  );
  return fallback?.webSocketDebuggerUrl ?? '';
}

export type ChromeSession = {
  evaluate: (expression: string) => Promise<unknown>;
  setViewport: (width: number, height: number) => Promise<void>;
  setHtml: (html: string) => Promise<void>;
  navigate: (url: string) => Promise<void>;
  mouse: (type: 'mousePressed' | 'mouseReleased' | 'mouseMoved', x: number, y: number) => Promise<void>;
};

export async function withChrome(
  run: (
    evaluate: (expression: string) => Promise<unknown>,
    setViewport: (width: number, height: number) => Promise<void>,
    setHtml: (html: string) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  await withChromeSession(async (session) => {
    await run(session.evaluate, session.setViewport, session.setHtml);
  });
}

export async function withChromeSession(run: (session: ChromeSession) => Promise<void>): Promise<void> {
  const binary = chromeBinary();
  const profile = mkdtempSync(join(tmpdir(), 'layout-chrome-'));
  const chrome: ChildProcess = spawn(
    binary,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--metrics-recording-only',
      '--mute-audio',
      '--remote-allow-origins=*',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], env: chromeEnv(profile) },
  );
  let stderr = '';
  let browserSocket = '';
  let debugPort = 0;
  chrome.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
    const listening = stderr.match(/DevTools listening on (ws:\/\/\S+\/devtools\/browser\/\S+)/);
    if (listening?.[1]) {
      browserSocket = listening[1];
      const portMatch = browserSocket.match(/:(\d+)\//);
      if (portMatch?.[1]) debugPort = Number(portMatch[1]);
    }
    if (stderr.length > 8000) stderr = stderr.slice(-8000);
  });
  try {
    let pageSocket = '';
    for (let attempt = 0; attempt < 300; attempt++) {
      if (chrome.exitCode != null) {
        throw new Error(`Chrome exited ${chrome.exitCode}. ${stderr}`);
      }
      if (!debugPort) {
        try {
          const active = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split('\n');
          const port = Number(active[0]);
          const path = active[1] ?? '';
          if (port && path.startsWith('/devtools/browser/')) {
            debugPort = port;
            browserSocket = `ws://127.0.0.1:${port}${path}`;
          }
        } catch {
          // Chrome has not written the debugger port yet.
        }
      }
      if (debugPort) {
        try {
          pageSocket = await pageSocketFromList(debugPort);
          if (pageSocket) break;
        } catch {
          // Chrome is still starting the HTTP debugger.
        }
      }
      await delay(100);
    }
    if (!pageSocket && browserSocket) {
      pageSocket = browserSocket;
    }
    if (!pageSocket) throw new Error(`Chrome did not open a page debugging socket. ${stderr}`);

    const ws = new WebSocket(pageSocket);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(new Error(`Chrome debugger socket failed. ${stderr}`)));
    });
    let nextId = 0;
    let sessionId = '';
    const pending = new Map<number, (value: unknown) => void>();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
        method?: string;
        params?: { sessionId?: string; targetInfo?: { type?: string; targetId?: string } };
      };
      if (message.id != null && pending.has(message.id)) {
        const resolve = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) resolve?.(Promise.reject(new Error(message.error.message)));
        else resolve?.(message.result);
      }
    });
    const send = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<unknown>((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, (value: unknown) => {
          if (value instanceof Promise) value.then(resolve, reject);
          else resolve(value);
        });
        ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      });

    if (pageSocket.includes('/devtools/browser/')) {
      const listed = (await send('Target.getTargets')) as { targetInfos?: { type: string; targetId: string }[] };
      let targetId = listed.targetInfos?.find((target) => target.type === 'page')?.targetId ?? '';
      if (!targetId) {
        const created = (await send('Target.createTarget', { url: 'about:blank' })) as { targetId?: string };
        targetId = created.targetId ?? '';
      }
      if (!targetId) throw new Error(`Chrome did not expose a page target. ${stderr}`);
      const attached = (await send('Target.attachToTarget', { targetId, flatten: true })) as { sessionId?: string };
      sessionId = attached.sessionId ?? '';
      if (!sessionId) throw new Error(`Chrome did not attach to a page target. ${stderr}`);
    }

    await send('Page.enable');
    await send('Runtime.enable');
    const tree = (await send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
    let frameId = tree.frameTree.frame.id;
    const setViewport = async (width: number, height: number) => {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
    };
    const setHtml = async (html: string) => {
      await send('Page.setDocumentContent', { frameId, html });
    };
    const evaluate = async (expression: string) => {
      const result = (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })) as {
        result?: { value?: unknown };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      };
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'Chrome evaluation failed');
      }
      return result.result?.value;
    };
    const navigate = async (url: string) => {
      await send('Page.navigate', { url });
      const nextTree = (await send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
      frameId = nextTree.frameTree.frame.id;
    };
    const mouse = async (type: 'mousePressed' | 'mouseReleased' | 'mouseMoved', x: number, y: number) => {
      await send('Input.dispatchMouseEvent', {
        type,
        x,
        y,
        button: 'left',
        buttons: type === 'mouseReleased' ? 0 : 1,
        clickCount: 1,
      });
    };
    await run({ evaluate, setViewport, setHtml, navigate, mouse });
    ws.close();
  } finally {
    chrome.kill('SIGKILL');
  }
}
