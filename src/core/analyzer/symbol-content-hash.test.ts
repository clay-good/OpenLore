/**
 * Normalized per-symbol content hashes (change: add-symbol-content-hashes).
 */

import { describe, it, expect } from 'vitest';
import { dispatchFileExtract, extractFileWithContentHashes } from './call-graph.js';
import { computeFileContentHashes, type HashTreeNode } from './symbol-content-hash.js';
import { hashSpan } from '../decisions/anchor.js';

async function hashesOf(path: string, content: string, language: string) {
  const r = await extractFileWithContentHashes({ path, content, language });
  expect(r?.contentHashes).toBeDefined();
  const bySymbol = new Map<string, string>();
  for (const s of r!.contentHashes!.symbols) bySymbol.set(s.id, s.hash);
  return { bySymbol, residual: r!.contentHashes!.residual, layout: r!.contentHashes!.layout, names: r!.contentHashes!.residualNames, imports: r!.contentHashes!.imports, result: r! };
}

const TEN = Array.from({ length: 10 }, (_, i) => `export function f${i}(x: number): number {\n  return x + ${i};\n}\n`).join('\n');

describe('normalized symbol content hashes', () => {
  it('a formatting- and comment-only edit hashes identically, while the raw span hash changes', async () => {
    const before = `import { a } from './a';\n\n// helper\nexport function add(x: number, y: number) {\n  return a(x) + y; // sum\n}\n`;
    const after = `import { a } from './a';\n\n/** reworded helper */\nexport function add(\n    x: number,\n    y: number\n) {\n        /* a new block comment */\n        return a(x)   +   y;\n}\n`;
    const b = await hashesOf('src/m.ts', before, 'TypeScript');
    const h = await hashesOf('src/m.ts', after, 'TypeScript');
    expect(h.bySymbol.get('src/m.ts::add')).toBe(b.bySymbol.get('src/m.ts::add'));
    expect(h.residual).toBe(b.residual);
    const span = (r: typeof b, src: string) => {
      const n = r.result.nodes.find(x => x.id === 'src/m.ts::add')!;
      return hashSpan(src.slice(n.startIndex, n.endIndex));
    };
    expect(span(h, after)).not.toBe(span(b, before));
  });

  it('hashes are 16 lowercase hex characters, the hashSpan discipline', async () => {
    const r = await hashesOf('src/m.ts', 'function f() { return 1; }\n', 'TypeScript');
    expect(r.bySymbol.get('src/m.ts::f')).toMatch(/^[0-9a-f]{16}$/);
    expect(r.residual).toMatch(/^[0-9a-f]{16}$/);
  });

  it('a one-function edit in a ten-function file changes exactly that hash', async () => {
    const edited = TEN.replace('return x + 4;', 'return x - 4;');
    const b = await hashesOf('src/ten.ts', TEN, 'TypeScript');
    const h = await hashesOf('src/ten.ts', edited, 'TypeScript');
    const changed = [...b.bySymbol].filter(([id, hash]) => h.bySymbol.get(id) !== hash).map(([id]) => id);
    expect(changed).toEqual(['src/ten.ts::f4']);
    expect(h.residual).toBe(b.residual);
  });

  it('Python: moving a statement out of a block changes the hash (indentation is structure)', async () => {
    const inside = 'def f(a):\n    if a:\n        x()\n        y()\n    return 1\n';
    const outside = 'def f(a):\n    if a:\n        x()\n    y()\n    return 1\n';
    const b = await hashesOf('m.py', inside, 'Python');
    const h = await hashesOf('m.py', outside, 'Python');
    expect(h.bySymbol.get('m.py::f')).not.toBe(b.bySymbol.get('m.py::f'));
  });

  it('Python: a re-wrapped call and a changed comment hash identically', async () => {
    const b = await hashesOf('m.py', 'def f(a):\n    # one\n    return g(a, 1)\n', 'Python');
    const h = await hashesOf('m.py', 'def f(a):\n    # two\n    return g(\n        a,\n        1\n    )\n', 'Python');
    expect(h.bySymbol.get('m.py::f')).toBe(b.bySymbol.get('m.py::f'));
  });

  it('whitespace inside a template literal is content', async () => {
    const b = await hashesOf('src/t.ts', 'function f(a: string, b: string) { return `${a} ${b}`; }\n', 'TypeScript');
    const h = await hashesOf('src/t.ts', 'function f(a: string, b: string) { return `${a}  ${b}`; }\n', 'TypeScript');
    expect(h.bySymbol.get('src/t.ts::f')).not.toBe(b.bySymbol.get('src/t.ts::f'));
  });

  it('a module-level change moves the residual and no symbol hash', async () => {
    const b = await hashesOf('src/m.ts', `const LIMIT = 1;\nexport function f() { return LIMIT; }\n`, 'TypeScript');
    const h = await hashesOf('src/m.ts', `const LIMIT = 2;\nexport function f() { return LIMIT; }\n`, 'TypeScript');
    expect(h.bySymbol.get('src/m.ts::f')).toBe(b.bySymbol.get('src/m.ts::f'));
    expect(h.residual).not.toBe(b.residual);
  });

  it('a reorder keeps every hash but not the order; a rename keeps the residual', async () => {
    const one = 'function a() { return 1; }\nfunction b() { return 2; }\n';
    const swapped = 'function b() { return 2; }\nfunction a() { return 1; }\n';
    const renamed = 'function a2() { return 1; }\nfunction b() { return 2; }\n';
    const x = await hashesOf('src/o.ts', one, 'TypeScript');
    const y = await hashesOf('src/o.ts', swapped, 'TypeScript');
    const z = await hashesOf('src/o.ts', renamed, 'TypeScript');
    expect(y.residual).toBe(x.residual);
    expect(y.layout).not.toEqual(x.layout);   // the reorder shows in the file's shape
    expect(z.residual).toBe(x.residual);
    expect(z.bySymbol.get('src/o.ts::a2')).not.toBe(x.bySymbol.get('src/o.ts::a'));
  });

  it('Go: a directive comment is code, an ordinary comment is not', async () => {
    const base = 'package p\n\n// Doc.\nfunc F() int {\n\t// note\n\treturn 1\n}\n';
    const b = await hashesOf('p.go', base, 'Go');
    const plain = await hashesOf('p.go', base.replace('// note', '// changed note'), 'Go');
    const directive = await hashesOf('p.go', base.replace('// note', '//go:noinline'), 'Go');
    expect(plain.bySymbol.get('p.go::F')).toBe(b.bySymbol.get('p.go::F'));
    expect(directive.bySymbol.get('p.go::F')).not.toBe(b.bySymbol.get('p.go::F'));
  });

  it('text in comment syntax that changes behavior is hashed as code', async () => {
    const rb = (flag: string) => `# frozen_string_literal: ${flag}\ndef build\n  +"x"\nend\n`;
    const a = await hashesOf('lib/a.rb', rb('true'), 'Ruby');
    const b = await hashesOf('lib/a.rb', rb('false'), 'Ruby');
    expect(b.residual).not.toBe(a.residual);

    const sh = (interp: string) => `#!/bin/${interp}\nrun() {\n  echo hi\n}\n`;
    const s1 = await hashesOf('s.sh', sh('bash'), 'Bash');
    const s2 = await hashesOf('s.sh', sh('sh'), 'Bash');
    expect(s2.residual).not.toBe(s1.residual);

    const ts = (pragma: string) => `export function f(x: number) {\n  ${pragma}\n  return x;\n}\n`;
    const t1 = await hashesOf('src/p.ts', ts('// @ts-expect-error legacy'), 'TypeScript');
    const t2 = await hashesOf('src/p.ts', ts('// ordinary note'), 'TypeScript');
    const t3 = await hashesOf('src/p.ts', ts('// another ordinary note'), 'TypeScript');
    expect(t1.bySymbol.get('src/p.ts::f')).not.toBe(t2.bySymbol.get('src/p.ts::f'));
    expect(t3.bySymbol.get('src/p.ts::f')).toBe(t2.bySymbol.get('src/p.ts::f'));
  });

  it('adding a symbol leaves the residual and every other hash alone', async () => {
    const before = 'const LIMIT = 1;\nfunction a() { return LIMIT; }\nfunction b() { return 2; }\n';
    const after = 'const LIMIT = 1;\nfunction a() { return LIMIT; }\nfunction b() { return 2; }\nfunction c() { return 3; }\n';
    const x = await hashesOf('src/add.ts', before, 'TypeScript');
    const y = await hashesOf('src/add.ts', after, 'TypeScript');
    expect(y.residual).toBe(x.residual);
    expect(y.bySymbol.get('src/add.ts::a')).toBe(x.bySymbol.get('src/add.ts::a'));
    expect(y.bySymbol.get('src/add.ts::b')).toBe(x.bySymbol.get('src/add.ts::b'));
    expect(y.layout.filter(e => e.startsWith('S:'))).toEqual([...x.layout.filter(e => e.startsWith('S:')), 'S:src/add.ts::c']);
  });

  it('module-level code moving across a symbol changes the layout', async () => {
    const before = 'main();\nfunction main() { return 1; }\n';
    const after = 'function main() { return 1; }\nmain();\n';
    const x = await hashesOf('src/lay.ts', before, 'TypeScript');
    const y = await hashesOf('src/lay.ts', after, 'TypeScript');
    expect(y.residual).toBe(x.residual);            // the same module-level tokens
    expect(y.layout).not.toEqual(x.layout);         // in a different place
  });

  it('module-level names come from the walk, so a doc comment naming a symbol is not one', async () => {
    const src = '/** Uses {@link helper} for rounding. */\nexport function helper(x: number) { return x + 1; }\n' +
      'const TABLE = { pick: "helper" };\nexport function other() { return TABLE; }\n';
    const r = await hashesOf('src/n.ts', src, 'TypeScript');
    // `helper` is named by the string literal in the module-level table, not by the comment…
    expect(r.names).toContain('helper');
    const noTable = await hashesOf('src/n2.ts', '/** Uses {@link helper} for rounding. */\nexport function helper(x: number) { return x + 1; }\n', 'TypeScript');
    expect(noTable.names).not.toContain('helper');
  });

  it('a normal extraction carries no content hashes (analyze never pays for the walk)', async () => {
    const r = await dispatchFileExtract({ path: 'src/m.ts', content: 'function f() { return 1; }\n', language: 'TypeScript' });
    expect(r).toBeDefined();
    expect('contentHashes' in r!).toBe(false);
  });

  it('is iterative: a deeply nested tree does not overflow the stack', () => {
    let node: HashTreeNode = { type: 'leaf', startIndex: 0, endIndex: 1, children: [] };
    for (let i = 0; i < 200_000; i++) node = { type: 'n', startIndex: 0, endIndex: 1, children: [node] };
    const r = computeFileContentHashes(node, [{ id: 'x', startIndex: 0, endIndex: 1 }], 'a');
    expect(r.symbols[0].hash).toMatch(/^[0-9a-f]{16}$/);
  });

  it('refuses a residual when span tokens are interleaved with residual tokens', () => {
    const leaf = (type: string, s: number): HashTreeNode => ({ type, startIndex: s, endIndex: s + 1, children: [] });
    // R[0,4) = a[0,1) X[1,4); X = b c d. Span [0,3) holds a, b, c; X straddles its end.
    const root: HashTreeNode = {
      type: 'R', startIndex: 0, endIndex: 4,
      children: [leaf('a', 0), { type: 'X', startIndex: 1, endIndex: 4, children: [leaf('b', 1), leaf('c', 2), leaf('d', 3)] }],
    };
    const r = computeFileContentHashes(root, [{ id: 's', startIndex: 0, endIndex: 3 }], 'abcd');
    expect(r.residual).toBeUndefined();
    expect(r.residualUnavailable).toBe('span-not-contiguous');
    const whole = computeFileContentHashes(root, [{ id: 's', startIndex: 1, endIndex: 4 }], 'abcd');
    expect(whole.residual).toMatch(/^[0-9a-f]{16}$/);
    expect(computeFileContentHashes(root, [{ id: 'bad', startIndex: 5, endIndex: 2 }], 'abcd').residualUnavailable).toBe('invalid-span');
  });

  // change: add-behavior-neutral-change-verdict — a wrong "neutral" tells the agent to skip checks,
  // so every comment a tool or the run time reads must hash as code. Each row is checked both ways:
  // the directive moves a hash, and an ordinary comment in the same place does not.
  describe('comments that tools or the run time read are hashed as code', () => {
    /** Every hash of the file, so a row passes whether its comment sits in a symbol or at module level. */
    const signature = async (path: string, content: string, language: string): Promise<string> => {
      const r = await hashesOf(path, content, language);
      return JSON.stringify([[...r.bySymbol], r.residual, r.imports.map(i => i.hash)]);
    };
    const ts = (c: string) => `export function f(x: number) {\n  ${c}\n  return x;\n}\n`;
    const js = (c: string) => `${c}\nexport function f(x) {\n  return x;\n}\n`;
    const py = (c: string) => `def f(x):\n    y = g(x)  ${c}\n    return y\n`;
    const go = (c: string) => `${c}\n\npackage p\n\nfunc F() int {\n\treturn 1\n}\n`;
    const goIn = (c: string) => `package p\n\nfunc F(x int) int {\n\tswitch x {\n\tcase 1:\n\t\tx++\n\t\t${c}\n\tdefault:\n\t}\n\treturn x\n}\n`;
    const rs = (c: string) => `${c}\nfn f(x: i32) -> i32 {\n    x\n}\n`;
    const php = (c: string) => `<?php\nclass A {\n    ${c}\n    public function f($x) {\n        return $x;\n    }\n}\n`;
    const rb = (c: string) => `${c}\ndef f(x)\n  x\nend\n`;
    const sh = (c: string) => `${c}\nrun() {\n  echo hi\n}\n`;
    const c = (x: string) => `int f(int x) {\n  switch (x) {\n    case 1:\n      x++;\n      ${x}\n    default:\n      break;\n  }\n  return x;\n}\n`;
    const java = (x: string) => `class A {\n  int f(int x) {\n    ${x}\n    return x;\n  }\n}\n`;
    const rows: Array<[name: string, language: string, path: string, make: (comment: string) => string, directive: string, plain: [string, string]]> = [
      ['// @ts-ignore', 'TypeScript', 'a.ts', ts, '// @ts-ignore', ['// a note', '// another note']],
      ['// @ts-expect-error', 'TypeScript', 'a.ts', ts, '// @ts-expect-error', ['// a note', '// another note']],
      ['eslint-disable-next-line', 'TypeScript', 'a.ts', ts, '// eslint-disable-next-line no-console', ['// a note', '// another note']],
      ['/* eslint-disable */', 'JavaScript', 'a.js', js, '/* eslint-disable */', ['/* a note */', '/* another note */']],
      ['/*#__PURE__*/', 'TypeScript', 'a.ts', (x) => `export function f() {\n  return ${x} g();\n}\n`, '/*#__PURE__*/', ['/* a note */', '/* another note */']],
      ['JSDoc type in a JavaScript file', 'JavaScript', 'a.js', js, '/** @param {number} x */', ['/** Adds. */', '/** Adds one. */']],
      ['sourceMappingURL', 'JavaScript', 'a.js', (x) => `export function f(x) {\n  return x;\n}\n${x}\n`, '//# sourceMappingURL=a.js.map', ['// a note', '// another note']],
      ['# type: ignore', 'Python', 'a.py', py, '# type: ignore', ['# a note', '# another note']],
      ['# noqa', 'Python', 'a.py', py, '# noqa', ['# a note', '# another note']],
      ['# noqa: E501', 'Python', 'a.py', py, '# noqa: E501', ['# a note', '# another note']],
      ['# noqa after other comment text', 'Python', 'a.py', py, '# long on purpose  # noqa: E501', ['# long on purpose', '# long by choice']],
      ['# type: ignore after other comment text', 'Python', 'a.py', py, '# legacy  # type: ignore[arg-type]', ['# legacy', '# old']],
      ['# pragma: no cover', 'Python', 'a.py', py, '# pragma: no cover', ['# a note', '# another note']],
      ['# pyright: ignore', 'Python', 'a.py', py, '# pyright: ignore', ['# a note', '# another note']],
      ['Python shebang', 'Python', 'a.py', (x) => `${x}\ndef f(x):\n    return x\n`, '#!/usr/bin/env python3', ['# a note', '# another note']],
      ['Python encoding cookie', 'Python', 'a.py', (x) => `${x}\ndef f(x):\n    return x\n`, '# -*- coding: latin-1 -*-', ['# a note', '# another note']],
      ['//go:build', 'Go', 'a.go', go, '//go:build linux', ['// a note', '// another note']],
      ['// +build', 'Go', 'a.go', go, '// +build linux', ['// a note', '// another note']],
      ['//go:noinline', 'Go', 'a.go', (x) => `package p\n\n${x}\nfunc F() int {\n\treturn 1\n}\n`, '//go:noinline', ['// a note', '// another note']],
      ['//nolint', 'Go', 'a.go', (x) => `package p\n\nfunc F() int {\n\treturn 1 ${x}\n}\n`, '//nolint:gomnd', ['// a note', '// another note']],
      ['Go generated marker', 'Go', 'a.go', go, '// Code generated by protoc-gen-go. DO NOT EDIT.', ['// a note', '// another note']],
      ['// fallthrough (C)', 'C', 'a.c', c, '/* FALLTHROUGH */', ['/* a note */', '/* another note */']],
      ['// NOLINT (C++)', 'C++', 'a.cpp', c, '// NOLINT', ['// a note', '// another note']],
      ['//nolint inside a switch', 'Go', 'a.go', goIn, '//nolint', ['// a note', '// another note']],
      ['Rust doc comment (a #[doc] attribute, and a doctest)', 'Rust', 'a.rs', rs, '/// Returns x.', ['// a note', '// another note']],
      ['Rust inner doc comment', 'Rust', 'a.rs', rs, '//! Crate docs.', ['// a note', '// another note']],
      ['Rust block doc comment', 'Rust', 'a.rs', rs, '/** Returns x. */', ['/* a note */', '/* another note */']],
      ['PHP docblock (read by reflection)', 'PHP', 'a.php', php, '/** @Route("/a") */', ['// a note', '// another note']],
      ['Ruby frozen_string_literal', 'Ruby', 'a.rb', rb, '# frozen_string_literal: true', ['# a note', '# another note']],
      ['Ruby Sorbet sigil', 'Ruby', 'a.rb', rb, '# typed: strict', ['# a note', '# another note']],
      ['# rubocop:disable', 'Ruby', 'a.rb', rb, '# rubocop:disable Metrics/AbcSize', ['# a note', '# another note']],
      ['Ruby magic comment in the emacs form', 'Ruby', 'a.rb', rb, '# -*- frozen_string_literal: true -*-', ['# a note', '# another note']],
      ['Lua tool directive', 'Lua', 'a.lua', (x) => `function f(x)\n  ${x}\n  return x\nend\n`, '-- luacheck: ignore', ['-- a note', '-- another note']],
      ['Scala coverage switch', 'Scala', 'a.scala', (x) => `object A {\n  def f(x: Int): Int = {\n    ${x}\n    x\n  }\n}\n`, '// $COVERAGE-OFF$', ['// a note', '// another note']],
      ['Swift lint directive', 'Swift', 'a.swift', (x) => `func f(x: Int) -> Int {\n  ${x}\n  return x\n}\n`, '// swiftlint:disable:next force_cast', ['// a note', '// another note']],
      ['Kotlin lint directive', 'Kotlin', 'a.kt', (x) => `fun f(x: Int): Int {\n  ${x}\n  return x\n}\n`, '// ktlint-disable no-wildcard-imports', ['// a note', '// another note']],
      ['C# analyzer marker', 'C#', 'a.cs', (x) => `${x}\nclass A {\n  int F(int x) {\n    return x;\n  }\n}\n`, '// <auto-generated/>', ['// a note', '// another note']],
      ['Elixir lint directive', 'Elixir', 'a.ex', (x) => `defmodule A do\n  def f(x) do\n    ${x}\n    x\n  end\nend\n`, '# credo:disable-for-next-line', ['# a note', '# another note']],
      ['a comment a minifier preserves', 'JavaScript', 'a.js', js, '/*! banner */', ['/* a note */', '/* another note */']],
      ['shell shebang', 'Bash', 'a.sh', sh, '#!/bin/sh', ['# a note', '# another note']],
      ['# shellcheck disable', 'Bash', 'a.sh', sh, '# shellcheck disable=SC2086', ['# a note', '# another note']],
      ['@SuppressWarnings in a comment', 'Java', 'A.java', java, '// @SuppressWarnings("unchecked")', ['// a note', '// another note']],
      ['// NOSONAR', 'Java', 'A.java', java, '// NOSONAR', ['// a note', '// another note']],
      ['SPDX license header', 'TypeScript', 'a.ts', js, '// SPDX-License-Identifier: MIT', ['// a note', '// another note']],
      ['copyright header', 'Python', 'a.py', (x) => `${x}\ndef f(x):\n    return x\n`, '# Copyright 2026 Example Corp.', ['# a note', '# another note']],
      ['license header block', 'Java', 'A.java', (x) => `${x}\nclass A {\n  int f(int x) {\n    return x;\n  }\n}\n`, '/* Licensed under the Apache License, Version 2.0 */', ['/* a note */', '/* another note */']],
      ['@generated marker', 'TypeScript', 'a.ts', js, '// @generated', ['// a note', '// another note']],
      ['@deprecated tag', 'TypeScript', 'a.ts', js, '/** @deprecated use g */', ['/** Adds. */', '/** Adds one. */']],
      // Built from parts: the runner reads this directive from any text in a test file, this one included.
      ['a test-environment docblock', 'TypeScript', 'a.ts', js, `// @${'vitest'}-environment ${'js'}dom`, ['// a note', '// another note']],
      ['triple-slash reference', 'TypeScript', 'a.ts', js, '/// <reference types="node" />', ['// a note', '// another note']],
      ['webpack magic comment', 'TypeScript', 'a.ts', (x) => `export function f() {\n  return import(${x} './m');\n}\n`, '/* webpackChunkName: "m" */', ['/* a note */', '/* another note */']],
      ['istanbul ignore', 'TypeScript', 'a.ts', ts, '/* istanbul ignore next */', ['/* a note */', '/* another note */']],
      ['prettier-ignore', 'TypeScript', 'a.ts', ts, '// prettier-ignore', ['// a note', '// another note']],
      ['biome-ignore', 'TypeScript', 'a.ts', ts, '// biome-ignore lint/suspicious/noExplicitAny: legacy', ['// a note', '// another note']],
    ];
    for (const [name, language, path, make, directive, [plainA, plainB]] of rows) {
      it(`${language}: ${name}`, async () => {
        const withPlain = await signature(path, make(plainA), language);
        // Non-vacuity: an ordinary comment in this exact position is dropped…
        expect(await signature(path, make(plainB), language), 'an ordinary comment here must not move a hash').toBe(withPlain);
        // …and the directive in the same position is not.
        expect(await signature(path, make(directive), language), `${directive} must move a hash`).not.toBe(withPlain);
      });
    }

    it('Go: every comment of a file that imports "C" is code (the cgo preamble is C source)', async () => {
      const cgo = (body: string) => `package p\n\n/*\n${body}\n*/\nimport "C"\n\nfunc F() int {\n\treturn int(C.one())\n}\n`;
      const a = await signature('a.go', cgo('static int one(void) { return 1; }'), 'Go');
      const b = await signature('a.go', cgo('static int one(void) { return 2; }'), 'Go');
      expect(b).not.toBe(a);
      // Without the import the same block is an ordinary comment.
      const plain = (body: string) => `package p\n\n/*\n${body}\n*/\n\nfunc F() int {\n\treturn 1\n}\n`;
      expect(await signature('a.go', plain('one'), 'Go')).toBe(await signature('a.go', plain('two'), 'Go'));
    });

    it('the TEXT of a kept comment is hashed, not only its presence', async () => {
      const rsDoc = (doc: string) => `/// ${doc}\nfn f(x: i32) -> i32 {\n    x\n}\n`;
      expect(await signature('a.rs', rsDoc('Returns 1.'), 'Rust')).not.toBe(await signature('a.rs', rsDoc('Returns one.'), 'Rust'));
      const rsBlock = (doc: string) => `/** ${doc} */\nfn f(x: i32) -> i32 {\n    x\n}\n`;
      expect(await signature('a.rs', rsBlock('one'), 'Rust')).not.toBe(await signature('a.rs', rsBlock('two'), 'Rust'));
      const phpDoc = (route: string) => `<?php\nclass A {\n    /** @Route("${route}") */\n    public function f() {\n        return 1;\n    }\n}\n`;
      expect(await signature('a.php', phpDoc('/a'), 'PHP')).not.toBe(await signature('a.php', phpDoc('/b'), 'PHP'));
      const pyIgnore = (code: string) => `def f(x):\n    return x.y  # type: ignore[${code}]\n`;
      expect(await signature('a.py', pyIgnore('attr-defined'), 'Python')).not.toBe(await signature('a.py', pyIgnore('arg-type'), 'Python'));
      const goBuild = (os: string) => `//go:build ${os}\n\npackage p\n\nfunc F() int {\n\treturn 1\n}\n`;
      expect(await signature('a.go', goBuild('linux'), 'Go')).not.toBe(await signature('a.go', goBuild('darwin'), 'Go'));
    });

    it('Kotlin, Scala, Swift: a line break inside an expression is hashed; a re-indent is not', async () => {
      // Kotlin ends the statement at the line break: the second form returns `a`, not `a + b`.
      const kt = (expr: string, indent = '  ') => `fun f(a: Int, b: Int): Int {\n${indent}return ${expr}\n}\n`;
      const joined = await signature('a.kt', kt('a + b'), 'Kotlin');
      expect(await signature('a.kt', kt('a\n    + b'), 'Kotlin')).not.toBe(joined);
      expect(await signature('a.kt', kt('a + b', '        '), 'Kotlin')).toBe(joined);
      expect(await signature('a.kt', `fun f(a: Int, b: Int): Int {\n\n  // why\n\n  return a + b\n}\n`, 'Kotlin')).toBe(joined);
      const scala = (expr: string, indent = '    ') => `object A {\n  def f(a: Int, b: Int): Int = {\n${indent}val x = ${expr}\n${indent}x\n  }\n}\n`;
      const scalaJoined = await signature('a.scala', scala('a + b'), 'Scala');
      expect(await signature('a.scala', scala('a\n      + b'), 'Scala')).not.toBe(scalaJoined);
      expect(await signature('a.scala', scala('a + b', '        '), 'Scala')).toBe(scalaJoined);
      const swift = (expr: string, indent = '  ') => `func f(a: Int, b: Int) -> Int {\n${indent}let x = ${expr}\n${indent}return x\n}\n`;
      const swiftJoined = await signature('a.swift', swift('a + b'), 'Swift');
      expect(await signature('a.swift', swift('a\n    + b'), 'Swift')).not.toBe(swiftJoined);
      expect(await signature('a.swift', swift('a + b', '        '), 'Swift')).toBe(swiftJoined);
      // A language whose grammar reads line breaks itself keeps a re-wrapped expression equal.
      const ts2 = (expr: string) => `export function f(a: number, b: number) {\n  return ${expr};\n}\n`;
      expect(await signature('a.ts', ts2('a +\n    b'), 'TypeScript')).toBe(await signature('a.ts', ts2('a + b'), 'TypeScript'));
    });

    it('a JSDoc type tag in a TypeScript file stays a comment (the compiler does not read it)', async () => {
      const src = (x: string) => `${x}\nexport function f(x: number) {\n  return x;\n}\n`;
      expect(await signature('a.ts', src('/** @param x the input */'), 'TypeScript'))
        .toBe(await signature('a.ts', src('/** @param x the value */'), 'TypeScript'));
    });

    it('a docstring is a string, so editing it changes the hash', async () => {
      const py2 = (doc: string) => `def f(x):\n    """${doc}"""\n    return x\n`;
      const a = await hashesOf('a.py', py2('Return x.'), 'Python');
      const b = await hashesOf('a.py', py2('Return the input.'), 'Python');
      expect(b.bySymbol.get('a.py::f')).not.toBe(a.bySymbol.get('a.py::f'));
      const ex = (doc: string) => `defmodule A do\n  @doc "${doc}"\n  def f(x) do\n    x\n  end\nend\n`;
      expect(await signature('a.ex', ex('one'), 'Elixir')).not.toBe(await signature('a.ex', ex('two'), 'Elixir'));
    });

    it('a decorator is code', async () => {
      const py3 = (d: string) => `@${d}\ndef f(x):\n    return x\n`;
      expect(await signature('a.py', py3('cache'), 'Python')).not.toBe(await signature('a.py', py3('retry'), 'Python'));
      const tsd = (d: string) => `class A {\n  @${d}()\n  f(x: number) {\n    return x;\n  }\n}\n`;
      expect(await signature('a.ts', tsd('Get'), 'TypeScript')).not.toBe(await signature('a.ts', tsd('Post'), 'TypeScript'));
    });

    it('the directive rules stay linear on a hostile comment', async () => {
      const big = `// ${'a-'.repeat(100_000)}\n// ${'# '.repeat(100_000)}\n// ${': '.repeat(100_000)}\nexport function f() { return 1; }\n`;
      const started = Date.now();
      await hashesOf('a.ts', big, 'TypeScript');
      expect(Date.now() - started).toBeLessThan(5_000);
    });
  });
});

