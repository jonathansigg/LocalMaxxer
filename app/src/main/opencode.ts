// Adds LocalMaxxer as a provider to the user's global opencode config.
// Node built-ins only, so that programs other than the app can use it.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JsonNode, addProperty, isBlank, member, parseJsonc, replaceValue } from './jsonc';

export interface OpencodeResult {
  ok: boolean;
  /** False if the config was already up to date, or on failure. */
  changed: boolean;
  /** The files written. If nothing changed, the one that holds the entry. */
  files: string[];
  backups: string[];
  /** For the user. */
  message: string;
}

const ID = 'localmaxxer';
const MODELS: Record<string, { name: string; context: number }> = {
  'qwen4-35b-a3b': { name: 'Qwen 4 35B-A3B', context: 32768 },
  'lfm2.5-8b-a1b': { name: 'LFM2.5 8B-A1B', context: 32768 },
  // The api may give DeepSeek as little as this, see "Limits" in the README.
  'deepseek-v4.1-flash': { name: 'DeepSeek V4.1 Flash', context: 16384 },
};
const DEFAULT_MODEL = 'qwen4-35b-a3b';

type Obj = Record<string, unknown>;

interface Config {
  file: string;
  /** What `file` points to, the same path unless it is a link. */
  target: string;
  text: string | null;
  mode: number | null;
}

/** A problem whose text the user gets to read. */
class Refused extends Error {}

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

export function opencodeDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
}

function entry(baseURL: string, ids: string[]): Obj {
  const models = ids.map((id) => [id, { name: MODELS[id].name, tool_call: true, modalities: { input: ['text'], output: ['text'] }, limit: { context: MODELS[id].context, output: 8192 } }]);
  return { npm: '@ai-sdk/openai-compatible', name: 'LocalMaxxer', options: { baseURL }, models: Object.fromEntries(models) };
}

function resolveLinks(file: string): string {
  let at = file;
  for (let i = 0; i < 40; i++) {
    let link: boolean;
    try {
      link = fs.lstatSync(at).isSymbolicLink();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return at;
      throw e;
    }
    if (!link) return at;
    at = path.resolve(fs.realpathSync(path.dirname(at)), fs.readlinkSync(at));
  }
  throw new Error('too many symbolic links');
}

function read(file: string): Config {
  try {
    const target = resolveLinks(file);
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { file, target, text: null, mode: null };
      throw e;
    }
    // Refuses other encodings, which writing back would damage.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { file, target, text, mode: fs.statSync(target).mode & 0o7777 };
  } catch (e) {
    throw new Refused(`${file} could not be read: ${why(e)}`);
  }
}

/** The top level object, after checking everything that may have to be changed. */
function check(file: string, text: string): JsonNode {
  let root: JsonNode;
  try {
    root = parseJsonc(text);
  } catch (e) {
    throw new Refused(`${file} is not valid JSON: ${why(e)}.`);
  }
  if (!root.props) throw new Refused(`${file} does not hold a JSON object.`);
  const need = (keys: string[]): void => {
    let at: unknown = root.value;
    for (const [i, k] of keys.entries()) {
      if (!isObj(at) || !(k in at)) return;
      at = at[k];
      if (!isObj(at)) throw new Refused(`In ${file}, "${keys.slice(0, i + 1).join('.')}" is not an object.`);
    }
  };
  need(['provider', ID, 'options']);
  need(['provider', ID, 'models']);
  need(['providers', ID, 'settings']);
  return root;
}

function at(root: JsonNode, keys: string[]): JsonNode | undefined {
  return keys.reduce<JsonNode | undefined>((n, k) => n && member(n, k), root);
}

/** Adds what is missing under `keys`. Values that are there stay as they are. */
function fill(text: string, keys: string[], want: Obj): string {
  for (const [k, v] of Object.entries(want)) {
    const obj = at(parseJsonc(text), keys)!;
    const have = member(obj, k);
    if (!have) text = addProperty(text, obj, k, v);
    else if (isObj(v) && have.props) text = fill(text, [...keys, k], v);
  }
  return text;
}

/** Sets a string, creating the objects on the way. */
function put(text: string, keys: string[], value: string): string {
  let obj = parseJsonc(text);
  for (const [i, k] of keys.entries()) {
    const next = member(obj, k);
    if (!next) return addProperty(text, obj, k, keys.slice(i + 1).reduceRight<unknown>((v, key) => ({ [key]: v }), value));
    obj = next;
  }
  return obj.value === value ? text : replaceValue(text, obj, value);
}

