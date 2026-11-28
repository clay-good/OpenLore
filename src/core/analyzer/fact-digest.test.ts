/**
 * The fact digest (change: add-incremental-early-cutoff) is equal for edits no dependent can see,
 * and different for every edit one can. Each "equal" case is paired with a near-identical edit
 * that must differ, so a digest that ignored the whole file would fail the suite.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { computeFactDigest, FACT_DIGEST_VERSION } from './fact-digest.js';
import Parser from 'tree-sitter';
import TS from 'tree-sitter-typescript';
import Python from 'tree-sitter-python';
import Go from 'tree-sitter-go';
import {
  FACT_SKELETON_WHITESPACE_BOUNDS, computeFactSkeleton, computeFactSkeletonWith, nodeCursor, type HashTreeNode,
} from './symbol-content-hash.js';

/** A digest that must exist: an "equal" assertion over two `undefined`s would prove nothing. */
const digest = async (content: string, language = 'TypeScript', path = 'src/a.ts'): Promise<string | undefined> => {
  const d = await computeFactDigest({ path, content, language });
  expect(d, `no digest for ${path}`).toMatch(/^[0-9a-f]{64}$/);
  return d;
};
/** For the cases that must carry NO digest. */
const rawDigest = (content: string, language: string, path: string): Promise<string | undefined> =>
  computeFactDigest({ path, content, language });

const TS_BASE = [
  "import { helper } from './helper.js';",
  '',
  'export function alpha(x: number): number {',
  '  const y = helper(x);',
  '  return y + 1;',
  '}',
  '',
  'export class Box {',
  '  open(n: number): number { return alpha(n); }',
  '}',
  '',
].join('\n');

describe('fact digest — TypeScript', () => {
  it('is defined for a clean file and stable across calls', async () => {
    const a = await digest(TS_BASE);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await digest(TS_BASE)).toBe(a);
    expect(FACT_DIGEST_VERSION).toBeGreaterThan(0);
  });

  it('a comment block inserted at the top gives the same digest', async () => {
    expect(await digest('/**\n * Licensed under MIT.\n * Header.\n */\n\n' + TS_BASE)).toBe(await digest(TS_BASE));
  });

  it('own-line and end-of-line comments inside a body give the same digest', async () => {
    const edited = TS_BASE
      .replace('  const y = helper(x);', '  // compute y first\n  const y = helper(x); // trailing note')
      .replace('  return y + 1;', '  /* block\n     comment */\n  return y + 1;');
    expect(await digest(edited)).toBe(await digest(TS_BASE));
  });

  it('a re-indent and blank lines give the same digest', async () => {
    const reindented = TS_BASE.split('\n').map(l => l.replace(/^( +)/, m => m + m)).join('\n')
      .replace('export class Box {', '\n\nexport class Box {   ');
    expect(reindented).not.toBe(TS_BASE);
    expect(await digest(reindented)).toBe(await digest(TS_BASE));
  });

  it('a signature edit gives a different digest', async () => {
    expect(await digest(TS_BASE.replace('alpha(x: number)', 'alpha(x: number, z = 2)'))).not.toBe(await digest(TS_BASE));
  });

  it('a call edit gives a different digest', async () => {
    expect(await digest(TS_BASE.replace('return y + 1;', 'return helper(y) + 1;'))).not.toBe(await digest(TS_BASE));
  });

  it('an import edit gives a different digest', async () => {
    expect(await digest(TS_BASE.replace("'./helper.js'", "'./helper2.js'"))).not.toBe(await digest(TS_BASE));
  });

  it('a body edit with no new call gives a different digest (the skeleton keeps every token)', async () => {
    expect(await digest(TS_BASE.replace('return y + 1;', 'return y + 2;'))).not.toBe(await digest(TS_BASE));
  });

  it('a docstring edit gives a different digest, even though the comment is dropped from the skeleton', async () => {
    const withDoc = TS_BASE.replace('export function alpha', '/** Adds one. */\nexport function alpha');
    const otherDoc = TS_BASE.replace('export function alpha', '/** Adds two. */\nexport function alpha');
    expect(await digest(withDoc)).not.toBe(await digest(otherDoc));
  });

  it('a deprecation marker added in a comment gives a different digest', async () => {
    const plain = TS_BASE.replace('export function alpha', '/** Adds one. */\nexport function alpha');
    const deprecated = TS_BASE.replace('export function alpha', '/**\n * Adds one.\n * @deprecated use beta\n */\nexport function alpha');
    expect(await digest(deprecated)).not.toBe(await digest(plain));
  });

  it('a comment inside an argument list is kept (a reader may take it for an argument)', async () => {
    const before = TS_BASE.replace('helper(x);', 'helper(\n    x,\n  );');
    const after = TS_BASE.replace('helper(x);', 'helper(\n    // the input\n    x,\n  );');
    expect(await digest(after)).not.toBe(await digest(before));
  });

  it('an inline comment between two tokens on one line is kept', async () => {
    const a = TS_BASE.replace('return y + 1;', 'return y /* a */ + 1;');
    const b = TS_BASE.replace('return y + 1;', 'return y /* b */ + 1;');
    expect(await digest(a)).not.toBe(await digest(b));
  });

  it('a directive comment is kept', async () => {
    const a = TS_BASE.replace('  return y + 1;', '  // @ts-expect-error\n  return y + 1;');
    const b = TS_BASE.replace('  return y + 1;', '  // an ordinary note\n  return y + 1;');
    expect(await digest(a)).not.toBe(await digest(b));
  });

  it('joining two statements onto one line gives a different digest (line-anchored readers)', async () => {
    const split = "import { a } from './a.js';\nimport { b } from './b.js';\nexport const c = a + b;\n";
    const joined = "import { a } from './a.js'; import { b } from './b.js';\nexport const c = a + b;\n";
    expect(await digest(joined)).not.toBe(await digest(split));
  });

  it('changing the spacing between two tokens on one line gives a different digest', async () => {
    expect(await digest(TS_BASE.replace('y + 1', 'y  +  1'))).not.toBe(await digest(TS_BASE));
  });

  it('re-indenting the inside of a template literal gives a different digest (it is string content)', async () => {
    const a = 'export const sql = `\n  select 1\n`;\n';
    const b = 'export const sql = `\n    select 1\n`;\n';
    expect(await digest(b)).not.toBe(await digest(a));
  });

  it('a file with a syntax error carries no digest', async () => {
    expect(await rawDigest('export function broken( {\n', 'TypeScript', 'src/a.ts')).toBeUndefined();
  });

  it('a language with no extractor carries no digest', async () => {
    expect(await rawDigest('# title\n', 'unknown', 'README.md')).toBeUndefined();
  });

  it('a file whose code is pulled out of markup carries no digest (markup edits would read as layout)', async () => {
    expect(await rawDigest('<template><div/></template>\n<script>export function a() {}</script>\n', 'Vue', 'src/A.vue')).toBeUndefined();
    expect(await rawDigest('<html><script>function a() {}</script></html>\n', 'JavaScript', 'index.html')).toBeUndefined();
  });

  it('the same content at another path gives a different digest', async () => {
    expect(await digest(TS_BASE, 'TypeScript', 'src/b.ts')).not.toBe(await digest(TS_BASE));
  });
});

