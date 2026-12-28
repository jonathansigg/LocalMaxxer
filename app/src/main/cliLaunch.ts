import type { ApiState, LaunchOptions, ModelRow, SettingInfo } from './controlTypes';
import { findModel, parseContext, parseNumber, versions } from './cliArgs';
import { cancellable, clean, Failure, size, table, UsageError } from './cliIo';
import { download } from './cliDownload';
import type { Ctx } from './cli';

const installed = (r: ModelRow): boolean => r.status === 'done';
const state = (r: ModelRow): string => (installed(r) ? 'installed' : r.status === 'paused' ? `paused, ${size(r.total - r.done)} left` : `${size(r.total - r.done)} to download`);
const tag = (r: ModelRow): string => clean(r.variant ? `${r.model} ${r.variant}` : r.model);

export const apiLines = (a: ApiState): string[] => [
  `Local API  ${a.state === 'error' ? `error: ${clean(a.error)}` : a.state}${a.owner ? ` (run by ${a.owner})` : ''}`,
  ...(a.state === 'on' || a.state === 'starting' ? [`Address    ${clean(a.url)}`] : []),
  ...(a.model ? [`Model      ${clean(a.model)}`] : []),
  ...(a.note ? [clean(a.note)] : []),
];

async function choose(c: Ctx, rows: ModelRow[]): Promise<ModelRow> {
  c.print('');
  for (const l of table(rows.map((r, i) => [`${i + 1})`, clean(r.model), clean(r.label), state(r)]))) c.print(`  ${l}`);
  for (;;) {
    const a = (await c.d.ask(`\nModel [1]: `)).trim() || '1';
    const n = Number(a);
    if (Number.isInteger(n) && rows[n - 1]) return rows[n - 1];
    c.print(`Enter a number from 1 to ${rows.length}.`);
  }
}

async function value(c: Ctx, question: string, fallback: number, parse: (s: string) => number): Promise<number> {
  for (;;) {
    const a = (await c.d.ask(question)).trim();
    if (!a) return fallback;
    try {
      return parse(a);
    } catch (e) {
      if (!(e instanceof UsageError)) throw e;
      c.print(`${e.message}.`);
    }
  }
}

const setting = (list: SettingInfo[], key: string): number | undefined => {
  const v = list.find((s) => s.key.toLowerCase() === key.toLowerCase())?.value;
  return typeof v === 'number' ? v : undefined;
};