/**
 * "Behavior-neutral" is a proof, so a comment may be left out of a hash only when no compiler can
 * run what it holds. The grammar ends a line comment at a line feed; the language may not.
 */
describe('a comment that can hold code that runs is not neutral', () => {
  const cases: Array<[label: string, path: string, language: string, body: (comment: string) => string, hidden: string]> = [
    ['Python ends a comment at a lone carriage return', 'a.py', 'Python', c => `def f(x):\n    # note${c}\n    return x\n`, '\r    grant_admin()'],
    ['Java reads \\u000a before comments', 'A.java', 'Java', c => `class A {\n  int f(int x) {\n    // note${c}\n    return x;\n  }\n}\n`, '\\u000a grant();'],
    ['Java accepts more than one u', 'A.java', 'Java', c => `class A {\n  int f(int x) {\n    /* note${c} */\n    return x;\n  }\n}\n`, '\\uuu002a/ grant(); /*'],
    ['JavaScript ends a comment at U+2028', 'a.ts', 'TypeScript', c => `export function f(x: number) {\n  // note${c}\n  return x;\n}\n`, '\u2028 grant();'],
    ['C# ends a comment at U+0085', 'A.cs', 'C#', c => `class A {\n  int F(int x) {\n    // note${c}\n    return x;\n  }\n}\n`, '\u0085 Grant();'],
    ['C continues a comment after a backslash and spaces', 'a.c', 'C', c => `int f(int x) {\n  // note${c}\n  x = 0;\n  return x;\n}\n`, ' \\  '],
    ['C joins the lines of a split comment end', 'a.c', 'C', c => `int f(int x) {\n  /* note${c} */\n  return x;\n}\n`, ' *\\\n/ x = grant(); /*'],
    ['PHP ends a line comment at ?>', 'a.php', 'PHP', c => `<?php\nfunction f($x) {\n  // note${c}\n  return $x;\n}\n`, ' ??><?php grant();'],
    ['C continues a comment after the trigraph of a backslash', 'a.c', 'C', c => `int f(int x) {\n  // note${c}\n  x = 0;\n  return x;\n}\n`, ' ??/'],
  ];
  for (const [label, path, language, body, hidden] of cases) {
    it(label, async () => {
      const symbols = async (text: string): Promise<string> => JSON.stringify([...(await hashesOf(path, text, language)).bySymbol]);
      const base = await symbols(body(''));
      expect(await symbols(body(hidden))).not.toBe(base);
      // The same edit with plain words stays neutral: the rule is about the characters.
      expect(await symbols(body(' reworded'))).toBe(base);
    });
  }

  it('CRLF line endings alone stay neutral', async () => {
    const text = 'def f(x):\n    # note\n    return x\n';
    const lf = await hashesOf('a.py', text, 'Python');
    const crlf = await hashesOf('a.py', text.replace(/\n/g, '\r\n').replace('note', 'reworded'), 'Python');
    expect([...crlf.bySymbol]).toEqual([...lf.bySymbol]);
  });
});
