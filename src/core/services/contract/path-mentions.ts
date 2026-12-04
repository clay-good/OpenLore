/**
 * Mentions of an operation's path in source that no matched call site explains (change:
 * fix-unproven-absence-verdicts).
 *
 * The client-call extractor reads literal calls in a few languages and shapes. A client it cannot
 * read (a wrapper, a URL built from parts, another language) leaves no call site, and "no call
 * site found" was then reported as "no caller". This searches the working tree for the path
 * itself, matched segment by segment: a literal segment matches itself, and a parameter segment
 * (`{id}`, `:id`) matches any one segment, a template substitution (`${id}`), or the end of a
 * string that code concatenates onto (`'/v1/orders/' + id`). A mention is not proof of a call, so
 * it never confirms anything: it only stops an answer from saying that nothing calls the operation.
 */
import { walkWorkingTree, type UseScanOptions } from '../unexplained-uses.js';
import { escapeRegExp } from '../../../utils/misc.js';

/** One source line that mentions an operation's path. */
export interface PathMention {
  file: string;
  /** 1-based line. */
  line: number;
  /** The trimmed source line, at most 160 characters. */
  text: string;
}

export interface PathMentionScan {
  /** False when the search could not cover every file; then no answer may rest on "not mentioned". */
  complete: boolean;
  reason?: string;
  /** Mentions per operation address; an address with none is absent. */
  byAddress: Map<string, { count: number; examples: PathMention[] }>;
}

/** An operation to search for, with what already explains a mention of its path. */
export interface PathMentionTarget {
  /** The operation's address (`POST /v1/orders`), the result key. */
  address: string;
  /** The path with and without its base path; each is searched. */
  paths: readonly string[];
  /** Files whose mentions are explained: the specifications, and files that declare a route for this path. */
  explainedFiles: ReadonlySet<string>;
  /** Lines already counted as matched call sites, as `file:line`. */
  explainedLines: ReadonlySet<string>;
}

const MAX_EXAMPLES = 3;
/** A parameter segment as written in a specification or a route: `{id}`, `:id`, `<id>`. */
const PARAM_SEGMENT = /^(?:\{[^/{}]*\}|:[A-Za-z_][\w-]*|<[^/<>]*>)$/;
/**
 * What a parameter segment matches in source: a template substitution, a placeholder, or one
 * concrete segment. Bounded, so no input makes the pattern slow.
 */
const PLACEHOLDER = String.raw`\$\{[^}\n]{0,200}\}|#\{[^}\n]{0,200}\}|\\\([^)\n]{0,200}\)|\{[^{}/\n]{0,200}\}|:[A-Za-z_][\w-]{0,100}|<[^<>/\n]{0,100}>`;
/** What one concrete segment may hold, minus `extra` (the character a literal after it starts with). */
const plainRun = (extra = '') => String.raw`[^/\s'"\x60?#{}()<>,;:${extra}]{1,200}`;
const PARAM_IN_SOURCE = `(?:${PLACEHOLDER}|${plainRun()})`;
/** Operators that join strings in the languages whose clients the extractor cannot read: `+`, PHP `.`, Lua `..`, VB `&`, Ruby `<<`. */
const JOIN = String.raw`(?:\+|\.\.?(?![\w(])|&(?!&)|<<)`;
/** After the last segment: not more of the path. A trailing `/` that code concatenates onto is a longer path. */
const PATH_END = String.raw`(?=$|[?#'"\x60\s)\],;]|/(?:['"\x60](?!\s*${JOIN})|[?#\s]|$))`;
/** Before a parameter segment: the string ends there and code adds the rest (`'/v1/orders/' + id`). */
const CONCATENATED = String.raw`(?=['"\x60]\s*${JOIN})`;
/**
 * What may stand before the path's first `/`: the start of a string, a substitution's end, a space,
 * a brace-less substitution (`"$baseUrl/v1/orders"`, PHP `"$this->base/v1/orders"`), a format verb
 * (`fmt.Sprintf("%s/v1/orders", base)`, Python `"%(base)s/v1/orders"`), a URL's host
 * (`https://api.example.com/v1/orders`), or leading segments inside a string (`'/api/v1/orders'`). Not a module specifier: `'./orders'`, `'@/pages/orders'`,
 * `"github.com/acme/orders"` and `'fixtures/orders'` are imports and file paths, not requests.
 */