export async function launch(c: Ctx): Promise<number> {
  const f = c.flags;
  const opts: LaunchOptions = {};
  if (typeof f.context === 'string') opts.context = parseContext(f.context);
  if (typeof f.port === 'string') opts.port = parseNumber(f.port, '--port', 1, 65535);
  if (typeof f.idle === 'string') opts.idleMins = parseNumber(f.idle, '--idle', 0, 100000);
  if (f.status && f.stop) throw new UsageError('Use either --status or --stop');
  const link = await c.link();
  if (f.status || f.stop) {
    const api = f.stop ? await link.run('api.stop', {}) : (await link.run('status', {})).api;
    c.show(api, () => apiLines(api));
    return api.state === 'error' ? 1 : 0;
  }
  const ask = c.d.tty && !c.json && !f.yes && !f['no-tui'];
  const guided = ask && f.model === undefined && opts.context === undefined && opts.port === undefined && opts.idleMins === undefined;
  const status = await link.run('status', {});
  const all = await link.run('models.list', {});
  const rows = all.filter((r) => r.kind === 'chat');
  const settings = await link.run('settings.list', {});
  const running = status.api.state === 'on' || status.api.state === 'starting';
  if (running && !f.plan && f.model === undefined && !Object.keys(opts).length) {
    c.show(status.api, () => [...apiLines(status.api), 'It already runs. To change it, stop it first with: lmx launch --stop']);
    return 0;
  }
  const current = rows.find((r) => r.active) ?? rows.find((r) => r.model === status.model && r.variant === status.variant);

  let row: ModelRow;
  if (guided) {
    if (!rows.length) throw new Failure('There is no chat model to choose from');
    const rank = (r: ModelRow) => (installed(r) ? (r === current ? 0 : 1) : 2);
    const order = [...new Set(rows.map((r) => r.model))];
    row = await choose(c, [...rows].sort((a, b) => rank(a) - rank(b) || order.indexOf(a.model) - order.indexOf(b.model)));
  } else if (typeof f.model === 'string') {
    const named = findModel(all, f.model);
    const group = named.filter((r) => r.kind === 'chat');
    if (!group.length) throw new Failure(`The local API cannot use ${clean(named[0].label)}; it serves the downloadable chat models`);
    const found = (current && group.includes(current) && installed(current) ? current : undefined) ?? group.find(installed) ?? (group.length === 1 ? group[0] : undefined);
    if (!found && !ask) throw new Failure(`${clean(group[0].model)} is not downloaded and has several versions (${versions(group)}); get one with lmx models download`);
    row = found ?? (await choose(c, group));
  } else {
    const found = current && installed(current) ? current : rows.find(installed);
    if (!found) throw new Failure('No chat model is downloaded; run lmx launch in a terminal, or lmx models download');
    row = found;
  }

  if (guided) {
    const context = setting(settings, 'context') ?? 32768;
    opts.context = await value(c, `Context size [${context % 1024 ? context : `${context / 1024}k`}]: `, context, parseContext);
    opts.port = await value(c, `Port [${status.api.port}]: `, status.api.port, (s) => parseNumber(s, 'The port', 1, 65535));
  }

  if (!running) {
    opts.context ??= setting(settings, 'context');
    opts.idleMins ??= setting(settings, 'idleMins');
  }
  const need = installed(row) ? 0 : Math.max(0, row.total - row.done);
  if (f.plan) {
    const plan = { model: row.model, variant: row.variant, download: need, context: opts.context ?? null, port: opts.port ?? status.api.port, idleMins: opts.idleMins ?? null, running };
    c.show(plan, () => [
      'Would do:',
      `  Model     ${tag(row)} (${clean(row.label)})`,
      `  Download  ${need ? size(need) : 'nothing, already installed'}`,
      `  Context   ${plan.context ?? 'the default'}`,
      `  Idle      ${plan.idleMins === null ? 'the default' : `unload after ${plan.idleMins} min`}`,
      `  Address   http://127.0.0.1:${plan.port}/v1`,
      ...(running ? [`  The local API already runs at ${clean(status.api.url)}. Changing it needs lmx launch --stop first.`] : []),
      'Nothing was changed.',
    ]);
    return 0;
  }

  if (!installed(row)) {
    if (!f.yes) {
      if (!ask) throw new Failure(`${tag(row)} is not downloaded (${size(need)}); pass --yes to download it`);
      if (/^\s*n/i.test(await c.d.ask(`Download ${clean(row.label)} (${size(need)})? [Y/n] `))) {
        c.print('Nothing was changed.');
        return 0;
      }
    }
    await download(c.d, link, row.model, row.variant!, { background: false, quiet: c.json });
  }
  if (guided) await link.run('models.use', { model: row.model, variant: row.variant! });

  for (const k of ['context', 'idleMins'] as const) if (opts[k] === undefined) delete opts[k];
  if (!c.json) c.print('Starting the local API...');
  const api = await cancellable(c.d, (signal) => link.run('api.start', { ...opts, model: row.model }, undefined, signal));
  if (api.state !== 'on') throw new Failure(api.error ?? 'The local API did not start');
  c.show({ ...api, model: row.model }, () => [
    `Address  ${clean(api.url)}`,
    `Model    ${clean(row.model)}`,
    'Next     lmx connect opencode',
    'Stop     lmx launch --stop',
  ]);
  return 0;
}
