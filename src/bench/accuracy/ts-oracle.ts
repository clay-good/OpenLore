/**
 * The TypeScript compiler as the accuracy check's oracle: its project settings, and where a
 * function the index holds declares its name. The compiler is asked for references at that
 * offset, so a text match that lands on a parameter or a local of the same name would ask about
 * the wrong symbol (round 1 review).
 */
import ts from 'typescript';

/**
 * The compiler options of the root `tsconfig.json`, or none. A root that only lists project
 * references is refused: one language service reads one project, and the path aliases of the
 * others would go unresolved, so a used function would look unused (round 2 review).
 */
export function rootCompilerOptions(root: string): ts.CompilerOptions {
  const configPath = ts.findConfigFile(root, ts.sys.fileExists, 'tsconfig.json');
  if (!configPath) return {};
  const raw = ts.readConfigFile(configPath, ts.sys.readFile).config as { references?: unknown[] } | undefined;
  if (Array.isArray(raw?.references) && raw.references.length) {
    throw new Error(`${configPath} uses project references, which the compiler oracle does not follow.`);
  }
  return ts.parseJsonConfigFileContent(raw, ts.sys, root).options;
}

/** The span and name of an indexed function (UTF-16 offsets, as the compiler counts them). */
export interface NamedSpan { name: string; startIndex: number; endIndex: number }

/**
 * The offset of the name `n` declares, or -1: a function, method, accessor or property whose name
 * starts in the span, or the variable that an arrow or function expression starting in the span is
 * assigned to. The first such name wins.
 */
export function declaredNamePosition(sf: ts.SourceFile, n: NamedSpan): number {
  let best = -1;
  const inSpan = (pos: number) => pos >= n.startIndex && pos < n.endIndex;
  const visit = (node: ts.Node): void => {
    if (node.end <= n.startIndex || node.getFullStart() >= n.endIndex) return;
    let at = -1;
    const name = (node as ts.Node & { name?: ts.Node }).name;
    if ((ts.isFunctionLike(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node))
      && name && (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) && name.text === n.name
      && inSpan(name.getStart(sf))) at = name.getStart(sf);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === n.name
      && node.initializer && inSpan(node.initializer.getStart(sf))) at = node.name.getStart(sf);
    if (at >= 0 && (best < 0 || at < best)) best = at;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return best;
}