describe('fact digest — Python (layout is syntax)', () => {
  const PY = 'import os\n\n\ndef f(x):\n    if x:\n        g()\n    h()\n    return x\n';

  it('comments and a consistent re-indent give the same digest', async () => {
    const commented = '# header\n' + PY.replace('    h()', '    # why h\n    h()  # trailing');
    expect(await digest(commented, 'Python', 'a.py')).toBe(await digest(PY, 'Python', 'a.py'));
    const reindented = PY.replace(/^( +)/gm, m => m + m);
    expect(await digest(reindented, 'Python', 'a.py')).toBe(await digest(PY, 'Python', 'a.py'));
  });

  it('moving a statement into a block gives a different digest, though every token is the same', async () => {
    const moved = PY.replace('    h()', '        h()');
    expect(await digest(moved, 'Python', 'a.py')).not.toBe(await digest(PY, 'Python', 'a.py'));
  });

  it('a `type:` comment is a directive and is kept', async () => {
    const a = PY.replace('    return x', '    y = x  # type: int\n    return x');
    const b = PY.replace('    return x', '    y = x  # just a note\n    return x');
    expect(await digest(a, 'Python', 'a.py')).not.toBe(await digest(b, 'Python', 'a.py'));
  });
});

describe('fact digest — Go and Java', () => {
  it('Go: a comment line inside a function gives the same digest; a call edit does not', async () => {
    const go = 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("a")\n}\n';
    const commented = go.replace('\tfmt.Println("a")', '\t// say a\n\tfmt.Println("a")');
    expect(await digest(commented, 'Go', 'main.go')).toBe(await digest(go, 'Go', 'main.go'));
    expect(await digest(go.replace('Println', 'Printf'), 'Go', 'main.go')).not.toBe(await digest(go, 'Go', 'main.go'));
  });

  it('Java: a comment above a method gives the same digest; a package edit does not', async () => {
    const java = 'package a.b;\n\npublic class C {\n  void m() { n(); }\n  void n() {}\n}\n';
    const commented = java.replace('  void n() {}', '  // n does nothing\n  void n() {}');
    expect(await digest(commented, 'Java', 'C.java')).toBe(await digest(java, 'Java', 'C.java'));
    expect(await digest(java.replace('package a.b;', 'package a.c;'), 'Java', 'C.java')).not.toBe(await digest(java, 'Java', 'C.java'));
  });
});