const LEFT = String.raw`(?<=(?:^|[^\w.@$/\\-]|\$[A-Za-z_]\w{0,100}(?:->\w{1,100})?|%(?:\([^)\n]{1,100}\))?[-+#0 ]{0,4}\d{0,4}(?:\.\d{1,4})?[a-zA-Z]|\/\/[^\s'"\x60]{1,500}|['"\x60](?:\/[\w.~%-]{1,100}){1,20})\/)`;
/**
 * A line that mounts a router or sets a route prefix (server code), a browser route, or an import
 * statement (a module specifier, such as `'pages/orders'`): not a request.
 */
const NOT_A_REQUEST = /\.(?:use|mount|route|include_router)\s*\(|\bprefix\s*[=:]|<Route\b|^\s*import\s[^;]*?\bfrom\s*['"]|^\s*import\s*['"]|^\s*(?:const|let|var)\s[^=]{1,200}=\s*require\s*\(\s*['"][^'"]*['"]\s*\)\s*;?\s*$/;


/** A parameter inside a segment that also holds literal text: `{name}.json`, `{id}:cancel`. */
const EMBEDDED_PARAM = /(\{[^/{}]*\}|<[^/<>]*>)/;

/**
 * A pattern for one operation path, or null when the path has no literal segment: a path of
 * parameters only (`/{a}/{b}`) matches almost any URL, so it cannot name a mention. A path of two
 * or more segments also matches without its leading `/` right after a quote or a substitution
 * (`api.post('v1/orders')`, `${env.apiUrl}v1/orders`), as clients with a prefix URL write it; a
 * single segment does not, since `'orders'` is as often a key or a table name.
 */
export function pathPattern(path: string): RegExp | null {
  const segments = path.split(/[?#]/)[0].split('/').filter(Boolean);
  if (!segments.some(s => !PARAM_SEGMENT.test(s))) return null;
  const build = (i: number): string => {
    if (i === segments.length) return PATH_END;
    const seg = segments[i];
    if (PARAM_SEGMENT.test(seg)) return `/(?:${PARAM_IN_SOURCE}${build(i + 1)}|${CONCATENATED})`;
    // Adjacent parameters (`{a}{b}`) are one: two overlapping runs could split a string in
    // quadratically many ways. A parameter's plain run also stops before the next literal's first
    // character, so each split is unique and the match stays linear.
    const parts: Array<{ param: boolean; text: string }> = [];
    for (const piece of seg.split(EMBEDDED_PARAM).filter(Boolean)) {
      const param = new RegExp(`^${EMBEDDED_PARAM.source}$`).test(piece);
      if (param && parts.at(-1)?.param) continue;
      parts.push({ param, text: piece });
    }
    const inSegment = (j: number): string => {
      if (j === parts.length) return build(i + 1);
      if (!parts[j].param) return `${escapeRegExp(parts[j].text)}${inSegment(j + 1)}`;
      const next = parts[j + 1]?.text[0];
      const extra = next ? escapeRegExp(next).replace(/[\]^-]/g, '\\$&') : '';
      // A run of placeholders and maximal plain runs, so `{a}{b}` matches `${a}${b}`: a plain run
      // must end where a plain character cannot follow, so there is one way to split the text.
      const plain = `${plainRun(extra)}(?!${plainRun(extra).replace('{1,200}', '')})`;
      return `(?:(?:${PLACEHOLDER}|${plain}){1,8}${inSegment(j + 1)}|${CONCATENATED})`;
    };
    return `/${inSegment(0)}`;
  };
  const rest = build(0).slice(1);
  // The first `/` is matched before the look-behind, so it runs only where a `/` is.
  const slashed = `\\/${LEFT}${rest}`;
  return new RegExp(segments.length > 1 ? `${slashed}|(?<=['"\\x60}])${rest}` : slashed, 'g');
}

/**
 * Find each target's path mentions that nothing already explains. Never throws: a failure or a
 * limit is an incomplete scan with its reason.
 */
export async function findPathMentions(root: string, targets: readonly PathMentionTarget[], opts: UseScanOptions = {}): Promise<PathMentionScan> {
  const byAddress: PathMentionScan['byAddress'] = new Map();
  const patterns = targets
    .map(t => ({ t, res: [...new Set(t.paths)].map(pathPattern).filter((r): r is RegExp => r !== null) }))
    .filter(p => p.res.length > 0);
  if (patterns.length === 0) return { complete: true, byAddress };
  // Files are read concurrently, so the examples kept are the first by file and line.
  const before = (a: PathMention, b: PathMention) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line);
  const record = (address: string, m: PathMention) => {
    const cur = byAddress.get(address) ?? { count: 0, examples: [] };
    cur.count++;
    if (cur.examples.length < MAX_EXAMPLES || before(m, cur.examples[cur.examples.length - 1]) < 0) {
      cur.examples.push(m);
      cur.examples.sort(before);
      if (cur.examples.length > MAX_EXAMPLES) cur.examples.pop();
    }
    byAddress.set(address, cur);
  };
  const walked = await walkWorkingTree(root, opts, (file, text, timeUp) => {
    const lineStarts = [0];
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lineStarts.push(i + 1);
    const lineOf = (at: number): number => {
      let lo = 0, hi = lineStarts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= at) lo = mid; else hi = mid - 1; }
      return lo;
    };
    for (const { t, res } of patterns) {
      if (t.explainedFiles.has(file)) continue;
      const lines = new Set<number>();
      for (const re of res) {
        const found = new RegExp(re.source, re.flags);
        for (let m = found.exec(text); m; m = found.exec(text)) {
          const late = timeUp();
          if (late) return late;
          lines.add(lineOf(m.index));
        }
      }
      for (const line of [...lines].sort((a, b) => a - b)) {
        if (t.explainedLines.has(`${file}:${line + 1}`)) continue;
        const end = line + 1 < lineStarts.length ? lineStarts[line + 1] - 1 : text.length;
        const source = text.slice(lineStarts[line], end);
        if (NOT_A_REQUEST.test(source)) continue;
        record(t.address, { file, line: line + 1, text: source.trim().slice(0, 160) });
      }
    }
  });
  return walked.complete ? { complete: true, byAddress } : { complete: false, reason: walked.reason, byAddress };
}

