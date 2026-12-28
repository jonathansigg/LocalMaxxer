import { spawn, ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';

export interface ApiStatus {
  state: 'off' | 'starting' | 'on' | 'error';
  error: string | null;
  url: string;
}

// `lmx-engine api` has no parent watch, so this small Node process sits in between: the app holds its stdin,
// and when that pipe closes (switch off, quit or crash) it kills the engine.
const WATCHDOG = `
const { spawn } = require('child_process');
const job = JSON.parse(process.argv[process.argv.length - 1]);
delete process.env.ELECTRON_RUN_AS_NODE;
const child = spawn(job.exe, job.args, { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
const end = () => child.kill();
child.on('error', (e) => { process.stderr.write(String(e) + '\\n'); process.exitCode = 1; process.stdin.destroy(); });
child.on('exit', (code) => process.exit(code ?? 1));
process.stdin.on('end', end).on('error', end).resume();
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, end);
`;

const apiPort = (): number => {
  const n = Number(process.env.LMX_API_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 8787;
};

export class ApiServer extends EventEmitter {
  private child: ChildProcess | null = null;
  private closed: Promise<void> = Promise.resolve();
  private run = 0;
  status: ApiStatus = { state: 'off', error: null, url: `http://127.0.0.1:${apiPort()}/v1` };

  private set(state: ApiStatus['state'], error: string | null = null): void {
    this.status = { ...this.status, state, error };
    this.emit('status', this.status);
  }

  async start(exe: string, env: Record<string, string>): Promise<void> {
    const gone = this.stop();
    const run = this.run;
    this.set('starting');
    await gone;
    if (run !== this.run) return;
    if (!fs.existsSync(exe)) return this.set('error', `Engine not found at ${exe}.`);
    const payload = JSON.stringify({ exe, args: ['api', '--port', String(apiPort())] });
    const child = spawn(process.execPath, ['-e', WATCHDOG, payload], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' } });
    this.child = child;
    let last = '';
    let rest = '';
    child.stderr?.on('data', (d: Buffer) => {
      const lines = (rest + d.toString('utf8')).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines.map((l) => l.trim()).filter(Boolean)) {
        last = line;
        this.emit('log', line);
        if (run === this.run && line.includes('api listening on')) this.set('on');
      }
    });
    child.stdin?.on('error', () => {});
    this.closed = new Promise((resolve) => {
      const done = (why: string) => {
        if (this.child === child) this.child = null;
        if (run === this.run) {
          this.run += 1;
          this.set('error', why);
        }
        resolve();
      };
      child.on('error', (err) => done(String(err)));
      child.on('close', (code) => done(rest.trim() || last || `The API process exited (code ${code}).`));
    });
  }

  stop(): Promise<void> {
    this.run += 1;
    const child = this.child;
    if (this.status.state !== 'off') this.set('off');
    if (!child || child.stdin?.writableEnded) return this.closed;
    child.stdin?.end();
    const soft = setTimeout(() => child.kill(), 3000);
    const hard = setTimeout(() => child.kill('SIGKILL'), 5000);
    soft.unref();
    hard.unref();
    child.once('close', () => {
      clearTimeout(soft);
      clearTimeout(hard);
    });
    return this.closed;
  }
}