describe('fact digest — the resolution readers are run, quirks and all', () => {
  // Found by review: these readers parse raw text, so a comment the tree ignores can still change
  // what they hand other files. The digest runs them instead of trusting the skeleton.
  it('PHP: a `#` comment that the namespace reader takes for a class declaration changes the digest', async () => {
    const php = '<?php\nnamespace App;\nclass Other { public function run() { return 1; } }\n';
    const base = await digest(php, 'PHP', 'src/Other.php');
    expect(await digest(php.replace('class Other', '// a plain note\nclass Other'), 'PHP', 'src/Other.php')).toBe(base);
    expect(await digest(php.replace('class Other', '# class Helper was split out\nclass Other'), 'PHP', 'src/Other.php')).not.toBe(base);
  });

  it('TS barrel: a `/*` inside a line comment that the export reader mis-masks changes the digest', async () => {
    const barrel = "// exports\nexport { foo } from './impl';\n// end\n";
    const base = await digest(barrel, 'TypeScript', 'src/lib/index.ts');
    expect(await digest(barrel.replace('// exports', '// exported names'), 'TypeScript', 'src/lib/index.ts')).toBe(base);
    expect(await digest(barrel.replace('// exports', '// exports (see /* below)').replace('// end', '// end */'), 'TypeScript', 'src/lib/index.ts')).not.toBe(base);
  });
});

describe('fact skeleton whitespace bounds cover the cross-file readers', () => {
  /**
   * A bounded whitespace quantifier makes a reader's answer depend on HOW MUCH whitespace sits at a
   * line break, which the skeleton records only as a length class. Every bound used under the
   * analyzer must be a class edge, or belong to a reader whose output is the file's OWN records
   * (rebuilt on every edit, cut off or not). A new bound fails here until it is classified.
   */
  const OWN_RECORDS_ONLY = new Set([
    'cha.ts',               // receiver declarations inside one caller body: that file's own edges
    'schema-extractor.ts',  // the file's own schema inventory entry
    'iac/classify-yaml.ts', // IaC documents, which have no fact digest
    'artifact-generator.ts', // the OpenAPI sniff of a YAML/JSON document
  ]);

  it('lists every bounded whitespace quantifier', () => {
    const root = join(__dirname);
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const abs = join(dir, name);
        if (statSync(abs).isDirectory()) { walk(abs); continue; }
        if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
        const rel = abs.slice(root.length + 1).split('\\').join('/');
        const text = readFileSync(abs, 'utf8');
        for (const m of text.matchAll(/(?:\\s|\[ \\t\])\{\d+,(\d+)\}/g)) {
          const bound = Number(m[1]);
          if (OWN_RECORDS_ONLY.has(rel)) continue;
          if (!FACT_SKELETON_WHITESPACE_BOUNDS.includes(bound)) found.push(`${rel}: ${m[0]}`);
        }
      }
    };
    walk(root);
    expect(found).toEqual([]);
  });
});

describe('fact skeleton — the cursor walk and the node walk agree', () => {
  // The production walk uses tree-sitter's cursor; the node adapter is the plain reading of the
  // algorithm. Equal hashes on real files mean the cursor visits what the algorithm describes.
  const parse = (language: unknown, content: string): HashTreeNode => {
    const parser = new Parser();
    parser.setLanguage(language as Parser.Language);
    return parser.parse(content).rootNode as unknown as HashTreeNode;
  };
  const both = (root: HashTreeNode, content: string): [string, string] =>
    [computeFactSkeleton(root, content), computeFactSkeletonWith(nodeCursor(root), content)];

  it('on this repository\'s own analyzer sources', () => {
    const tsLang = (TS as unknown as { typescript: unknown }).typescript;
    const dir = join(__dirname);
    const files = readdirSync(dir).filter(f => f.endsWith('.ts')).slice(0, 40);
    expect(files.length).toBeGreaterThan(20);
    for (const f of files) {
      const content = readFileSync(join(dir, f), 'utf8');
      const [cursorHash, nodeHash] = both(parse(tsLang, content), content);
      expect(cursorHash, f).toBe(nodeHash);
    }
  });

  it('on Python and Go, where layout is syntax', () => {
    const py = 'import os\n\n# c\ndef f(x):\n    if x:\n        g()  # t\n    s = """a\n  b"""\n    return x\n';
    const go = 'package main\n\n// c\nfunc main() {\n\t// d\n\tx := `a\n  b`\n\t_ = x\n}\n';
    for (const [lang, content] of [[Python, py], [Go, go]] as const) {
      const [cursorHash, nodeHash] = both(parse(lang, content), content);
      expect(cursorHash).toBe(nodeHash);
    }
  });
});