/** One clause naming the unmatched mentions of a path, for a reason or a finding. */
export function describePathMentions(found: { count: number; examples: ReadonlyArray<{ file: string; line: number }> }): string {
  const where = found.examples.map(e => `${e.file}:${e.line}`).join(', ');
  return `${found.count} line(s) mention the path without a matched call site (for example ${where})`;
}

/**
 * The search targets for a set of operations. A mention is explained in a specification file (it
 * declares the path), in a file that declares a route for the same path (the server, not a
 * client), on a line already counted as a matched call site, and on a line where the extractor read
 * a call with another known method (a client of a sibling operation on the same path).
 */
export function mentionTargets(
  ops: ReadonlyArray<{ address: string; method: string; path: string; declaredPath: string }>,
  specFiles: Iterable<string>,
  routes: ReadonlyArray<{ path: string; file: string }> | undefined,
  sites: ReadonlyMap<string, ReadonlyArray<{ file: string; line: number }>>,
  normalize: (path: string) => string,
  /** Every call the client extractor read: one with a known, different method is not this operation's client. */
  calls: ReadonlyArray<{ file: string; line: number; method: string }> = [],
): PathMentionTarget[] {
  const specs = new Set(specFiles);
  const byAddress = new Map<string, PathMentionTarget>();
  for (const op of ops) {
    const paths = new Set([op.path, op.declaredPath]);
    const normalized = new Set([...paths].map(normalize));
    const existing = byAddress.get(op.address);
    const explainedFiles = new Set([...specs, ...(existing?.explainedFiles ?? [])]);
    for (const r of routes ?? []) if (normalized.has(normalize(r.path))) explainedFiles.add(r.file);
    const method = op.method.toUpperCase();
    const otherMethod = calls
      .filter(c => c.method !== method && c.method !== '' && c.method !== 'UNKNOWN' && c.method !== 'ALL')
      .map(c => `${c.file}:${c.line}`);
    const explainedLines = new Set([...(existing?.explainedLines ?? []), ...(sites.get(op.address) ?? []).map(s => `${s.file}:${s.line}`), ...otherMethod]);
    byAddress.set(op.address, { address: op.address, paths: [...new Set([...(existing?.paths ?? []), ...paths])], explainedFiles, explainedLines });
  }
  return [...byAddress.values()];
}
