import type { DlState } from './downloads';
import type { ControlLink } from './controlTypes';
import { clean, Deps, Failure, Interrupted, size } from './cliIo';

const ACTIVE: DlState['status'][] = ['downloading', 'checking', 'verifying', 'preparing'];
export const running = (s: DlState): boolean => ACTIVE.includes(s.status);

export function progressText(s: DlState): string {
  const part = s.total > 0 ? Math.min(100, Math.floor((s.done / s.total) * 100)) : 0;
  const speed = s.status === 'downloading' && s.speed > 0 ? `  ${size(s.speed)}/s` : '';
  return `${s.status} ${size(s.done)} of ${size(s.total)} (${part}%)${speed}${s.wait ? `  ${clean(s.wait)}` : ''}`;
}

/** Rewrites one line on a terminal; elsewhere prints a line for every tenth that is done. */
export function progressLine(d: Deps, quiet: boolean): { show(s: DlState): void; end(): void } {
  let last = '';
  let open = false;
  return {
    show(s) {
      if (quiet) return;
      if (d.tty) {
        d.write(`\r\x1b[K  ${progressText(s)}`);
        open = true;
        return;
      }
      const key = `${s.status} ${s.total > 0 ? Math.floor((s.done / s.total) * 10) : 0}`;
      if (key !== last) d.write(`  ${progressText(s)}\n`);
      last = key;
    },
    end() {
      if (open) d.write('\n');
      open = false;
    },
  };
}

export async function download(d: Deps, link: ControlLink, model: string, variant: string, opts: { background: boolean; quiet: boolean }): Promise<DlState> {
  const abort = new AbortController();
  let stop = (): void => {};
  const interrupted = new Promise<null>((resolve) => (stop = () => resolve(null)));
  const off = d.onInterrupt(() => {
    abort.abort();
    stop();
  });
  const line = progressLine(d, opts.quiet || opts.background);
  const started = link.run('download.start', { model, variant }, undefined, abort.signal);
  /** Parts such as the Turbo drafter download beside the version that was asked for. */
  const parts = async (): Promise<string[]> => (await link.run('models.list', {})).filter((r) => r.model === model && r.kind === 'part' && r.variant !== variant && ACTIVE.includes(r.status as DlState['status'])).map((r) => r.variant ?? '');
  const pause = async (): Promise<never> => {
    line.end();
    await Promise.race([started.catch(() => null), d.sleep(3000)]);
    let paused = false;
    for (const v of [variant, ...(await parts())]) await link.run('download.pause', { model, variant: v }).then(() => (paused = true), () => {});
    d.error(paused ? `Paused. Continue with: lmx models download ${clean(model)} ${clean(variant)}\n` : 'The download was not running.\n');
    throw new Interrupted();
  };
  const follow = async (v: string, s: DlState): Promise<DlState> => {
    let gone = 0;
    while (running(s) || (s.status === 'missing' && ++gone < 5)) {
      line.show(s);
      await Promise.race([d.sleep(500), interrupted]);
      const next = abort.signal.aborted ? null : await Promise.race([link.watch(model, v), interrupted]);
      if (!next) return await pause();
      s = next;
    }
    if (s.status === 'error') throw new Failure(s.error ?? 'The download failed');
    if (s.status !== 'done') throw new Failure(s.status === 'paused' ? 'The download was paused' : 'The download stopped before it was complete');
    line.show(s);
    return s;
  };
  try {
    let s = await Promise.race([started, interrupted]).catch((e) => {
      if (abort.signal.aborted) return null;
      throw e;
    });
    if (!s || abort.signal.aborted) return await pause();
    if (s.status === 'error') throw new Failure(s.error ?? 'The download failed');
    if (opts.background) return s;
    const main = await follow(variant, s);
    for (const v of await parts()) {
      line.end();
      if (!opts.quiet) d.write(`Also downloading a part that belongs to it (${clean(v)}).\n`);
      try {
        await follow(v, await link.watch(model, v));
      } catch (e) {
        if (e instanceof Failure) throw new Failure(`${clean(variant)} is downloaded, but its part ${clean(v)} is not: ${e.message}`);
        throw e;
      }
    }
    return main;
  } finally {
    line.end();
    off();
  }
}
