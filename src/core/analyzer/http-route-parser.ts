/**
 * HTTP Route Parser
 *
 * Extracts two complementary sets of data:
 *   1. HTTP CALLS  — fetch/axios/ky/got calls in JS/TS frontend files
 *   2. ROUTE DEFS  — FastAPI / Flask / Django route declarations in Python files
 *
 * These are then matched by `buildHttpEdges()` to create cross-language edges
 * between the frontend files that call an endpoint and the Python handlers that
 * serve it — filling the gap that static import analysis cannot reach.
 *
 * Matching strategy
 * -----------------
 * Routes are normalised to a canonical form before comparison:
 *   - Path parameters are replaced with a placeholder: /items/{id} → /items/:param
 *   - Leading slashes are normalised
 *   - Query strings are stripped from call-site URLs
 *   - Common API prefixes (/api, /api/v1, /v1, …) are tried both with and
 *     without the prefix so that a frontend call to /api/v1/search still matches
 *     a FastAPI router mounted at /search.
 *
 * Confidence levels
 * -----------------
 *   exact   — method + full path match
 *   path    — path matches, method unknown on one side (e.g. bare fetch)
 *   fuzzy   — normalised path matches after prefix stripping
 */

import { extname } from 'node:path';
import { isTestFile } from './test-file.js';
import {
  mapFilesBounded,
  readSourceCapped,
  type OversizedFileObserver,
} from './bounded-file-scan.js';
import { blankCommentsPreservingLayout } from './comment-blanking.js';
import { scanJavaMethodDeclarations } from './java-method-scanner.js';
import { lineFromIndex } from './line-index.js';
import { readNamedChildren } from './ast-children.js';
import { getExceptionParser } from './exception-flow.js';
import { sameNode } from './same-node.js';
import type Parser from 'tree-sitter';
import { extractionBudgetOverrunMs, parseWithBudget, type BudgetableParser } from './extraction-budget.js';

// ============================================================================
// TYPES
// ============================================================================

/** An HTTP call found in a JS/TS source file */
export interface HttpCall {
  /** Absolute path of the file containing the call */
  file: string;
  /** HTTP method, upper-cased. 'UNKNOWN' when it cannot be determined. */
  method: string;
  /** URL as written in source — may be a template literal or variable ref */
  url: string;
  /** Normalised, static portion of the URL (params stripped, prefix removed) */
  normalizedUrl: string;
  /** 1-based source line */
  line: number;
  /** Byte offset of the call expression when the extractor can prove it. */
  offset?: number;
  /** axios / fetch / ky / got / custom */
  client: string;
}

export interface HttpExtractionDegradation {
  file: string;
  reason: 'budget-exceeded' | 'parse-failure' | 'traversal-budget';
  budgetMs?: number;
}

type HttpDegradationObserver = (degradation: HttpExtractionDegradation) => void;

/** A route handler found in a Python source file */
export interface RouteDefinition {
  /** Absolute path of the file containing the handler */
  file: string;
  /** HTTP method, upper-cased */
  method: string;
  /** Path pattern as declared (may contain {param} or <param> placeholders) */
  path: string;
  /** Normalised path for matching */
  normalizedPath: string;
  /** Name of the handler function */
  handlerName: string;
  /** fastapi / flask / django / starlette / express / nestjs / nextjs-app etc. */
  framework: string;
  /** 1-based source line */
  line: number;
  /** Request body type extracted from handler signature, e.g. "CreateUserDto" or "z.infer<typeof schema>" */
  requestBodyType?: string;
  /** Response body type extracted from handler return type annotation, e.g. "User[]" or "void" */
  responseType?: string;
  /** How the contract was sourced */
  contractSource: 'annotation' | 'validator' | 'none';
}

/** A resolved cross-language edge */
export interface HttpEdge {
  /** Absolute path of the JS/TS caller file */
  callerFile: string;
  /** Absolute path of the Python handler file */
  handlerFile: string;
  method: string;
  /** Normalised path used for the match */
  path: string;
  call: HttpCall;
  route: RouteDefinition;
  /** How confident the match is */
  confidence: 'exact' | 'path' | 'fuzzy';
}

// The cross-service HTTP capability surface (which languages contribute client
// call sites / server routes) lives in a dependency-free leaf module so the
// language-support registry can derive its column without importing this module
// (several tests vi.mock it). Re-exported here for the public extraction API.
export {
  HTTP_CLIENT_LANGUAGES,
  HTTP_ROUTE_LANGUAGES,
  CROSS_SERVICE_HTTP_LANGUAGES,
} from './http-capability.js';

// ============================================================================
// NORMALISATION HELPERS
// ============================================================================

/** Common API prefixes that frontends add but backends may not declare */
const API_PREFIXES = [
  '/api/v1', '/api/v2', '/api/v3',
  '/api',
  '/v1', '/v2', '/v3',
];

/**
 * Reduce a URL/path to a comparable canonical form:
 *   - Strip protocol + host if present  (https://example.com/foo → /foo)
 *   - Strip query string and fragment
 *   - Replace path parameters with :param
 *     {id}, :id, <int:id>, <id>  →  :param
 *   - Collapse duplicate slashes
 *   - Remove trailing slash (except root)
 */
export function normalizeUrl(raw: string): string {
  // Remove template-literal variable parts: ${...}
  let url = raw.replace(/\$\{[^}]+\}/g, ':param');

  // Strip protocol + host
  url = url.replace(/^https?:\/\/[^/]+/, '');

  // Strip query string and fragment
  url = url.replace(/[?#].*$/, '');

  // Replace FastAPI / Flask style path params
  url = url.replace(/\{[^}]+\}/g, ':param');   // {item_id}
  url = url.replace(/<[^>]+>/g, ':param');      // <int:item_id>
  url = url.replace(/:[\w]+/g, ':param');       // :item_id  (Express style)

  // Collapse duplicate slashes, ensure leading slash
  url = ('/' + url).replace(/\/+/g, '/');

  // Remove trailing slash unless it IS the root
  if (url.length > 1 && url.endsWith('/')) url = url.slice(0, -1);

  return url.toLowerCase();
}

/**
 * Return all candidate normalised paths to try for a frontend URL.
 * We try both the full path and the path with each known prefix stripped,
 * to handle cases where the backend router is mounted without the prefix.
 */
function candidatePaths(normalizedUrl: string): string[] {
  const candidates = new Set<string>([normalizedUrl]);
  for (const prefix of API_PREFIXES) {
    if (normalizedUrl.startsWith(prefix + '/') || normalizedUrl === prefix) {
      candidates.add(normalizedUrl.slice(prefix.length) || '/');
    }
  }
  return Array.from(candidates);
}

// ============================================================================
// HTTP CALL EXTRACTION  (JS / TS)
// ============================================================================



/**
 * Extract all HTTP calls from a JavaScript or TypeScript source file.
 */
export async function extractHttpCalls(
  filePath: string,
  residentSource?: string,
  onDegraded?: HttpDegradationObserver,
): Promise<HttpCall[]> {
  const ext = extname(filePath).toLowerCase();
  if (!['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.pyw', '.go'].includes(ext)) return [];

  const content = residentSource ?? await readSourceCapped(filePath);
  if (content === null) return [];
  // The AST extractors are the authority for syntax/binding correctness, but a
  // repository-wide HTTP pass should not pay for a second parse of every unrelated
  // Python/Go file. These token checks may over-admit strings/comments (only costing
  // a parse); they can never create an edge because the AST pass still decides.
  if (ext === '.py' || ext === '.pyw') {
    if (!content.includes('requests') && !content.includes('httpx')) return [];
    return extractPythonHttpCalls(filePath, content, onDegraded);
  }
  if (ext === '.go') {
    if (!content.includes('net/http')) return [];
    return extractGoHttpCalls(filePath, content, onDegraded);
  }

  // Nothing to find without a client name: a repository-wide pass should not parse every
  // unrelated file. The check may over-admit (a name in a string or a comment only costs a
  // parse); it can never create an edge, because the syntax reader still decides.
  if (!JS_CLIENT_NAME_PATTERN.test(content)) return [];
  // Only the extensions admitted above reach here; `.tsx`/`.jsx` select the TSX grammar inside
  // `getExceptionParser`, which reads the path.
  const language = ext === '.ts' || ext === '.tsx' ? 'TypeScript' : 'JavaScript';
  const parser = await getExceptionParser(language, filePath);
  if (!parser) return [];
  let root: SyntaxNode;
  try {
    root = parseWithBudget(parser as unknown as BudgetableParser<Parser.Tree>, content).rootNode;
  } catch (error) {
    const budgetMs = extractionBudgetOverrunMs((error as Error).message);
    onDegraded?.({ file: filePath, reason: budgetMs === undefined ? 'parse-failure' : 'budget-exceeded', ...(budgetMs === undefined ? {} : { budgetMs }) });
    return [];
  }
  return extractJsHttpCallsFromRoot(filePath, root, onDegraded);
}

/**
 * The only names {@link extractJsHttpCallsFromRoot} can match, as a text test. A file without
 * one cannot hold a client call, so a caller that already has the file's text may skip the
 * reader's three tree walks entirely — ~4x the reader's cost over a whole repository. The test
 * is a safe SUPERSET: it may admit a name in a string or a comment (costing only a walk), and
 * can never hide a call, because every branch of the reader keys on one of these identifiers.
 */
export const JS_CLIENT_NAME_PATTERN = /\b(?:fetch|axios|ky|got)\b/;

type SyntaxNode = Parser.SyntaxNode;
const MAX_HTTP_AST_DEPTH = 512;
const MAX_HTTP_AST_NODES = 250_000;

function httpAstWithinTraversalBudget(root: SyntaxNode): boolean {
  const stack: Array<{ node: SyntaxNode; depth: number }> = [{ node: root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > MAX_HTTP_AST_DEPTH || ++visited > MAX_HTTP_AST_NODES) return false;
    // ONE read of the children getter — see `readNamedChildren`. Re-reading it per child made
    // this walk O(k²) on a wide node, and a generated `[]byte{…}` literal of a few thousand
    // elements is exactly that node.
    const kids = readNamedChildren(node);
    for (let i = kids.length - 1; i >= 0; i--) {
      stack.push({ node: kids[i], depth: depth + 1 });
    }
  }
  return true;
}
type PythonBinding = 'requests-module' | 'httpx-module' | 'requests-client' | 'httpx-client' | 'invalid';
interface BindingEvent { name: string; index: number; binding: PythonBinding }
interface PythonScope { node: SyntaxNode; parent?: PythonScope; kind?: 'class'; locals: Set<string>; events: BindingEvent[] }

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