function edit(text: string, baseURL: string, ids: string[]): string {
  const root = parseJsonc(text);
  const v1 = at(root, ['provider', ID]);
  const v2 = at(root, ['providers', ID]);
  // OpenCode 2's own `providers` form wins over `provider`, so an old port there must go.
  if (v2 && (!v1 || at(v2, ['settings', 'baseURL']))) text = put(text, ['providers', ID, 'settings', 'baseURL'], baseURL);
  // A `providers` entry with its own models is complete. A second one would only confuse.
  if (!v1 && v2 && member(v2, 'models')) return text;
  text = fill(text, [], { provider: { [ID]: entry(baseURL, ids) } });
  return put(text, ['provider', ID, 'options', 'baseURL'], baseURL);
}

function backup(config: Config): string {
  for (let n = 1; ; n++) {
    const to = `${config.file}.lmx-backup${n > 1 ? `-${n}` : ''}`;
    try {
      fs.copyFileSync(config.target, to, fs.constants.COPYFILE_EXCL);
      return to;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}

/** Returns the backup's path, or null for a new file. */
function write(config: Config, text: string): string | null {
  const tmp = `${config.target}.lmx-tmp-${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(config.target), { recursive: true });
    const saved = config.text === null ? null : backup(config);
    fs.rmSync(tmp, { force: true });
    // Closed to others until it has the old file's permissions: it can hold api keys.
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: config.mode === null ? 0o666 : 0o600 });
    if (config.mode !== null) fs.chmodSync(tmp, config.mode);
    fs.renameSync(tmp, config.target);
    return saved;
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
    }
    throw new Refused(`${config.file} could not be written: ${why(e)}`);
  }
}

/**
 * Writes the entry into the config in `dir`. `downloaded` holds the ids of the models
 * on disk, as the api names them. Never throws.
 */
export function addToOpencode(baseURL: string, downloaded: string[], dir: string = opencodeDir()): OpencodeResult {
  try {
    const known = downloaded.filter((id) => Object.hasOwn(MODELS, id));
    const ids = known.length ? known : [DEFAULT_MODEL];
    // opencode merges both, and the .jsonc wins.
    const jsonc = read(path.join(dir, 'opencode.jsonc'));
    const json = read(path.join(dir, 'opencode.json'));
    const found = [jsonc, json].filter((c) => c.text !== null && !isBlank(c.text));
    const roots = new Map(found.map((c) => [c, check(c.file, c.text!)]));
    const defines = (c: Config): boolean => !!roots.get(c) && !!(at(roots.get(c)!, ['provider', ID]) || at(roots.get(c)!, ['providers', ID]));
    const main = [jsonc, json].find(defines) ?? (jsonc.text !== null ? jsonc : json);

    const old = main.text ?? '';
    let next: string;
    if (isBlank(old)) {
      const fresh = JSON.stringify({ $schema: 'https://opencode.ai/config.json' }, null, 2);
      const lead = old && !old.endsWith('\n') ? `${old}\n` : old;
      next = `${lead}${edit(fresh, baseURL, ids)}\n`;
    } else next = edit(old, baseURL, ids);
    const changes: [Config, string][] = next === old ? [] : [[main, next]];

    // A `providers` entry in the other file would still bring its old port.
    const other = main === jsonc ? json : jsonc;
    const v2 = ['providers', ID, 'settings', 'baseURL'];
    const theirs = roots.get(other);
    if (theirs && at(theirs, v2) && !at(parseJsonc(next), v2) && other.target !== main.target) {
      const fixed = put(other.text!, v2, baseURL);
      if (fixed !== other.text) changes.push([other, fixed]);
    }

    if (!changes.length) return { ok: true, changed: false, files: [main.file], backups: [], message: `${main.file} already has LocalMaxxer at ${baseURL}, nothing changed. If opencode does not show it, restart opencode and pick the model with /models.` };
    for (const [c, text] of changes) check(c.file, text);
    const saved = changes.map(([c, text]) => write(c, text)).filter((f): f is string => f !== null);
    const kept = saved.length ? ` The old version is saved as ${saved.map((f) => path.basename(f)).join(' and ')}.` : '';
    const files = changes.map(([c]) => c.file);
    return { ok: true, changed: true, files, backups: saved, message: `Added LocalMaxxer (${baseURL}) to ${files.join(' and ')}.${kept} Restart opencode, then pick the model with /models.` };
  } catch (e) {
    return { ok: false, changed: false, files: [], backups: [], message: e instanceof Refused ? `Nothing was added to opencode. ${e.message}` : `Could not add LocalMaxxer to opencode: ${why(e)}` };
  }
}