function staticString(node: SyntaxNode | undefined, language: 'Python' | 'Go'): string | undefined {
  if (!node) return undefined;
  if (language === 'Go') {
    if (node.type === 'raw_string_literal') return node.text.slice(1, -1);
    if (node.type !== 'interpreted_string_literal') return undefined;
    const raw = node.text.slice(1, -1);
    // Decoding arbitrary Go escapes incorrectly could invent a path. HTTP literals
    // normally need none; reject them conservatively rather than guess.
    return raw.includes('\\') ? undefined : raw;
  }
  if (node.type !== 'string' || node.namedChildren.some(c => c.type === 'interpolation')) return undefined;
  const match = node.text.match(/^([rRuUbBfF]*)(['"])([\s\S]*)\2$/);
  if (!match || /f/i.test(match[1]) || match[3].includes('\\')) return undefined;
  return match[3];
}

function pythonAttribute(node: SyntaxNode | undefined): { receiver: string; member: string } | undefined {
  if (node?.type !== 'attribute' || node.namedChildren.length < 2) return undefined;
  const receiver = node.namedChildren[0];
  const member = node.namedChildren.at(-1)!;
  if (receiver.type !== 'identifier' || member.type !== 'identifier') return undefined;
  return { receiver: receiver.text, member: member.text };
}

function assignmentTargets(node: SyntaxNode): string[] {
  const left = node.childForFieldName('left') ?? node.namedChildren[0];
  if (!left) return [];
  if (left.type === 'identifier') return [left.text];
  return left.namedChildren.filter(c => c.type === 'identifier').map(c => c.text);
}

function resolvePython(scope: PythonScope, name: string, at: number): PythonBinding | undefined {
  let current: PythonScope | undefined = scope;
  const origin = scope;
  while (current) {
    // A method does not close over its class namespace. Class attributes require
    // `C.name`/`self.name`, so an unqualified import here is not visible below.
    if (current.kind === 'class' && current !== origin) { current = current.parent; continue; }
    const local = current.locals.has(name);
    const event = current.events.filter(e => e.name === name && e.index < at).at(-1);
    if (event) return event.binding === 'invalid' ? undefined : event.binding;
    if (local) return undefined;
    current = current.parent;
  }
  return undefined;
}

function pythonKeywordArgument(args: SyntaxNode | undefined, name: string): SyntaxNode | undefined {
  const keyword = args?.namedChildren.find(child => {
    if (child.type !== 'keyword_argument') return false;
    const key = child.childForFieldName('name') ?? child.namedChildren[0];
    return key?.text === name;
  });
  return keyword?.childForFieldName('value') ?? keyword?.namedChildren.at(-1);
}

/** AST-backed lower-bound extraction. Parsing, rather than masking regexes, keeps
 * comments/docstrings/ordinary strings out of the call stream and preserves exact offsets. */
async function extractPythonHttpCalls(filePath: string, content: string, onDegraded?: HttpDegradationObserver): Promise<HttpCall[]> {
  const parser = await getExceptionParser('Python', filePath);
  if (!parser) return [];
  let root: SyntaxNode;
  try {
    root = parseWithBudget(parser as unknown as BudgetableParser<Parser.Tree>, content).rootNode;
  } catch (error) {
    const budgetMs = extractionBudgetOverrunMs((error as Error).message);
    onDegraded?.({ file: filePath, reason: budgetMs === undefined ? 'parse-failure' : 'budget-exceeded', ...(budgetMs === undefined ? {} : { budgetMs }) });
    return [];
  }
  return extractPythonHttpCallsFromRoot(filePath, root);
}

export function extractPythonHttpCallsFromRoot(filePath: string, root: SyntaxNode, onDegraded?: HttpDegradationObserver): HttpCall[] {
  if (root.hasError) { onDegraded?.({ file: filePath, reason: 'parse-failure' }); return []; }
  if (!httpAstWithinTraversalBudget(root)) { onDegraded?.({ file: filePath, reason: 'traversal-budget' }); return []; }
  const rootScope: PythonScope = { node: root, locals: new Set(), events: [] };
  const scopes = new Map<number, PythonScope>([[root.startIndex, rootScope]]);

  const buildScopes = (node: SyntaxNode, scope: PythonScope): void => {
    let active = scope;
    if (node !== root && node.type === 'class_definition') {
      active = { node, parent: scope, kind: 'class', locals: new Set(), events: [] };
      scopes.set(node.startIndex, active);
    } else if (node !== root && (node.type === 'function_definition' || node.type === 'lambda')) {
      active = { node, parent: scope, locals: new Set(), events: [] };
      scopes.set(node.startIndex, active);
      const params = node.childForFieldName('parameters');
      if (params) for (const id of params.namedChildren) {
        const name = id.type === 'identifier' ? id.text : id.namedChildren.find(c => c.type === 'identifier')?.text;
        if (name) active.locals.add(name);
      }
    }
    if (node.type === 'import_statement') {
      const conditional = (() => {
        let parent = node.parent;
        while (parent && !sameNode(parent, active.node)) {
          if (['if_statement', 'for_statement', 'while_statement', 'try_statement', 'match_statement'].includes(parent.type)) return true;
          parent = parent.parent;
        }
        return false;
      })();
      for (const item of node.namedChildren) {
        const source = item.type === 'aliased_import' ? item.namedChildren[0]?.text : item.text;
        const alias = item.type === 'aliased_import' ? item.namedChildren.at(-1)?.text : source?.split('.')[0];
        if (alias) {
          active.locals.add(alias);
          const binding = !conditional && (source === 'requests' || source === 'httpx')
            ? `${source}-module` as PythonBinding
            : 'invalid';
          active.events.push({ name: alias, index: node.startIndex, binding });
        }
      }
    } else if (node.type === 'import_from_statement') {
      // Any imported name can shadow a previously proven HTTP binding. Direct
      // function imports are not modeled as clients, so record invalidations.
      for (const item of node.namedChildren.slice(1)) {
        const alias = item.type === 'aliased_import' ? item.namedChildren.at(-1)?.text : item.text;
        if (alias && /^\w+$/.test(alias)) {
          active.locals.add(alias);
          active.events.push({ name: alias, index: node.startIndex, binding: 'invalid' });
        }
      }
    } else if (node.type === 'assignment' || node.type === 'named_expression') {
      const targets = assignmentTargets(node);
      const right = node.childForFieldName('right') ?? node.namedChildren.at(-1);
      let binding: PythonBinding = 'invalid';
      if (right?.type === 'call') {
        const attr = pythonAttribute(right.childForFieldName('function') ?? right.namedChildren[0]);
        if (attr && ((attr.member === 'Session') || (attr.member === 'Client'))) {
          const owner = resolvePython(active, attr.receiver, node.startIndex);
          if (owner === 'requests-module' && attr.member === 'Session') binding = 'requests-client';
          if (owner === 'httpx-module' && attr.member === 'Client') binding = 'httpx-client';
        }
      }
      for (const name of targets) {
        active.locals.add(name);
        active.events.push({ name, index: node.startIndex, binding });
      }
    } else if (node.type === 'with_item') {
      const pattern = node.namedChildren.find(c => c.type === 'as_pattern');
      const value = pattern?.namedChildren[0];
      const aliasNode = pattern?.childForFieldName('alias') ?? pattern?.namedChildren.at(-1);
      const alias = aliasNode?.type === 'identifier'
        ? aliasNode
        : aliasNode?.namedChildren.find(c => c.type === 'identifier');
      if (value?.type === 'call' && alias) {
        const attr = pythonAttribute(value.childForFieldName('function') ?? value.namedChildren[0]);
        const owner = attr ? resolvePython(active, attr.receiver, node.startIndex) : undefined;
        if (owner === 'httpx-module' && attr?.member === 'AsyncClient') {
          active.locals.add(alias.text);
          active.events.push({ name: alias.text, index: node.startIndex, binding: 'httpx-client' });
          const withStatement = node.parent?.parent;
          if (withStatement?.type === 'with_statement') {
            active.events.push({ name: alias.text, index: withStatement.endIndex, binding: 'invalid' });
          }
        }
      }
    }
    for (const child of node.namedChildren) buildScopes(child, active);
  };
  buildScopes(root, rootScope);
  for (const scope of scopes.values()) scope.events.sort((a, b) => a.index - b.index);

  const calls: HttpCall[] = [];
  const visit = (node: SyntaxNode, scope: PythonScope): void => {
    const nested = scopes.get(node.startIndex);
    const active = nested ?? scope;
    if (node.type === 'call') {
      const attr = pythonAttribute(node.childForFieldName('function') ?? node.namedChildren[0]);
      const args = node.childForFieldName('arguments') ?? node.namedChildren.find(c => c.type === 'argument_list');
      const values = args?.namedChildren.filter(c => c.type !== 'keyword_argument') ?? [];
      if (attr) {
        const binding = resolvePython(active, attr.receiver, node.startIndex);
        const client = binding?.startsWith('requests') ? 'requests' : binding?.startsWith('httpx') ? 'httpx' : undefined;
        let method: string | undefined;
        let urlNode: SyntaxNode | undefined;
        if (HTTP_METHODS.has(attr.member.toLowerCase())) {
          method = attr.member.toUpperCase();
          urlNode = values[0] ?? pythonKeywordArgument(args, 'url');
        } else if (attr.member === 'request') {
          method = staticString(values[0] ?? pythonKeywordArgument(args, 'method'), 'Python')?.toUpperCase();
          urlNode = values[1] ?? pythonKeywordArgument(args, 'url');
        }
        const rawUrl = staticString(urlNode, 'Python');
        if (client && method && HTTP_METHODS.has(method.toLowerCase()) && rawUrl !== undefined) {
          calls.push({ file: filePath, method, url: rawUrl, normalizedUrl: normalizeUrl(rawUrl), line: node.startPosition.row + 1, offset: node.startIndex, client });
        }
      }
    }
    for (const child of node.namedChildren) visit(child, active);
  };
  visit(root, rootScope);
  return calls;
}

// ── JS / TS client calls, read from the syntax tree ─────────────────────────
// (change: parse-clients-and-types-from-syntax, analyzer/HttpClientCallsAreReadFromSyntax)
//
// The text rules this replaces read a `fetch` options object as `[^}]{0,4000}` and an axios
// config as `[^}]{0,400}`, so the first nested brace ended the options: a call with a
// `headers: { … }` object was not found AT ALL, and an agent asked who calls an endpoint was
// told, four times out of four, that nothing did. Parsing also keeps a call written inside an
// ordinary string or a comment out of the stream, which a mask over text cannot do.

/** Objects whose HTTP-method members are a client call: `axios.get(…)`, `ky.post(…)`. */
const JS_CLIENT_RECEIVERS = new Set(['axios', 'ky', 'got']);

/** What a reader could learn about a call's options object. */
type JsOptions =
  | { kind: 'absent' }
  | { kind: 'unreadable' }
  /**
   * `incomplete`: a spread dropped the keys before it, so a MISSING key proves nothing.
   * `shadowable`: the keys written before that spread — named, but not proven.
   */
  | { kind: 'object'; props: ReadonlyMap<string, SyntaxNode>; shadowable: ReadonlyMap<string, SyntaxNode>; incomplete: boolean };

/** The literal text of a string or template-literal node, as written; undefined otherwise. */
function jsLiteralText(node: SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type !== 'string' && node.type !== 'template_string') return undefined;
  if (node.text.length < 2) return undefined;
  const inner = node.text.slice(1, -1);
  // An escape would have to be decoded to know the path, and decoding it wrongly would invent
  // one. A `${…}` hole is kept as written: `normalizeUrl` turns it into a path parameter.
  return inner.includes('\\') ? undefined : inner;
}

/** A string whose value is fully static (no interpolation), for a method name. */
function jsStaticString(node: SyntaxNode | null | undefined): string | undefined {
  const text = jsLiteralText(node);
  return text === undefined || text.includes('${') ? undefined : text;
}

/** An expression with its type-only and grouping wrappers removed. */
function unwrapJsExpression(node: SyntaxNode | null | undefined): SyntaxNode | null | undefined {
  let current = node;
  // `as const`, `satisfies RequestInit`, `(…)` and `…!` do not change the value, and all four
  // are the idiomatic way to write a typed options object.
  const wrappers = new Set(['as_expression', 'satisfies_expression', 'parenthesized_expression', 'non_null_expression']);
  for (let depth = 0; current && wrappers.has(current.type) && depth < 8; depth++) {
    current = readNamedChildren(current)[0];
  }
  return current;
}

/**
 * The top-level properties of an object literal, or undefined when a reader cannot list them.
 * A spread is not fatal — a later literal key wins over anything the spread could have set — so
 * the keys AFTER the last spread are definitive and the keys before it are dropped. `incomplete`
 * then says the absence of a key proves nothing, so a missing `method` is UNKNOWN rather than the
 * standard's GET default. A computed key (`{ [k]: v }`) is read the same way: it is not a key
 * until it runs, and it could set any key, so it shadows what came before it instead of throwing
 * the whole config away — which used to drop an axios config call with no disclosure at all.
 */
function jsObjectProps(node: SyntaxNode | null | undefined): { props: Map<string, SyntaxNode>; shadowable: Map<string, SyntaxNode>; incomplete: boolean } | undefined {
  if (node?.type !== 'object') return undefined;
  let props = new Map<string, SyntaxNode>();
  const shadowable = new Map<string, SyntaxNode>();
  let incomplete = false;
  for (const member of readNamedChildren(node)) {
    if (member.type === 'comment') continue;
    const shadowEverythingSoFar = (): void => {
      // The spread (or computed key) could replace any key written before it, so those keys move
      // to `shadowable`: not proven, but still the only URL the file names. Dropping them
      // silently lost the whole call — the very loss this reader exists to fix.
      for (const [k, v] of props) shadowable.set(k, v);
      props = new Map();
      incomplete = true;
    };
    if (member.type === 'spread_element') {
      shadowEverythingSoFar();
      continue;
    }
    if (member.type === 'shorthand_property_identifier' || member.type === 'shorthand_property_identifier_pattern') {
      props.set(member.text, member);
      continue;
    }
    if (member.type !== 'pair' && member.type !== 'method_definition') return undefined;
    const key = member.childForFieldName('key');
    if (!key) return undefined;
    // A computed key whose expression is a static string IS that key: `{ ['url']: '/x' }` is
    // `{ url: '/x' }`, and dropping it lost the whole call with no disclosure.
    const keyNode = key.type === 'computed_property_name' ? readNamedChildren(key)[0] ?? key : key;
    const name = keyNode.type === 'property_identifier' || keyNode.type === 'number'
      ? keyNode.text
      // A template with no `${…}` hole is a static string (`jsStaticString` rejects one that has
      // a hole), so `` { [`url`]: '/x' } `` is `{ url: '/x' }` — dropping it lost the whole call.
      : keyNode.type === 'string' || keyNode.type === 'template_string' ? jsStaticString(keyNode) : undefined;
    if (name === undefined) { shadowEverythingSoFar(); continue; }
    props.set(name, member.childForFieldName('value') ?? member);
  }
  return { props, shadowable, incomplete };
}

/** Every binding of a name in the file, and the `const name = { … }` objects among them. */
interface JsBindings {
  /** How many times a name is bound anywhere in the file (a parameter counts). */
  counts: ReadonlyMap<string, number>;
  /** `const name = { … }`, by name. */
  constObjects: ReadonlyMap<string, SyntaxNode>;
  /**
   * Where the file declares a name as its own function, class or variable: the source range of the
   * scope each declaration governs, by name. An IMPORT is not a declaration of this kind (ofetch's
   * `$fetch` is the client, not a wrapper), and neither is an AMBIENT declaration
   * (`declare const $fetch` is the ordinary way to name an existing global, and treating it as the
   * file's own wrapper suppressed a real finding).
   *
   * A file that declares `fetch` or `$fetch` over the range a call sits in calls ITS OWN wrapper,
   * whose options are not proven to be `RequestInit`, so that call's method is not read. The RANGE
   * is what makes the answer right in both directions: a file-wide name count made an unrelated
   * `function helper(fetch)` demote a real platform `fetch` elsewhere in the file, and a
   * module-level-only test let a wrapper declared AND called inside one function read as the
   * platform `fetch` — stating a method the wrapper never sends.
   */
  declarationScopes: ReadonlyMap<string, ReadonlyArray<readonly [number, number]>>;
}

/** The node types that open a lexical scope in JavaScript and TypeScript. */
const JS_SCOPE_NODES = new Set([
  'program', 'statement_block', 'function_declaration', 'function_expression', 'generator_function',
  'generator_function_declaration', 'arrow_function', 'method_definition', 'class_body',
  'for_statement', 'for_in_statement', 'catch_clause', 'switch_body',
]);

/**
 * The scopes a `var` reaches: it is FUNCTION-scoped, so a `var` written inside an `if` block, a
 * loop or a `switch` is in scope for the whole function, including the lines before it. Reading it
 * as block-scoped left a hoisted wrapper looking like the platform `fetch` on the line that calls
 * it — the standard's method stated as fact about a wrapper that never sends it.
 */
const JS_FUNCTION_SCOPE_NODES = new Set([
  'program', 'function_declaration', 'function_expression', 'generator_function',
  'generator_function_declaration', 'arrow_function', 'method_definition',
  // A `var` is hoisted to its enclosing FUNCTION, and a namespace body or a `static {}` block is
  // one such boundary: without them the walk ran to `program` and gave the binding whole-file
  // scope, so a genuine platform `fetch` elsewhere in the file read as that wrapper.
  'internal_module', 'module', 'class_static_block',
]);

function collectJsBindings(root: SyntaxNode): JsBindings {
  const counts = new Map<string, number>();
  const constObjects = new Map<string, SyntaxNode>();
  const declarationScopes = new Map<string, Array<readonly [number, number]>>();
  const bind = (name: string): void => { counts.set(name, (counts.get(name) ?? 0) + 1); };
  const bindPattern = (node: SyntaxNode | null | undefined): void => {
    if (!node) return;
    if (node.type === 'identifier' || node.type === 'shorthand_property_identifier_pattern') { bind(node.text); return; }
    for (const child of readNamedChildren(node)) bindPattern(child);
  };
  /**
   * The range of the scope a declaration at `node` governs, or undefined for an ambient one.
   * A `declare const` / `declare function` names a global that already exists; it is not a
   * wrapper the file wrote.
   */
  const scopeRangeFrom = (
    start: SyntaxNode,
    scopes: ReadonlySet<string> = JS_SCOPE_NODES,
  ): readonly [number, number] | undefined => {
    for (let p: SyntaxNode | null = start; p; p = p.parent) {
      if (p.type === 'ambient_declaration') return undefined;
      if (scopes.has(p.type)) return [p.startIndex, p.endIndex] as const;
    }
    return [root.startIndex, root.endIndex] as const;
  };
  const declare = (
    node: SyntaxNode | null | undefined,
    /**
     * Where to start walking UP for the scope the declaration governs, inclusive. A binding's own
     * node is the right place to start — a catch parameter's scope IS the catch clause, a
     * parameter's is the function — while a function or class declaration's NAME belongs to the
     * scope AROUND it (it is hoisted), so those pass the declaration's parent.
     */
    owner: SyntaxNode,
    scopes?: ReadonlySet<string>,
  ): void => {
    if (!node) return;
    const range = scopeRangeFrom(owner, scopes);
    if (!range) return;
    if (node.type === 'identifier' || node.type === 'shorthand_property_identifier_pattern') {
      const at = declarationScopes.get(node.text);
      if (at) at.push(range); else declarationScopes.set(node.text, [range]);
      return;
    }
    for (const child of readNamedChildren(node)) declare(child, owner, scopes);
  };
  const visit = (node: SyntaxNode): void => {
    if (node.type === 'variable_declarator') {
      const name = node.childForFieldName('name');
      const value = unwrapJsExpression(node.childForFieldName('value'));
      bindPattern(name);
      // `var` reaches the whole function; `let` and `const` only their block.
      declare(name, node, node.parent?.type === 'variable_declaration' ? JS_FUNCTION_SCOPE_NODES : undefined);
      // `const` only: a `let`/`var` of the same shape can be reassigned before the call.
      if (name?.type === 'identifier' && value?.type === 'object' && node.parent?.type === 'lexical_declaration'
        && node.parent.text.startsWith('const')) {
        constObjects.set(name.text, value);
      }
    } else if (node.type === 'required_parameter' || node.type === 'optional_parameter') {
      // A PARAMETER named `fetch` is a wrapper for every call inside its own function: its
      // argument is whatever the caller passed, never proven to be `RequestInit`. Counting it
      // without declaring it left `wrapper(fetch) { fetch('/orders', { method: 'POST' }) }`
      // reported as a platform POST, and its body checked against that operation.
      const pattern = node.childForFieldName('pattern');
      bindPattern(pattern);
      declare(pattern, pattern ?? node);
    } else if (node.type === 'formal_parameters' || node.type === 'arrow_function') {
      // An arrow's single unparenthesized parameter is an identifier child of the arrow.
      for (const child of readNamedChildren(node)) {
        if (child.type === 'identifier' || child.type === 'object_pattern' || child.type === 'array_pattern') {
          bindPattern(child);
          declare(child, child);
        }
      }
    } else if (node.type === 'assignment_expression') {
      bindPattern(node.childForFieldName('left'));
    } else if (node.type === 'for_in_statement') {
      // `for (const x of xs)` and `for (const [x] of xs)` hold no `variable_declarator`, so
      // without this the loop variable is invisible and an unrelated module `const` of the
      // same name reads as the only binding — which would invent the method of `fetch(u, x)`.
      const left = node.childForFieldName('left');
      bindPattern(left);
      declare(left, left ?? node);
    } else if (node.type === 'catch_clause') {
      const caught = node.childForFieldName('parameter');
      bindPattern(caught);
      declare(caught, caught ?? node);
      for (const child of readNamedChildren(node)) {
        if (child.type === 'identifier' || child.type === 'object_pattern' || child.type === 'array_pattern') {
          bindPattern(child);
          declare(child, child);
        }
      }
    } else if (node.type === 'import_specifier' || node.type === 'namespace_import' || node.type === 'import_clause') {
      for (const child of readNamedChildren(node)) if (child.type === 'identifier') bind(child.text);
    } else if (node.type === 'function_declaration' || node.type === 'class_declaration') {
      const name = node.childForFieldName('name');
      if (name) { bind(name.text); declare(name, node.parent ?? node); }
    }
    for (const child of readNamedChildren(node)) visit(child);
  };
  visit(root);
  return { counts, constObjects, declarationScopes };
}

/**
 * The options an argument holds. An identifier is followed only when the file binds that name
 * exactly once, as a `const` object literal — so the object read IS the object passed.
 */
function jsOptionsOf(rawArg: SyntaxNode | null | undefined, bindings: JsBindings): JsOptions {
  if (!rawArg) return { kind: 'absent' };
  const arg = unwrapJsExpression(rawArg);
  if (arg?.type === 'object') {
    const read = jsObjectProps(arg);
    return read ? { kind: 'object', props: read.props, shadowable: read.shadowable, incomplete: read.incomplete } : { kind: 'unreadable' };
  }
  if (arg?.type === 'identifier') {
    const target = bindings.counts.get(arg.text) === 1 ? bindings.constObjects.get(arg.text) : undefined;
    const read = target ? jsObjectProps(target) : undefined;
    return read ? { kind: 'object', props: read.props, shadowable: read.shadowable, incomplete: read.incomplete } : { kind: 'unreadable' };
  }
  return { kind: 'unreadable' };
}

/**
 * The method a call's options declare. No options, or options without a `method`, is `GET` —
 * the Fetch standard's default, and axios's. Options a reader cannot list, or a `method` that
 * is not a static string, is `UNKNOWN`: it names a consumer, matches any method of the path,
 * and makes no payload finding.
 */
function jsMethodOf(options: JsOptions): string {
  if (options.kind === 'absent') return 'GET';
  if (options.kind === 'unreadable') return 'UNKNOWN';
  const method = options.props.get('method');
  // A spread dropped the keys before it, so a missing `method` is not a proven absence.
  if (!method) return options.incomplete ? 'UNKNOWN' : 'GET';
  const text = jsStaticString(method);
  return text && HTTP_METHODS.has(text.toLowerCase()) ? text.toUpperCase() : 'UNKNOWN';
}

/**
 * The URL an axios config names, and whether the config PROVES it.
 *
 * A `url` written before a spread is not proven — the spread may replace it — so it is read only
 * to NAME the consumer, and the whole call is then `UNKNOWN`: a `method` written after the spread
 * IS proven, but stating it beside an unproven URL would read as a proven call to a path the file
 * does not prove. A `url` written after the spread that is not a literal proves the URL is
 * something else, so the shadowed literal is dead and NO url is returned — reading it would state
 * a path the file itself rules out.
 */
function jsConfigUrl(options: JsOptions): { url: string; proven: boolean } | undefined {
  if (options.kind !== 'object') return undefined;
  if (options.props.has('url')) {
    const text = jsLiteralText(options.props.get('url'));
    return text === undefined ? undefined : { url: text, proven: true };
  }
  const shadowed = jsLiteralText(options.shadowable.get('url'));
  return shadowed === undefined ? undefined : { url: shadowed, proven: false };
}

/** The receiver and member of `a.b`, when the member is a plain property name. */
function jsMember(node: SyntaxNode | null | undefined): { receiver: string; member: string } | undefined {
  // `window['fetch'](…)` and `` window[`fetch`](…) `` are the same call written with an index. A
  // STATIC string index names the member exactly, and dropping the whole call lost a provable
  // platform `fetch` with a literal body — reported as nothing at all.
  if (node?.type === 'subscript_expression') {
    const object = node.childForFieldName('object');
    const index = node.childForFieldName('index');
    const name = index && (index.type === 'string' || index.type === 'template_string')
      ? jsStaticString(index) : undefined;
    return object && name !== undefined ? { receiver: object.text, member: name } : undefined;
  }
  if (node?.type !== 'member_expression') return undefined;
  const object = node.childForFieldName('object');
  const property = node.childForFieldName('property');
  if (!object || property?.type !== 'property_identifier') return undefined;
  return { receiver: object.text, member: property.text };
}

/**
 * The client a receiver names, or undefined. A receiver need not be one token: `this.$axios`
 * (Vue/Nuxt), `$axios`, `client.axios` and `this.axios` are all the client, and the plain-text
 * regexes this reader replaced matched every one of them. Only a dotted path of plain names is
 * accepted — a call or an index in the receiver is not a name this reader can resolve.
 */
function jsClientOf(rawReceiver: string): string | undefined {
  // A formatter breaks a long chain right at the dot, and the node's text keeps the newline.
  const receiver = rawReceiver.replace(/\s+/g, '');
  if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(receiver)) return undefined;
  const last = receiver.split('.').at(-1)!.replace(/^\$/, '');
  return JS_CLIENT_RECEIVERS.has(last) ? last : undefined;
}

/**
 * The receivers of the PLATFORM `fetch`. The payload reader keeps the same list under the same
 * name, and `payload-literal.test.ts` fails if the two ever differ: this reader states a method
 * by reading the second argument as `RequestInit`, and a reader that called the same argument a
 * wrapper's would show the agent a false reason. The list is NOT imported across the two,
 * because Pass-1 extraction's import closure is what keys the fact cache (`STAMP_ROOTS` in
 * `pass1-fact-cache.ts`), and reaching into the contract services would put every edit there in
 * every repository's re-extract.
 */
export const PLATFORM_FETCH_RECEIVERS: ReadonlySet<string> = new Set(['window', 'globalThis', 'self', 'global']);

/** AST-backed `fetch` / axios / ky / got extraction for one parsed JS or TS file. */
export function extractJsHttpCallsFromRoot(filePath: string, root: SyntaxNode, onDegraded?: HttpDegradationObserver): HttpCall[] {
  // A syntax error does NOT throw the file away. The grammar in use reports `hasError` on
  // ordinary code — an `import('./m.js').T` type query, and every JSX element in a plain `.js`
  // file, which is parsed with the non-JSX grammar — and the rest of Pass-1 reads those trees
  // happily. Returning [] here zeroed the HTTP facts of 4.7% of this repository's own `.ts`
  // files. What is recovered is every call OUTSIDE the unparsed region; a call written inside
  // it (a `fetch` inside JSX in a `.js` file) is still not seen, which is why the error is
  // DISCLOSED: the list is a lower bound, never a proven absence.
  if (root.hasError) onDegraded?.({ file: filePath, reason: 'parse-failure' });
  if (!httpAstWithinTraversalBudget(root)) { onDegraded?.({ file: filePath, reason: 'traversal-budget' }); return []; }
  // Deferred: this walk costs about as much as the call walk, and over this repository only 15
  // of the 161 files a client name admits hold a client call at all — the rest never need it.
  let memo: JsBindings | undefined;
  const bindings = (): JsBindings => (memo ??= collectJsBindings(root));
  const calls: HttpCall[] = [];
  /**
   * `anchor` is the token the call's offset must point at, because a later reader scans the
   * source text from it: `readCallBody` reads the characters BEFORE the offset to tell the
   * platform `fetch` from a wrapper, and the characters after it to read `axios.post`. So a
   * `fetch` call is anchored at its own `fetch` token (`window.fetch` at `fetch`), and an
   * `axios`/`ky`/`got` call at its receiver.
   */
  const record = (anchor: SyntaxNode, client: string, method: string, rawUrl: string): void => {
    calls.push({
      file: filePath,
      method,
      url: rawUrl,
      normalizedUrl: normalizeUrl(rawUrl),
      line: anchor.startPosition.row + 1,
      offset: anchor.startIndex,
      client,
    });
  };
  const visit = (node: SyntaxNode): void => {
    if (node.type === 'call_expression') {
      const callee = node.childForFieldName('function');
      const args = readNamedChildren(node.childForFieldName('arguments') ?? node).filter(a => a.type !== 'comment');
      const member = jsMember(callee);
      // `$fetch` is Nuxt 3 / ofetch's client and takes the same `{ method }` options. Without
      // it a whole framework's calls were lost with no disclosure, because the plain-text rules
      // this reader replaced matched `fetch(` across the `$`.
      const fetchName = (text: string | undefined): boolean => text === 'fetch' || text === '$fetch';
      // A file that declares `fetch`/`$fetch` at MODULE LEVEL calls ITS OWN wrapper, whose
      // options are not proven to be `RequestInit`: `fetch(u, { verb: 'POST' })` used to be
      // recorded as `GET` as fact, by applying the standard's default to an object that is not
      // the standard's. An IMPORT of the name (ofetch's `$fetch`) is the client, not a wrapper,
      // and neither is a parameter or a local of some other function in the same file.
      const ownWrapper = (text: string | undefined, at: number): boolean =>
        text !== undefined
        && (bindings().declarationScopes.get(text) ?? []).some(([from, to]) => at >= from && at < to);
      const bareFetch = callee?.type === 'identifier' && fetchName(callee.text)
        && !ownWrapper(callee.text, node.startIndex);
      const globalFetch = fetchName(member?.member) && PLATFORM_FETCH_RECEIVERS.has(member!.receiver.replace(/\s+/g, ''));
      const fetchToken = fetchName(member?.member) ? callee?.childForFieldName('property') : callee;
      if (bareFetch || globalFetch) {
        const url = jsLiteralText(args[0]);
        if (url !== undefined) record(fetchToken ?? node, 'fetch', jsMethodOf(jsOptionsOf(args[1], bindings())), url);
      } else if (fetchName(member?.member) || (callee?.type === 'identifier' && fetchName(callee.text))) {
        // A wrapper around `fetch`: its second argument is not proven to be `RequestInit` and
        // the wrapper may send a method of its own, so the method is NOT read. It still names
        // a consumer of the path. `UNKNOWN` then matches every method declared on that path,
        // which is a disclosed over-approximation — not a method stated as fact.
        const url = jsLiteralText(args[0]);
        if (url !== undefined) record(fetchToken ?? node, 'fetch', 'UNKNOWN', url);
      } else if (callee?.type === 'identifier' && callee.text === 'axios') {
        const options = jsOptionsOf(args[0], bindings());
        const config = jsConfigUrl(options);
        if (config) record(node, 'axios', config.proven ? jsMethodOf(options) : 'UNKNOWN', config.url);
      } else if (member && jsClientOf(member.receiver) !== undefined) {
        const client = jsClientOf(member.receiver)!;
        if (client === 'axios' && member.member === 'request') {
          const options = jsOptionsOf(args[0], bindings());
          const config = jsConfigUrl(options);
          if (config) record(node, 'axios', config.proven ? jsMethodOf(options) : 'UNKNOWN', config.url);
        } else if (HTTP_METHODS.has(member.member.toLowerCase())) {
          const url = jsLiteralText(args[0]);
          if (url !== undefined) record(node, client, member.member.toUpperCase(), url);
        }
      }
    }
    for (const child of readNamedChildren(node)) visit(child);
  };
  visit(root);
  return calls;
}

function goSelector(node: SyntaxNode | undefined): string[] | undefined {
  if (!node) return undefined;
  if (node.type === 'identifier') return [node.text];
  if (node.type !== 'selector_expression') return undefined;
  const left = goSelector(node.namedChildren[0]);
  const right = node.namedChildren.at(-1)?.text;
  return left && right ? [...left, right] : undefined;
}

function goHttpImportAliases(root: SyntaxNode): Set<string> {
  const aliases = new Set<string>();
  const visit = (node: SyntaxNode): void => {
    if (node.type === 'import_spec') {
      const pathNode = node.namedChildren.find(child => staticString(child, 'Go') === 'net/http');
      if (pathNode) {
        const explicit = node.namedChildren.find(child => staticString(child, 'Go') !== 'net/http')?.text;
        const alias = explicit ?? 'http';
        // Dot imports have no receiver to prove and blank imports expose no symbols.
        if (alias !== '.' && alias !== '_') aliases.add(alias);
      }
    }
    for (const child of node.namedChildren) visit(child);
  };
  visit(root);
  return aliases;
}

function goHttpMethod(node: SyntaxNode | undefined, aliases: ReadonlySet<string>): string | undefined {
  const literal = staticString(node, 'Go')?.toUpperCase();
  if (literal && HTTP_METHODS.has(literal.toLowerCase())) return literal;
  const selector = goSelector(node);
  if (!selector || selector.length !== 2 || !aliases.has(selector[0])) return undefined;
  const suffix = selector[1].match(/^Method(Get|Post|Put|Patch|Delete|Head|Options)$/)?.[1];
  return suffix?.toUpperCase();
}

/** AST-backed net/http extraction. Request construction and Do must be tied in the
 * same lexical function; dynamic methods, URLs, and request variables are skipped. */
async function extractGoHttpCalls(filePath: string, content: string, onDegraded?: HttpDegradationObserver): Promise<HttpCall[]> {
  const parser = await getExceptionParser('Go', filePath);
  if (!parser) return [];
  let root: SyntaxNode;
  try {
    root = parseWithBudget(parser as unknown as BudgetableParser<Parser.Tree>, content).rootNode;
  } catch (error) {
    const budgetMs = extractionBudgetOverrunMs((error as Error).message);
    onDegraded?.({ file: filePath, reason: budgetMs === undefined ? 'parse-failure' : 'budget-exceeded', ...(budgetMs === undefined ? {} : { budgetMs }) });
    return [];
  }
  return extractGoHttpCallsFromRoot(filePath, root);
}

export function extractGoHttpCallsFromRoot(filePath: string, root: SyntaxNode, onDegraded?: HttpDegradationObserver): HttpCall[] {
  if (root.hasError) { onDegraded?.({ file: filePath, reason: 'parse-failure' }); return []; }
  if (!httpAstWithinTraversalBudget(root)) { onDegraded?.({ file: filePath, reason: 'traversal-budget' }); return []; }
  const importAliases = goHttpImportAliases(root);
  if (importAliases.size === 0) return [];
  const calls: HttpCall[] = [];
  const functions = root.namedChildren.flatMap(function collect(n): SyntaxNode[] {
    if (n.type === 'function_declaration' || n.type === 'method_declaration') return [n];
    return n.namedChildren.flatMap(collect);
  });
  for (const fn of functions) {
    // A single function-wide provenance map cannot soundly distinguish two
    // same-named bindings in nested Go blocks. Refuse those names rather than
    // letting a static inner request escape its lexical scope and rewrite an
    // outer dynamic request.
    const definitionCounts = new Map<string, number>();
    const countDefinition = (name: string): void => {
      definitionCounts.set(name, (definitionCounts.get(name) ?? 0) + 1);
    };
    const countDefinitions = (node: SyntaxNode): void => {
      if (node !== fn && (node.type === 'function_declaration' || node.type === 'method_declaration' || node.type === 'func_literal')) return;
      if (node.type === 'short_var_declaration' || node.type === 'assignment_statement') {
        const left = node.childForFieldName('left');
        for (const child of left?.namedChildren ?? []) if (child.type === 'identifier') countDefinition(child.text);
      } else if (node.type === 'parameter_declaration' || node.type === 'variadic_parameter_declaration') {
        const names = node.childForFieldName('name');
        if (names?.type === 'identifier') countDefinition(names.text);
        else for (const child of node.namedChildren.slice(0, -1)) if (child.type === 'identifier') countDefinition(child.text);
      }
      for (const child of node.namedChildren) countDefinitions(child);
    };
    countDefinitions(fn);
    const availableAliases = new Set([...importAliases].filter(alias => !definitionCounts.has(alias)));
    const uniqueBinding = (name: string): boolean => definitionCounts.get(name) === 1;
    const requests = new Map<string, { method: string; url: string; block: number }>();
    const httpClients = new Map<string, number>();
    const lexicalBlock = (node: SyntaxNode): number | undefined => {
      let current: SyntaxNode | null = node;
      while (current && !sameNode(current, fn)) {
        if (current.type === 'block') return current.startIndex;
        current = current.parent;
      }
      return fn.childForFieldName('body')?.startIndex;
    };
    const walk = (node: SyntaxNode): void => {
      if (node !== fn && (node.type === 'function_declaration' || node.type === 'method_declaration' || node.type === 'func_literal')) return;
      if (node.type === 'short_var_declaration' || node.type === 'assignment_statement') {
        const left = node.childForFieldName('left');
        const right = node.childForFieldName('right');
        const names = left?.namedChildren.filter(c => c.type === 'identifier').map(c => c.text) ?? [];
        const rhs = right?.namedChildren ?? [];
        for (const name of names) { requests.delete(name); httpClients.delete(name); }
        const call = rhs.find(c => c.type === 'call_expression');
        const target = goSelector(call?.childForFieldName('function') ?? call?.namedChildren[0]);
        const args = call?.childForFieldName('arguments')?.namedChildren ?? [];
        if (call && target && availableAliases.has(target[0]) && (target.at(-1) === 'NewRequest' || target.at(-1) === 'NewRequestWithContext')) {
          const offset = target.at(-1) === 'NewRequestWithContext' ? 1 : 0;
          const method = goHttpMethod(args[offset], availableAliases);
          const url = staticString(args[offset + 1], 'Go');
          const reqName = names[0];
          const block = lexicalBlock(node);
          if (reqName && block !== undefined && uniqueBinding(reqName) && method && HTTP_METHODS.has(method.toLowerCase()) && url !== undefined) requests.set(reqName, { method, url, block });
        }
        const rightText = (right?.text ?? '').replace(/\s/g, '');
        if (names[0] && uniqueBinding(names[0]) && [...availableAliases].some(alias =>
          rightText.startsWith(`&${alias}.Client{`) || rightText.startsWith(`${alias}.Client{`) ||
          rightText === `${alias}.DefaultClient`)) {
          const block = lexicalBlock(node);
          if (block !== undefined) httpClients.set(names[0], block);
        }
      }
      if (node.type === 'call_expression') {
        const target = goSelector(node.childForFieldName('function') ?? node.namedChildren[0]);
        const args = node.childForFieldName('arguments')?.namedChildren ?? [];
        if (target?.length === 2 && availableAliases.has(target[0]) && ['Get', 'Head', 'Post', 'PostForm'].includes(target[1])) {
          const rawUrl = staticString(args[0], 'Go');
          if (rawUrl !== undefined) {
            const method = target[1] === 'Get' ? 'GET' : target[1] === 'Head' ? 'HEAD' : 'POST';
            calls.push({ file: filePath, method, url: rawUrl, normalizedUrl: normalizeUrl(rawUrl), line: node.startPosition.row + 1, offset: node.startIndex, client: 'net/http' });
          }
        } else if (target?.at(-1) === 'Do' && args[0]?.type === 'identifier') {
          const request = requests.get(args[0].text);
          const owner = target.slice(0, -1).join('.');
          const defaultClient = [...availableAliases].some(alias => owner === `${alias}.DefaultClient`);
          const block = lexicalBlock(node);
          if (request && block === request.block && (defaultClient || httpClients.get(owner) === block)) {
            calls.push({ file: filePath, method: request.method, url: request.url, normalizedUrl: normalizeUrl(request.url), line: node.startPosition.row + 1, offset: node.startIndex, client: 'net/http' });
          }
        }
      }
      for (const child of node.namedChildren) walk(child);
    };
    walk(fn);
  }
  return calls;
}

// ============================================================================
// ROUTE DEFINITION EXTRACTION  (Python)
// ============================================================================

/**
 * Extract all route definitions from a Python source file.
 * Supports FastAPI, Starlette, Flask, and Django (urls.py path/re_path).
 */
/**
 * `residentSource` lets a caller that ALREADY holds the file's text pass it in instead of having
 * it re-read and re-capped. The call-graph build is exactly that caller: it read every file into
 * memory before Pass 1, so re-reading here bought nothing and the per-file size cap silently cost
 * it the route-handler edges of any file above the cap — turning live handlers into `find_dead_code`
 * candidates, the precise failure the length-preserving masking below exists to prevent
 * (change: fix-unbounded-file-scan-oom).
 */
export async function extractRouteDefinitions(
  filePath: string,
  residentSource?: string,
  onOversized?: OversizedFileObserver,
): Promise<RouteDefinition[]> {
  const ext = extname(filePath).toLowerCase();
  if (!['.py', '.pyw'].includes(ext)) return [];

  const content = residentSource ?? await readSourceCapped(filePath, undefined, onOversized);
  if (content === null) return [];

  const routes: RouteDefinition[] = [];
  const lines = content.split('\n');

  // Mask comments AND triple-quoted strings, length-preservingly, before matching.
  // Length-preserving is load-bearing: every regex `m.index` below is fed to
  // getLine(lines, …), which measures against the ORIGINAL line lengths, so the
  // masked string must stay byte-aligned with `content` or the reported line (and
  // the handler resolved by scanning forward from it) drifts. Masking docstrings
  // also stops route patterns embedded in `.. code-block::` examples (e.g. Flask's
  // sansio/scaffold.py) from being matched as real routes. See the "non-code
  // masking" regression tests.
  const clean = maskPythonNonCode(content);

  // ── FastAPI / Starlette decorators ─────────────────────────────────────────
  // @app.get("/items/{item_id}")
  // @router.post("/search", ...)
  // @app.api_route("/multi", methods=["GET","POST"])
  const fastapiDecoratorRegex =
    /@(?:app|router|api_router)\.(get|post|put|patch|delete|head|options|trace)\s*\(\s*(['"/][^'")\n]+['"])/gm;
  let m: RegExpExecArray | null;
  while ((m = fastapiDecoratorRegex.exec(clean)) !== null) {
    const method = m[1].toUpperCase();
    const path = m[2].replace(/^['"]/, '').replace(/['"]$/, '');
    const lineNum = getLine(lines, m.index);
    // The handler name is on the `def` line right after the decorator block
    const handlerName = extractNextDefName(lines, lineNum);
    routes.push({
      file: filePath,
      method,
      path,
      normalizedPath: normalizeUrl(path),
      handlerName,
      framework: 'fastapi',
      line: lineNum,
      contractSource: 'none' as const,
    });
  }

  // @app.api_route("/path", methods=["GET", "POST"])
  const apiRouteRegex =
    /@(?:app|router|api_router)\.api_route\s*\(\s*(['"/][^'")\n]+['"]),\s*methods\s*=\s*\[([^\]]+)\]/gm;
  while ((m = apiRouteRegex.exec(clean)) !== null) {
    const path = m[1].replace(/^['"]/, '').replace(/['"]$/, '');
    const lineNum = getLine(lines, m.index);
    const handlerName = extractNextDefName(lines, lineNum);
    // Parse the methods list
    const methodMatches = m[2].matchAll(/['"](\w+)['"]/g);
    for (const mm of methodMatches) {
      routes.push({
        file: filePath,
        method: mm[1].toUpperCase(),
        path,
        normalizedPath: normalizeUrl(path),
        handlerName,
        framework: 'fastapi',
        line: lineNum,
        contractSource: 'none' as const,
      });
    }
  }

  // ── Flask ──────────────────────────────────────────────────────────────────
  // @app.route("/items", methods=["GET", "POST"])
  // @bp.route("/items/<int:item_id>", methods=["DELETE"])
  const flaskRouteRegex =
    /@(?:\w+)\.route\s*\(\s*(['"/][^'")\n]+['"]),?\s*(?:methods\s*=\s*\[([^\]]*)\])?\s*\)/gm;
  while ((m = flaskRouteRegex.exec(clean)) !== null) {
    const path = m[1].replace(/^['"]/, '').replace(/['"]$/, '');
    const lineNum = getLine(lines, m.index);
    const handlerName = extractNextDefName(lines, lineNum);
    const rawMethods = m[2];
    if (rawMethods) {
      const methodMatches = rawMethods.matchAll(/['"](\w+)['"]/g);
      for (const mm of methodMatches) {
        routes.push({
          file: filePath,
          method: mm[1].toUpperCase(),
          path,
          normalizedPath: normalizeUrl(path),
          handlerName,
          framework: 'flask',
          line: lineNum,
          contractSource: 'none' as const,
        });
      }
    } else {
      // Flask default is GET when no methods specified
      routes.push({
        file: filePath,
        method: 'GET',
        path,
        normalizedPath: normalizeUrl(path),
        handlerName,
        framework: 'flask',
        line: lineNum,
        contractSource: 'none' as const,
      });
    }
  }

  // ── Django urls.py ─────────────────────────────────────────────────────────
  // path('api/items/', views.ItemListView.as_view(), name='item-list'),
  // re_path(r'^api/items/(?P<pk>[0-9]+)/$', views.ItemDetailView.as_view()),
  //
  // NOTE: Django views handle HTTP method dispatch internally (via class-based
  // views or decorators), so no method is declared in urls.py. All Django
  // routes are stored with method='UNKNOWN', which means any frontend call
  // matched against a Django route will receive confidence='path' at best —
  // never 'exact'. This may produce false-positive edges when multiple HTTP
  // methods share the same URL pattern. Filter by confidence if this matters.
  // Match `path(...)` (Django 2.0+ simple converters) AND `re_path(...)` / the legacy
  // `url(...)` (regex routes). `\bpath` alone never matched `re_path` (the `_` blocks
  // the word boundary), so regex routes were silently unextracted.
  const djangoPathRegex =
    // Bounded, but still `.` rather than `[^'"]`: a Django route legitimately contains
    // a quote character (`path("it's/")`, or a regex route with a `[^"]+` class), and
    // excluding quotes dropped those routes entirely. `.` excludes newline and there is
    // no `s` flag, so an unterminated `path(` rescanned to end-of-LINE from every
    // opener — quadratic on one long line (measured 68s on 420KB), which the bound is
    // what actually fixes.
    /\b(re_path|path|url)\s*\(\s*r?(['"])(.{0,2000}?)\2\s*,\s*([\w.]+)/gm;
  while ((m = djangoPathRegex.exec(clean)) !== null) {
    const keyword = m[1];
    const rawPattern = m[3];
    // `path()` uses simple `<int:pk>` converters (normalizeUrl handles those);
    // `re_path()`/`url()` use a regex — convert capture groups to a path template.
    const path = keyword === 'path'
      ? '/' + rawPattern.replace(/\$$/, '').replace(/^\^/, '')
      : djangoRegexToTemplate(rawPattern);
    const handlerName = m[4].split('.').pop() ?? m[4];
    const lineNum = getLine(lines, m.index);
    routes.push({
      file: filePath,
      method: 'UNKNOWN', // Django views handle method internally
      path,
      normalizedPath: normalizeUrl(path),
      handlerName,
      framework: 'django',
      line: lineNum,
      contractSource: 'none' as const,
    });
  }

  return routes;
}

// ============================================================================
// ROUTE DEFINITION EXTRACTION  (Java — Spring MVC / JAX-RS)
// ============================================================================

const SPRING_METHOD_ANNOTATIONS: Array<[string, string]> = [
  ['GetMapping', 'GET'],
  ['PostMapping', 'POST'],
  ['PutMapping', 'PUT'],
  ['DeleteMapping', 'DELETE'],
  ['PatchMapping', 'PATCH'],
];

const JAXRS_METHOD_ANNOTATIONS: Array<[string, string]> = [
  ['GET', 'GET'],
  ['POST', 'POST'],
  ['PUT', 'PUT'],
  ['DELETE', 'DELETE'],
  ['PATCH', 'PATCH'],
  ['HEAD', 'HEAD'],
  ['OPTIONS', 'OPTIONS'],
];

/**
 * Extract a path string from a Spring annotation argument blob.
 *   ("/foo")           → /foo
 *   (value = "/foo")   → /foo
 *   (path  = "/foo")   → /foo
 *   (value = {"/foo", "/bar"}) → /foo (first only)
 *   ("/foo", method=…) → /foo
 */
function extractSpringPath(argsBlob: string): string | null {
  // Positional string: first quoted literal at start, possibly preceded by `{`.
  //
  // The whitespace runs are BOUNDED. `^` without /m anchors at offset 0, which looks
  // safe, but TWO `\s*` separated by an optional `{` give n x n split points to try
  // before the required `"` fails — and `argsBlob` is unbounded, because
  // `scanJavaAnnotations` takes annotation arguments with a balanced-paren scan that
  // has no length cap. Measured on the real `extractJavaRouteDefinitions` with
  // `@Path(<N spaces>)`: 8.3 s at 50 KB, 42 s at 100 KB.
  //
  // An annotation's `(` and its first string literal are never separated by more than a
  // few hundred characters of real formatting; past that the annotation is simply not
  // recognized, which is already the outcome for any other unparseable argument blob.
  const positional = argsBlob.match(/^\s{0,200}\{?\s{0,200}"([^"]*)"/);
  if (positional) return positional[1];
  const named = argsBlob.match(/(?:value|path)\s{0,200}=\s{0,200}\{?\s{0,200}"([^"]*)"/);
  if (named) return named[1];
  return null;
}

/**
 * Extract HTTP method from a Spring @RequestMapping argument blob.
 *   (method = RequestMethod.GET)  → GET
 *   (method = {RequestMethod.GET, RequestMethod.POST}) → [GET, POST]
 */
function extractSpringMethods(argsBlob: string): string[] {
  const match = argsBlob.match(/method\s*=\s*\{?([^}]+)\}?/);
  if (!match) return [];
  const methods: string[] = [];
  const methodRegex = /(?:RequestMethod\.)?([A-Z]+)/g;
  let m: RegExpExecArray | null;
  while ((m = methodRegex.exec(match[1])) !== null) {
    methods.push(m[1].toUpperCase());
  }
  return methods;
}

function combineSpringPaths(prefix: string, path: string): string {
  const normalizedPrefix = prefix.replace(/\/+$/, '');
  const normalizedPath = path ? '/' + path.replace(/^\/+/, '') : '';
  const combined = normalizedPrefix + normalizedPath;
  return combined || '/';
}

interface JavaAnnotationMatch {
  index: number;
  end: number;
  args: string;
  hasArguments: boolean;
}

/** Scan one Java annotation name without retrying malformed argument suffixes. */
function* scanJavaAnnotations(content: string, name: string): Generator<JavaAnnotationMatch> {
  const needle = `@${name}`;
  let cursor = 0;
  while (cursor < content.length) {
    const current = content[cursor];
    if (current === '"' || current === "'") {
      const quote = current;
      cursor++;
      while (cursor < content.length) {
        if (content[cursor] === '\\') cursor += 2;
        else if (content[cursor++] === quote) break;
      }
      continue;
    }
    if (!content.startsWith(needle, cursor)) {
      cursor++;
      continue;
    }
    const index = cursor;
    let i = index + needle.length;
    if (/[\w$]/.test(content[i] ?? '')) {
      cursor = i;
      continue;
    }
    while (i < content.length && /\s/.test(content[i])) i++;
    if (content[i] !== '(') {
      yield { index, end: i, args: '', hasArguments: false };
      cursor = Math.max(i, index + 1);
      continue;
    }

    const argsStart = ++i;
    let depth = 1;
    let quote = '';
    while (i < content.length && depth > 0) {
      const char = content[i];
      if (quote) {
        if (char === '\\') i += 2;
        else {
          i++;
          if (char === quote) quote = '';
        }
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        i++;
      } else if (char === '(') {
        depth++;
        i++;
      } else if (char === ')') {
        depth--;
        i++;
      } else {
        i++;
      }
    }
    if (depth > 0) return;
    yield { index, end: i, args: content.slice(argsStart, i - 1), hasArguments: true };
    cursor = i;
  }
}

/**
 * Extract all HTTP route definitions from a Java source file.
 * Supports Spring MVC (@RestController / @Controller + @RequestMapping and the
 * shorthand @GetMapping / @PostMapping / …) and JAX-RS (@Path + @GET / @POST).
 */
export async function extractJavaRouteDefinitions(
  filePath: string,
  residentSource?: string,
  onOversized?: OversizedFileObserver,
): Promise<RouteDefinition[]> {
  const ext = extname(filePath).toLowerCase();
  if (ext !== '.java') return [];

  const content = residentSource ?? await readSourceCapped(filePath, undefined, onOversized);
  if (content === null) return [];

  const routes: RouteDefinition[] = [];
  const lines = content.split('\n');

  // Strip comments but preserve offsets so line numbers stay accurate.
  const clean = blankCommentsPreservingLayout(content);
  const methodDeclarations = scanJavaMethodDeclarations(
    clean,
    new Set(['public', 'private', 'protected']),
  );
  const handlerNameAfter = (offset: number): string => {
    let lo = 0;
    let hi = methodDeclarations.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (methodDeclarations[mid].parameterStart < offset) lo = mid + 1;
      else hi = mid;
    }
    const declaration = methodDeclarations[lo];
    if (!declaration) return 'unknown';
    const annotationLine = getLine(lines, offset);
    const declarationLine = getLine(lines, declaration.start);
    return declarationLine < annotationLine + 20 ? declaration.name : 'unknown';
  };

  // ── Detect framework and compute class-level path prefix ───────────────────
  // Spring: class-level @RequestMapping(...)  |  JAX-RS: class-level @Path(...)
  let springPrefix = '';
  let jaxrsPrefix = '';

  // Find the first class declaration and look at annotations preceding it.
  const classMatch = clean.match(/\bclass\s+\w+/);
  if (classMatch && classMatch.index !== undefined) {
    const preamble = clean.slice(0, classMatch.index);
    const springClassMapping = Array.from(scanJavaAnnotations(preamble, 'RequestMapping')).at(-1);
    if (springClassMapping) {
      const p = extractSpringPath(springClassMapping.args);
      if (p) springPrefix = '/' + p.replace(/^\//, '');
    }
    const jaxrsClassPath = Array.from(scanJavaAnnotations(preamble, 'Path')).at(-1);
    if (jaxrsClassPath) {
      const p = extractSpringPath(jaxrsClassPath.args);
      if (p) jaxrsPrefix = '/' + p.replace(/^\//, '');
    }
  }

  const isSpring = /@(?:Rest)?Controller\b|@(?:Get|Post|Put|Delete|Patch)Mapping\b|@RequestMapping\b/.test(clean);
  // JAX-RS server annotations come from javax/jakarta.ws.rs. Require that import
  // so we don't mistake an HTTP CLIENT library for a server: Retrofit interfaces
  // use identically-named @GET/@POST/@Path from retrofit2.http (client request
  // templates, not server endpoints) and would otherwise yield phantom routes.
  const hasJaxrsImport = /\bimport\s+(?:static\s+)?(?:javax|jakarta)\.ws\.rs\b/.test(clean);
  const jaxrsAnnotations = new Map(
    JAXRS_METHOD_ANNOTATIONS.map(([annotation]) => [
      annotation,
      Array.from(scanJavaAnnotations(clean, annotation)).filter(m => !m.hasArguments),
    ]),
  );
  const hasJaxrsPath = scanJavaAnnotations(clean, 'Path').next().done === false;
  const isJaxrs = hasJaxrsImport
    && hasJaxrsPath
    && Array.from(jaxrsAnnotations.values()).some(matches => matches.length > 0);

  // ── Spring: shorthand mappings (@GetMapping, @PostMapping, …) ──────────────
  if (isSpring) {
    for (const [annotation, method] of SPRING_METHOD_ANNOTATIONS) {
      for (const m of scanJavaAnnotations(clean, annotation)) {
        const argsBlob = m.args;
        const path = extractSpringPath(argsBlob) ?? '';
        const fullPath = combineSpringPaths(springPrefix, path);
        const lineNum = getLine(lines, m.index);
        const handlerName = handlerNameAfter(m.end);
        routes.push({
          file: filePath,
          method,
          path: fullPath,
          normalizedPath: normalizeUrl(fullPath),
          handlerName,
          framework: 'spring',
          line: lineNum,
          contractSource: 'none' as const,
        });
      }
    }

    // @RequestMapping(method = RequestMethod.GET, value = "/foo") on a method.
    // The class-level @RequestMapping is skipped because the class declaration
    // immediately follows it — we detect that by checking whether the nearest
    // forward token after the annotation is `class`.
    for (const m of scanJavaAnnotations(clean, 'RequestMapping')) {
      const argsBlob = m.args;
      if (!argsBlob) continue;
      const methods = extractSpringMethods(argsBlob);
      if (methods.length === 0) continue; // no method= → class-level or unhandled

      // Ensure this annotation is on a method, not on the class. Peek forward
      // past any subsequent annotations and check that we don't hit `class`
      // before a method-like signature.
      const afterIdx = m.end;
      const ahead = clean.slice(afterIdx, afterIdx + 400);
      const nextClass = ahead.search(/\bclass\s+\w+/);
      const nextMethod = ahead.search(
        /\b(?:public|private|protected)\s+(?:static\s+|final\s+|abstract\s+|synchronized\s+|default\s+|native\s+)*(?:<[^>]+>\s+)?[\w<>[\], ?.]+?\s+\w+\s*\(/
      );
      if (nextClass >= 0 && (nextMethod < 0 || nextClass < nextMethod)) continue;

      const path = extractSpringPath(argsBlob) ?? '';
      const fullPath = combineSpringPaths(springPrefix, path);
      const lineNum = getLine(lines, m.index);
      const handlerName = handlerNameAfter(m.end);
      for (const method of methods) {
        routes.push({
          file: filePath,
          method,
          path: fullPath,
          normalizedPath: normalizeUrl(fullPath),
          handlerName,
          framework: 'spring',
          line: lineNum,
          contractSource: 'none' as const,
        });
      }
    }
  }

  // ── JAX-RS: @GET / @POST / @Path on methods ────────────────────────────────
  if (isJaxrs) {
    // Regex for a Java method signature; used to bound the annotation block
    // of the current method so we don't pick up a @Path from a later method.
    const methodSigRegex = /\b(?:public|private|protected)\s+[^{;]+?\s+\w+\s*\(/;

    for (const [annotation, method] of JAXRS_METHOD_ANNOTATIONS) {
      // Bare annotation with no argument list; path comes from class @Path
      // prefix combined with any @Path on the same method.
      for (const m of jaxrsAnnotations.get(annotation) ?? []) {
        // Only look for a method-level @Path *within this method's annotation
        // block* — i.e. between the @GET and the next method signature.
        const afterIdx = m.end;
        const ahead = clean.slice(afterIdx, afterIdx + 400);
        const sigMatch = methodSigRegex.exec(ahead);
        const window = sigMatch ? ahead.slice(0, sigMatch.index) : ahead;
        const methodPathAnnotation = Array.from(scanJavaAnnotations(window, 'Path')).at(-1);
        const extractedMethodPath = methodPathAnnotation
          ? extractSpringPath(methodPathAnnotation.args)
          : null;
        const methodPath = extractedMethodPath ? '/' + extractedMethodPath.replace(/^\//, '') : '';
        const fullPath = combineSpringPaths(jaxrsPrefix, methodPath);
        const lineNum = getLine(lines, m.index);
        const handlerName = handlerNameAfter(m.end);
        routes.push({
          file: filePath,
          method,
          path: fullPath,
          normalizedPath: normalizeUrl(fullPath),
          handlerName,
          framework: 'jaxrs',
          line: lineNum,
          contractSource: 'none' as const,
        });
      }
    }
  }

  return routes;
}

// ============================================================================
// EDGE BUILDER
// ============================================================================

/**
 * Extract server route definitions from one file, dispatching by extension to the
 * language's route extractor (Python / Java / TS-JS). Returns `[]` for a file no
 * route extractor handles. Used to recover the route key a single handler serves —
 * e.g. to drive cross-repo client→handler matching under federation.
 */
export async function extractRoutesFromFile(filePath: string): Promise<RouteDefinition[]> {
  const ext = extname(filePath).toLowerCase();
  if (['.py', '.pyw'].includes(ext)) return extractRouteDefinitions(filePath);
  if (ext === '.java') return extractJavaRouteDefinitions(filePath);
  if (['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'].includes(ext)) return extractTsRouteDefinitions(filePath);
  return [];
}

/**
 * Match HTTP calls from JS/TS files against route definitions from Python files
 * and return cross-language edges.
 *
 * Pass in pre-extracted calls and routes (so callers can cache them across
 * multiple graph builds without re-parsing).
 */
export function buildHttpEdges(
  calls: HttpCall[],
  routes: RouteDefinition[]
): HttpEdge[] {
  const edges: HttpEdge[] = [];

  // Index routes by normalised path for O(1) lookup
  const routesByPath = new Map<string, RouteDefinition[]>();
  for (const route of routes) {
    const existing = routesByPath.get(route.normalizedPath) ?? [];
    existing.push(route);
    routesByPath.set(route.normalizedPath, existing);
  }

  for (const call of calls) {
    // Build all candidate paths (handles /api/v1 prefix stripping)
    const candidates = candidatePaths(call.normalizedUrl);
    let matched = false;

    for (const candidate of candidates) {
      const matchingRoutes = routesByPath.get(candidate);
      if (!matchingRoutes) continue;

      for (const route of matchingRoutes) {
        const methodsKnown = call.method !== 'UNKNOWN' && route.method !== 'UNKNOWN';
        const methodsMatch = call.method === route.method;

        // Both methods known and different → genuinely different endpoints (a client
        // `GET /users` and a `POST /users` handler are distinct operations, usually
        // distinct functions). Emit NOTHING rather than a phantom 'path' edge that
        // would mis-link the client to the wrong handler. A match still requires only
        // method compatibility (equal, or at least one UNKNOWN — a bare `fetch`, or a
        // Django route that dispatches methods internally).
        if (methodsKnown && !methodsMatch) continue;

        // Determine confidence.
        let confidence: HttpEdge['confidence'];
        if (methodsKnown && methodsMatch && candidate === call.normalizedUrl) {
          confidence = 'exact';
        } else if (candidate !== call.normalizedUrl) {
          confidence = 'fuzzy';
        } else {
          confidence = 'path';
        }

        edges.push({
          callerFile: call.file,
          handlerFile: route.file,
          method: methodsKnown ? call.method : route.method,
          path: candidate,
          call,
          route,
          confidence,
        });
        matched = true;
      }
    }

    // If no match found via exact/prefix logic, try fuzzy segment comparison
    if (!matched) {
      const callSegments = call.normalizedUrl.replace(/:param/g, '*').split('/');
      for (const [routePath, routeList] of routesByPath) {
        const routeSegments = routePath.replace(/:param/g, '*').split('/');
        if (callSegments.length !== routeSegments.length) continue;
        const allMatch = callSegments.every(
          (seg, i) => seg === routeSegments[i] || seg === '*' || routeSegments[i] === '*'
        );
        if (!allMatch) continue;
        for (const route of routeList) {
          // Same method-compatibility rule as the exact/prefix path above: both
          // methods known and different → not a match, even on a fuzzy segment hit.
          if (call.method !== 'UNKNOWN' && route.method !== 'UNKNOWN' && call.method !== route.method) continue;
          edges.push({
            callerFile: call.file,
            handlerFile: route.file,
            method: call.method !== 'UNKNOWN' ? call.method : route.method,
            path: routePath,
            call,
            route,
            confidence: 'fuzzy',
          });
        }
      }
    }
  }

  // Deduplicate one projected edge per call site. The line is essential: collapsing
  // at file granularity drops the second of two functions that call the same route
  // before call-graph synthesis has a chance to resolve their enclosing functions.
  const seen = new Set<string>();
  return edges.filter(e => {
    const site = e.call.offset !== undefined ? `offset:${e.call.offset}` : `line:${e.call.line}`;
    const key = `${e.callerFile}|${site}|${e.handlerFile}|${e.method}|${e.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ============================================================================
// BATCH HELPERS
// ============================================================================

/**
 * Parse all files in a mixed JS+Python codebase and return HTTP edges.
 * Intended to be called once per graph build and its result merged into
 * the DependencyGraphResult edges.
 */
export type HttpEdgeSource = string | { path: string; content: string };

export async function extractAllHttpEdges(
  filePaths: HttpEdgeSource[],
  precomputedCalls?: ReadonlyMap<string, readonly HttpCall[]>,
): Promise<{
  calls: HttpCall[];
  routes: RouteDefinition[];
  edges: HttpEdge[];
  degradations: HttpExtractionDegradation[];
}> {
  // Collect per-file results over a BOUNDED scan and flatten in filePaths order.
  // `mapFilesBounded` resolves in INPUT order regardless of completion order (and
  // regardless of its concurrency), so the aggregated calls/routes (and therefore the
  // edges) are a deterministic function of the file list — NOT of filesystem I/O timing.
  // Pushing into shared arrays inside the callbacks would append in completion order, a
  // latent byte-determinism hazard the spec forbids (and the shareable-bundle digest
  // relies on).
  const perFile = await mapFilesBounded(
    filePaths,
    async (source): Promise<{ calls: HttpCall[]; routes: RouteDefinition[]; degradations: HttpExtractionDegradation[] }> => {
      const fp = typeof source === 'string' ? source : source.path;
      const resident = typeof source === 'string' ? undefined : source.content;
      const ext = extname(fp).toLowerCase();
      const degradations: HttpExtractionDegradation[] = [];
      const observe = (degradation: HttpExtractionDegradation): void => { degradations.push(degradation); };
      const cachedCalls = precomputedCalls?.get(fp);
      try {
      if (['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'].includes(ext)) {
        // A JS/TS file can be a client (fetch/axios calls), a server (route
        // registrations), or both (a full-stack monorepo). Extract BOTH so a
        // SAME-LANGUAGE client→server link (TS frontend → TS Express/NestJS/Next
        // backend) is matched — not only the cross-language JS/TS→Python/Java
        // case. Routes in .py/.java files are already extracted below.
        //
        // Sequentially, not as a nested `Promise.all`: both passes read the SAME file, so
        // running them together held two copies of it per scan slot and doubled the bound
        // this scan exists to enforce.
        const calls = cachedCalls ? [...cachedCalls] : await extractHttpCalls(fp, resident, observe);
        const routes = await extractTsRouteDefinitions(fp, resident);
        return { calls, routes, degradations };
      } else if (['.py', '.pyw'].includes(ext)) {
        return { calls: cachedCalls ? [...cachedCalls] : await extractHttpCalls(fp, resident, observe), routes: await extractRouteDefinitions(fp, resident), degradations };
      } else if (ext === '.go') {
        return { calls: cachedCalls ? [...cachedCalls] : await extractHttpCalls(fp, resident, observe), routes: [], degradations };
      } else if (ext === '.java') {
        return { calls: [], routes: await extractJavaRouteDefinitions(fp, resident), degradations };
      }
      return { calls: [], routes: [], degradations };
      } catch {
        observe({ file: fp, reason: 'parse-failure' });
        return { calls: cachedCalls ? [...cachedCalls] : [], routes: [], degradations };
      }
    },
  );
  const allCalls: HttpCall[] = perFile.flatMap(r => r.calls);
  const allRoutes: RouteDefinition[] = perFile.flatMap(r => r.routes);
  const degradations = perFile.flatMap(r => r.degradations);

  const edges = buildHttpEdges(allCalls, allRoutes);
  return { calls: allCalls, routes: allRoutes, edges, degradations };
}

// ============================================================================
// PRIVATE UTILITIES
// ============================================================================

/**
 * Convert a Django `re_path`/`url` regex pattern to a comparable path template:
 * strip the `^`/`$` anchors, replace each capture group (named `(?P<pk>…)`,
 * non-capturing `(?:…)`, or plain `(…)`) with a `:param` placeholder, and unescape
 * `\.`/`\/`. e.g. `^api/items/(?P<pk>[0-9]+)/$` → `/api/items/:param/`. Best-effort:
 * a nested-group pattern degrades to a partial template (over-masking only drops a
 * potential match, never invents one).
 */
function djangoRegexToTemplate(re: string): string {
  let p = re.replace(/^\^/, '').replace(/\$$/, '');
  p = p.replace(/\(\?P<[^>]{0,200}>[^)]{0,500}\)/g, ':param'); // named group
  p = p.replace(/\(\?:[^)]{0,500}\)/g, ':param');   // non-capturing group
  p = p.replace(/\([^)]{0,500}\)/g, ':param');      // plain group
  p = p.replace(/\\([./])/g, '$1');                // unescape \. and \/
  return '/' + p.replace(/^\/+/, '');
}

/** Replace every non-newline char of `match` with a space (length- and line-preserving). */
function blankKeepNewlines(match: string): string {
  return match.replace(/[^\n]/g, ' ');
}

/**
 * Length-preserving mask of Python triple-quoted strings and `#` line comments.
 * Triple-quoted strings are masked first (a docstring can contain `#` and route
 * patterns), then `#` comments on what remains. Masked regions become spaces with
 * newlines kept, so the result is byte-aligned with `content`: route regexes can
 * neither match inside docstrings/comments nor shift the offsets getLine() turns
 * into line numbers. Over-masking (e.g. a stray `"""` inside a comment) only ever
 * drops a potential match — never invents one — which matches the false-negatives-
 * over-false-positives bias of the route-handler synthesis that consumes this.
 */
function maskPythonNonCode(content: string): string {
  const stringsMasked = content.replace(/'''[\s\S]*?'''|"""[\s\S]*?"""/g, blankKeepNewlines);
  return stringsMasked.replace(/#[^\n]*/g, blankKeepNewlines);
}

const LINE_INDEX_CACHE = new WeakMap<string[], number[]>();

/** Convert a character offset in `content` to a 1-based line number. */
function getLine(lines: string[], charOffset: number): number {
  let lineIndex = LINE_INDEX_CACHE.get(lines);
  if (!lineIndex) {
    lineIndex = [];
    let offset = 0;
    for (let i = 0; i < lines.length - 1; i++) {
      offset += lines[i].length;
      lineIndex.push(offset);
      offset++;
    }
    LINE_INDEX_CACHE.set(lines, lineIndex);
  }
  return lineFromIndex(lineIndex, charOffset);
}

/**
 * Given the line of a decorator, scan forward to find the next `def` name.
 * Handles multi-line decorators with up to 10 lines of lookahead.
 *
 * `decoratorLine` is 1-based (from getLine()), so we convert to a 0-based
 * index before indexing into the `lines` array.
 */
function extractNextDefName(lines: string[], decoratorLine: number): string {
  const start = decoratorLine - 1; // convert 1-based → 0-based
  const maxLook = Math.min(lines.length, start + 10);
  for (let i = start; i < maxLook; i++) {
    const defMatch = lines[i]?.match(/^\s*(?:async\s+)?def\s+(\w+)/);
    if (defMatch) return defMatch[1];
  }
  return 'unknown';
}

// ============================================================================
// CONTRACT / TYPE EXTRACTION HELPERS
// ============================================================================

/**
 * Extract contract information from a handler function body or surrounding context.
 *
 * Strategies:
 *   1. TypeScript Request<P, ResBody, ReqBody, Q> generic → requestBodyType = ReqBody
 *   2. NestJS @Body() dto: Type → requestBodyType = Type
 *   3. Zod .parse( / .parseAsync( → contractSource = 'validator'
 *   4. Promise<ResponseType> return annotation
 */
function extractContractFromHandler(
  handlerSource: string
): { requestBodyType?: string; responseType?: string; contractSource: 'annotation' | 'validator' | 'none' } {
  let requestBodyType: string | undefined;
  let responseType: string | undefined;
  let contractSource: 'annotation' | 'validator' | 'none' = 'none';

  // 1. TypeScript Request<P, ResBody, ReqBody, Q> generic
  //    handler(req: Request<Params, ResBody, Body, Query>)
  const reqGenericRe = /:\s*Request\s*<[^,>]+,\s*([^,>]+),\s*([^,>]+)/;
  const reqGenericMatch = reqGenericRe.exec(handlerSource);
  if (reqGenericMatch) {
    const resBodyType = reqGenericMatch[1].trim();
    const reqBodyType = reqGenericMatch[2].trim();
    if (reqBodyType && reqBodyType !== 'unknown' && reqBodyType !== 'any') {
      requestBodyType = reqBodyType;
      contractSource = 'annotation';
    }
    if (resBodyType && resBodyType !== 'unknown' && resBodyType !== 'any') {
      responseType = resBodyType;
    }
  }

  // 2. NestJS @Body() dto: CreateUserDto
  const bodyParamRe = /@Body\s*\(\s*\)\s+\w+\s*:\s*(\w+)/;
  const bodyParamMatch = bodyParamRe.exec(handlerSource);
  if (bodyParamMatch) {
    requestBodyType = bodyParamMatch[1];
    contractSource = 'annotation';
  }

  // 3. Zod validators: schema.parse( / schema.parseAsync( / z.infer<typeof
  const zodRe = /\b\w+\.parse(?:Async)?\s*\(|z\.infer\s*<\s*typeof\s+(\w+)/;
  const zodMatch = zodRe.exec(handlerSource);
  if (zodMatch) {
    contractSource = 'validator';
    if (zodMatch[1]) {
      requestBodyType = `z.infer<typeof ${zodMatch[1]}>`;
    } else {
      // Extract schema variable name from .parse( call
      const parseVarRe = /(\w+)\.parse(?:Async)?\s*\(/;
      const parseVarMatch = parseVarRe.exec(handlerSource);
      if (parseVarMatch) {
        requestBodyType = parseVarMatch[1];
      }
    }
  }

  // 4. Promise<ResponseType> return type annotation
  const returnTypeRe = /\):\s*Promise\s*<\s*([^>]+)>/;
  const returnTypeMatch = returnTypeRe.exec(handlerSource);
  if (returnTypeMatch && !responseType) {
    const rType = returnTypeMatch[1].trim();
    if (rType && rType !== 'void' && rType !== 'unknown' && rType !== 'any') {
      responseType = rType;
    }
  }

  return { requestBodyType, responseType, contractSource };
}

// ============================================================================
// TS/JS SERVER ROUTE EXTRACTION
// ============================================================================

// Express / Hono / Fastify / Koa / Elysia style:
//   app.get('/path', handler)
//   router.post('/path', ...)
//   app.use('/prefix', router)     ← prefix accumulation
// `fastify` is included because the Fastify plugin idiom names the instance `fastify`
// (the closure param) and registers routes as `fastify.get('/path', …)` — the standard
// in Fastify's own docs/demo. The receiver allowlist stays explicit (not `\w+`) to avoid
// matching unrelated `.get(...)` calls (e.g. an axios `instance.get(url)`).
const EXPRESS_ROUTE_RE = /(?:^|[\s;(,])(?:app|router|server|api|fastify|r)\.(get|post|put|delete|patch|head|options|all)\s*\(\s*['"`]([^'"`]+)['"`]/gm;
const EXPRESS_USE_RE = /(?:^|[\s;(,])(?:app|router|server|api|fastify|r)\.use\s*\(\s*['"`]([^'"`]+)['"`]/gm;

// NestJS decorator-based:
//   @Controller('prefix')  →  class methods with @Get / @Post etc.
const NESTJS_CONTROLLER_RE = /@Controller\s*\(\s*['"`]([^'"`]*)['"`]\s*\)/g;
const NESTJS_METHOD_RE = /@(Get|Post|Put|Delete|Patch|Head|Options|All)\s*\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)/g;
const NESTJS_HANDLER_RE = /(?:async\s+)?(\w+)\s*\(/;

// Next.js App Router: export (async) function GET(...) in app/**/route.ts
const NEXTJS_APP_ROUTER_RE = /^export\s+(?:async\s+)?function\s+(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s*\(/gm;

/** Detected framework from a file's content */
function detectTsFramework(source: string, filePath: string): string {
  if (/@Controller\s*\(/.test(source) && /@(Get|Post|Put|Delete|Patch)\s*\(/.test(source)) return 'nestjs';
  if (/app\/.*\/route\.[jt]sx?$/.test(filePath.replace(/\\/g, '/'))) return 'nextjs-app';
  if (/pages\/api\//.test(filePath.replace(/\\/g, '/'))) return 'nextjs-pages';
  if (/from\s+['"]hono['"]/.test(source) || /new\s+Hono\s*[(<]/.test(source)) return 'hono';
  // Match bare `fastify` AND scoped `@fastify/*` imports (e.g. @fastify/type-provider-typebox):
  // Fastify route plugins routinely import only the scoped helpers, not the bare package.
  if (/from\s+['"](?:fastify|@fastify\/[^'"]+)['"]/.test(source) || /require\s*\(\s*['"](?:fastify|@fastify\/[^'"]+)['"]\s*\)/.test(source) || /fastify\s*\(/.test(source)) return 'fastify';
  if (/from\s+['"]express['"]/.test(source) || /require\s*\(\s*['"]express['"]\s*\)/.test(source)) return 'express';
  if (/from\s+['"]koa['"]/.test(source)) return 'koa';
  if (/from\s+['"]elysia['"]/.test(source)) return 'elysia';
  if (new RegExp(EXPRESS_ROUTE_RE.source).test(source)) return 'express';
  return 'unknown';
}

/**
 * Extract HTTP route definitions from a TypeScript/JavaScript server file.
 * Handles Express-style, NestJS decorators, and Next.js App Router.
 */
export async function extractTsRouteDefinitions(
  filePath: string,
  residentSource?: string,
  onOversized?: OversizedFileObserver,
): Promise<RouteDefinition[]> {
  const raw = residentSource ?? await readSourceCapped(filePath, undefined, onOversized);
  if (raw === null) return [];
  // Mask comments LENGTH-PRESERVINGLY (blank to spaces, keep newlines) rather than
  // skeletonizing. The skeleton REMOVES pure-comment/log/blank lines and shrinks the
  // text, so every `route.line` was computed in a coordinate system offset from the
  // ORIGINAL file that synthesizeRouteHandlerEdges (call-graph.ts) and find_dead_code
  // consume it against — silently dropping or mis-attributing route-handler edges and
  // surfacing live handlers as false dead-code. Blanking keeps the string byte-aligned
  // with the original, so `route.line` is exact by construction while route pattern
  // strings inside comments still never match. Same length-preserving discipline as
  // extractHttpCalls (:193-195) and maskPythonNonCode (:906-908).
  //
  // Masking stays INSIDE a guard. Before the bounded reader existed, this and the read shared one
  // `try` and any failure here yielded `[]`; narrowing the guard to the read alone would let a
  // throw from these regexes (a `RangeError` on a pathological string, say) propagate into
  // `buildRouteInventory`, which does not catch per file. Today's per-file size cap makes that
  // hard to reach — but the guard costs nothing and the cap is a tunable constant.
  let source: string;
  try {
    source = raw
      .replace(/\/\*[\s\S]*?\*\//g, blankKeepNewlines)
      .replace(/(^|[\s,;()[\]{}])(\/\/.*)$/gm, (_m, prefix, comment) => prefix + ' '.repeat(comment.length));
  } catch {
    return [];
  }

  const framework = detectTsFramework(source, filePath);
  const routes: RouteDefinition[] = [];
  const lines = source.split('\n');

  function lineOf(index: number): number {
    return source.slice(0, index).split('\n').length;
  }

  // ── Next.js App Router ────────────────────────────────────────────────────
  if (framework === 'nextjs-app') {
    // Derive path from file location: app/users/route.ts → /users.
    // Force a leading slash first: the analyze pipeline passes REPO-RELATIVE paths
    // (e.g. `app/api/posts/route.ts`), and `lastIndexOf('/app/')` would miss the
    // leading `app/` segment — collapsing the route to `/` and breaking both the
    // route inventory and the cross-service edge. The absolute form is unaffected.
    const rel = '/' + filePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const appIdx = rel.lastIndexOf('/app/');
    let routePath = '/';
    if (appIdx >= 0) {
      routePath = rel.slice(appIdx + 4).replace(/\/route\.[jt]sx?$/, '') || '/';
      // Remove dynamic segments brackets for display: [id] → :id
      routePath = routePath.replace(/\[([^\]]+)\]/g, ':$1');
    }

    const re = new RegExp(NEXTJS_APP_ROUTER_RE.source, NEXTJS_APP_ROUTER_RE.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) {
      // Extract handler body for contract detection (scan next 500 chars)
      const handlerBody = source.slice(m.index, m.index + 500);
      const contract = extractContractFromHandler(handlerBody);
      routes.push({
        file: filePath,
        method: m[1].toUpperCase(),
        path: routePath,
        normalizedPath: normalizeUrl(routePath),
        handlerName: m[1],
        framework: 'nextjs-app',
        line: lineOf(m.index),
        ...contract,
      });
    }
    return routes;
  }

  // ── NestJS ────────────────────────────────────────────────────────────────
  if (framework === 'nestjs') {
    // Collect controller prefixes
    const ctrlRe = new RegExp(NESTJS_CONTROLLER_RE.source, NESTJS_CONTROLLER_RE.flags);
    let ctrlPrefix = '';
    const ctrlMatch = ctrlRe.exec(source);
    if (ctrlMatch) {
      ctrlPrefix = ctrlMatch[1] ? `/${ctrlMatch[1].replace(/^\//, '')}` : '';
    }

    const methodRe = new RegExp(NESTJS_METHOD_RE.source, NESTJS_METHOD_RE.flags);
    let m: RegExpExecArray | null;
    while ((m = methodRe.exec(source)) !== null) {
      const httpMethod = m[1].toUpperCase();
      const subPath = m[2] ? `/${m[2].replace(/^\//, '')}` : '';
      const fullPath = `${ctrlPrefix}${subPath}` || '/';

      // Find handler function name on subsequent lines
      const afterDecorator = source.slice(m.index + m[0].length);
      const handlerMatch = NESTJS_HANDLER_RE.exec(afterDecorator.slice(0, 200));
      const handlerName = handlerMatch?.[1] ?? 'unknown';

      // Extract contract from decorator + handler context (scan next 400 chars)
      const handlerContext = source.slice(m.index, m.index + 400);
      const contract = extractContractFromHandler(handlerContext);

      routes.push({
        file: filePath,
        method: httpMethod,
        path: fullPath,
        normalizedPath: normalizeUrl(fullPath),
        handlerName,
        framework: 'nestjs',
        line: lineOf(m.index),
        ...contract,
      });
    }
    return routes;
  }

  // ── Express / Hono / Fastify / Koa / Elysia ───────────────────────────────
  // Collect prefix map from .use() calls (best-effort)
  const prefixes: string[] = [];
  const useRe = new RegExp(EXPRESS_USE_RE.source, EXPRESS_USE_RE.flags);
  let um: RegExpExecArray | null;
  while ((um = useRe.exec(source)) !== null) {
    prefixes.push(um[1]);
  }

  const routeRe = new RegExp(EXPRESS_ROUTE_RE.source, EXPRESS_ROUTE_RE.flags);
  let m: RegExpExecArray | null;
  while ((m = routeRe.exec(source)) !== null) {
    const method = m[1].toUpperCase();
    let path = m[2];

    // Apply a prefix if the route is relative (no leading slash)
    if (!path.startsWith('/') && prefixes.length > 0) {
      path = `${prefixes[0]}/${path}`;
    }

    // EXPRESS_ROUTE_RE opens with `(?:^|[\s;(,])` so the match can start on the
    // character BEFORE the receiver — and when a route registration begins a line
    // (the common top-level `app.get(...)` idiom), that leading char is the prior
    // line's newline, so `m.index` lands one line early. Advance to the actual
    // receiver token before computing the line, or the handler-name lookup reads
    // the previous line (e.g. a `function h(req, res)` def → grabs `res`) and the
    // cross-service edge / route-handler synthesis silently fails to wire.
    const recOffset = Math.max(0, m[0].search(/(?:app|router|server|api|fastify|r)\s*\./));
    const routeLine = lineOf(m.index + recOffset);

    // Find the handler name from the route registration line
    const lineText = lines[routeLine - 1] ?? '';
    const handlerMatch = lineText.match(/,\s*(?:async\s+)?(?:function\s+)?(\w+)\s*[,)]/);
    const handlerName = handlerMatch?.[1] ?? 'handler';

    // Extract contract from route context (scan next 600 chars)
    const routeContext = source.slice(m.index, m.index + 600);
    const contract = extractContractFromHandler(routeContext);

    routes.push({
      file: filePath,
      method,
      path,
      normalizedPath: normalizeUrl(path),
      handlerName,
      framework,
      line: routeLine,
      ...contract,
    });
  }

  return routes;
}

// ============================================================================
// ROUTE INVENTORY
// ============================================================================

export interface RouteInventory {
  total: number;
  byMethod: Record<string, number>;
  byFramework: Record<string, number>;
  routes: Array<{
    method: string;
    path: string;
    framework: string;
    file: string;
    handler: string;
    requestBodyType?: string;
    responseType?: string;
    contractSource: 'annotation' | 'validator' | 'none';
  }>;
}

/**
 * Build a complete route inventory from all source files.
 * Combines Python routes (extractRouteDefinitions) and TS/JS routes
 * (extractTsRouteDefinitions) into a single summary.
 *
 * @param filePaths - Absolute paths to all source files in the project
 * @param rootDir   - Project root for computing relative paths
 */
export async function buildRouteInventory(
  filePaths: string[],
  rootDir: string,
  onOversized?: OversizedFileObserver,
): Promise<RouteInventory> {
  const { relative } = await import('node:path');

  // Collect per-file routes over a BOUNDED scan and flatten in filePaths order.
  // `mapFilesBounded` resolves in INPUT order regardless of completion order (and
  // regardless of its concurrency), so the inventory is a deterministic function of the
  // file list — pushing into a shared array inside the callbacks would append in
  // I/O-completion order (the byte-determinism hazard `extractAllHttpEdges` documents
  // and fixes above).
  const perFile = await mapFilesBounded(filePaths, async (fp): Promise<RouteDefinition[]> => {
    // Routes declared inside test files (e.g. a `fastify.get('/error')` set up by a
    // test harness) are fixtures, not the app's real API surface — exclude them so the
    // inventory doesn't report phantom endpoints.
    if (isTestFile(fp)) return [];
    const ext = extname(fp).toLowerCase();
    if (['.py', '.pyw'].includes(ext)) return extractRouteDefinitions(fp, undefined, onOversized);
    if (['.ts', '.tsx', '.js', '.jsx', '.mjs'].includes(ext)) {
      return extractTsRouteDefinitions(fp, undefined, onOversized);
    }
    if (ext === '.java') return extractJavaRouteDefinitions(fp, undefined, onOversized);
    return [];
  });
  const allRoutes: RouteDefinition[] = perFile.flat();

  const byMethod: Record<string, number> = {};
  const byFramework: Record<string, number> = {};

  for (const r of allRoutes) {
    byMethod[r.method] = (byMethod[r.method] ?? 0) + 1;
    byFramework[r.framework] = (byFramework[r.framework] ?? 0) + 1;
  }

  return {
    total: allRoutes.length,
    byMethod,
    byFramework,
    routes: allRoutes.map(r => ({
      method: r.method,
      path: r.path,
      framework: r.framework,
      file: relative(rootDir, r.file),
      handler: r.handlerName,
      requestBodyType: r.requestBodyType,
      responseType: r.responseType,
      contractSource: r.contractSource,
    })),
  };
}
