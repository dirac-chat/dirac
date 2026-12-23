/* eslint-disable no-template-curly-in-string */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ColoredCode,
  Kind,
  colorCode,
  countLines,
  forgetColoredCode,
  keptColoredCode,
  languageTitle,
  splitCode,
} from './colored';
import { findLanguage, languageNames, startOf } from './registry';
import { Scanner } from './scanner';
import { surelyIn } from './surely';

const scan = (code: string, name: string): Scanner => {
  const language = findLanguage(name);
  assert.ok(language, name);
  const { step, state } = startOf(language);
  return new Scanner(code, step, state);
};

/** The colored pieces of a text, as `Kind:text`. */
const pieces = (code: string, name: string): string[] => {
  const scanner = scan(code, name);
  scanner.readTo(code.length);
  let from = 0;
  return scanner.ends.flatMap((end, i) => {
    const text = code.slice(from, end).trim();
    from = end;
    return scanner.kinds[i] === Kind.Plain || !text ? [] : [`${Kind[scanner.kinds[i]]}:${text}`];
  });
};

/** That each of these pieces is there, in this order. */
const has = (name: string, code: string, ...wanted: string[]): void => {
  const found = pieces(code, name);
  let at = 0;
  wanted.forEach((piece) => {
    const next = found.indexOf(piece, at);
    assert.ok(next >= 0, `${name}: ${piece} in ${JSON.stringify(found)}`);
    at = next + 1;
  });
};

const titles = (): Map<unknown, string> => {
  const all = new Map<unknown, string>();
  languageNames().forEach((name) => {
    const language = findLanguage(name);
    if (!all.has(language)) all.set(language, name);
  });
  return all;
};

test('the names people write are known', () => {
  const names: Record<string, string> = {
    JavaScript: 'js javascript jsx mjs cjs node',
    TypeScript: 'ts typescript mts cts',
    TSX: 'tsx',
    JSON: 'json jsonc json5 jsonl',
    YAML: 'yaml yml',
    'Shell session': 'console shell-session terminal',
    Shell: 'sh bash zsh shell',
    PowerShell: 'ps1 powershell pwsh',
    Batch: 'bat cmd batch',
    Rust: 'rs rust',
    Kotlin: 'kt kts kotlin',
    Python: 'py python python3',
    'C++': 'cpp c++ cc hpp',
    'C#': 'cs csharp c#',
    'F#': 'fs fsharp f#',
    'Objective-C': 'objc objective-c',
    Go: 'go golang',
    Ruby: 'rb ruby',
    Dockerfile: 'dockerfile docker containerfile',
    Makefile: 'make makefile mk',
    TOML: 'toml',
    INI: 'ini conf cfg',
    Diff: 'diff patch',
    Vue: 'vue',
    Svelte: 'svelte',
    Astro: 'astro',
    Zig: 'zig',
    Nix: 'nix',
    HCL: 'hcl tf terraform',
    Prisma: 'prisma',
    GraphQL: 'graphql gql',
    'Protocol Buffers': 'proto protobuf',
    Typst: 'typst typ',
    HTML: 'html htm',
    XML: 'xml svg',
    Markdown: 'md markdown',
    LaTeX: 'tex latex',
    SQL: 'sql postgresql mysql sqlite',
  };
  Object.entries(names).forEach(([title, list]) => {
    list.split(' ').forEach((name) => {
      assert.equal(languageTitle(name), title, name);
      assert.equal(languageTitle(name.toUpperCase()), title, name);
    });
  });
  assert.equal(languageTitle('no-such-language'), undefined);
  ['text', 'plaintext', 'none', 'txt', ''].forEach((name) => {
    assert.equal(languageTitle(name), undefined);
    assert.equal(new ColoredCode('if (a) return 1', name).colorful, false);
  });
});

test('names that an object has by itself are no languages', () => {
  ['constructor', 'valueOf', 'toString', 'hasOwnProperty'].forEach((name) =>
    assert.equal(findLanguage(name), undefined)
  );
});

test('programs', () => {
  has(
    'ts',
    'const a: string = `x ${b(1)} y`; // done',
    'Keyword:const',
    'Type:string',
    'String:`x',
    'Function:b',
    'Number:1',
    'Comment:// done'
  );
  has('js', 'x = a / b / c; y = /[/]"/g;', 'Regex:/[/]"/g');
  has('tsx', '<Box a={1}>it\'s {n ? "b" : <i/>}</Box>;', 'Tag:<Box', 'Number:1', 'String:"b"');
  assert.ok(!pieces("<p>it's</p>;", 'tsx').some((piece) => piece.startsWith('String')));
  has('py', '@a\ndef f(x):\n  return f"{x!r} {g(2)}"', 'Keyword:def', 'Function:f', 'Number:2');
  has('rs', "fn f<'a>(s: &'a str) -> char { 'x' }", 'Keyword:fn', 'Type:str', 'Type:char');
  has('go', 'func f() error { return nil }', 'Keyword:func', 'Type:error', 'Constant:nil');
  has('kt', 'val s = "a ${b + 1}"', 'Keyword:val', 'Number:1');
  has('c', '#include <a.h>\nint main(void) {}', 'Type:int', 'Function:main', 'Type:void');
  has('cs', 'var s = $"{a + 1}" + @"c:\\";', 'Type:var', 'Number:1', 'String:@"c:\\"');
  has('rb', 'puts "a #{b(1)}"', 'Number:1');
  has('php', '<p><?php echo $a; ?></p>', 'Keyword:echo', 'Variable:$a');
  has('php', 'echo $a; // b', 'Keyword:echo', 'Variable:$a', 'Comment:// b');
  has('lua', '--[[ a\n b ]] local x = [==[ y ]] ]==]', 'Comment:--[[ a\n b ]]', 'Keyword:local');
  has('sql', "SELECT count(*) FROM t WHERE a = 'it''s'", 'Keyword:SELECT', "String:'it''s'");
  has('hs', 'f :: Int -> Int\nf x = case x of {}', 'Type:Int', 'Keyword:case');
  has('zig', 'const a = @import("std");', 'Keyword:const', 'Function:@import', 'String:"std"');
});

test('what is typed into a terminal', () => {
  has(
    'sh',
    'if [ -f "$HOME/a" ]; then echo $(ls -l); fi # b',
    'Keyword:if',
    'Variable:$HOME',
    'Keyword:then',
    'Comment:# b'
  );
  const session = '$ ls -l\ntotal 4\nif this were code\n# apt update';
  has('console', session, 'Function:ls', 'Function:apt');
  assert.ok(!pieces(session, 'console').some((piece) => piece.includes('if this')));
  has('ps1', 'Get-Item -Path $env:A | % { $_ }', 'Function:Get-Item', 'Property:-Path');
  has('dockerfile', 'FROM a:1 AS b\nRUN ls && \\\n  cd /', 'Keyword:FROM', 'Keyword:AS');
});

test('data and settings', () => {
  has('json', '{"a": [1, true, "b"]}', 'Property:"a"', 'Number:1', 'Constant:true', 'String:"b"');
  has('yaml', 'a:\n  - b: "c" # d\n  - 1', 'Property:a', 'Property:b', 'String:"c"', 'Number:1');
  has('toml', '[a.b]\nc = "d" # e', 'Property:c', 'String:"d"', 'Comment:# e');
  has(
    'tf',
    'resource "a" "b" {\n  c = var.d\n}',
    'Keyword:resource',
    'String:"a" "b"',
    'Property:c'
  );
  has('diff', '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n same', 'Deleted:-old', 'Inserted:+new');
});

test('languages within others', () => {
  has(
    'html',
    '<a href="b">c</a><script>let d = "</b>";</script><style>e { color: red }</style>',
    'Tag:<a',
    'Keyword:let',
    'String:"</b>"',
    'Property:color'
  );
  has('md', '# A\n```js\nlet b;\n```\nlet c', 'Heading:# A', 'Keyword:let');
  assert.equal(
    pieces('```js\nlet b;\n```\nlet c', 'md').filter((p) => p === 'Keyword:let').length,
    1
  );
  has('vue', '<p :a="b + 1">{{ c(2) }}</p>', 'Number:1', 'Function:c', 'Number:2');
  has('svelte', '{#if a}<b on:click={() => c(1)}/>{/if}', 'Function:c', 'Number:1');
  has('py', '"""\ndoc\n"""\nx = 1', 'String:"""\ndoc\n"""', 'Number:1');
});

/** Pieces that open, close, nest, or repeat in one language or another. */
const PIECES =
  '_ ( ) [ ] { } < > / \\ " \' $ ` @ # - = : ; . , ! & % | * a 0 1.5e3 if end <a </a> /* */ <!-- --> // $( ${ => << <<A [[ ]] ]( -> ::'
    .split(' ')
    .concat([' ', '\t', '\n', '\r\n', '\n\n', '    ', '\u00e9', '\u{1F600}', '\ud83d'])
    .concat(['"""', "'''", '```\n', '```js\n', '~~~\n', '<script>', '</script>', '<style>'])
    .concat([
      '{{',
      '}}',
      '{%',
      '%}',
      '<?php ',
      '?>',
      'f"{',
      '#{',
      '$"{',
      'r#"',
      '"#',
      '--[[',
      ']=]',
    ])
    .concat(['=begin\n', '=end\n', '<<~A\n', 'A\n', '%w[', 'q(', 's/', '(*', '*)', '{-', '-}'])
    .concat(['"\\(', '#[', '- ', 'a:', 'a=', '=\n=', '--- ', '+++ ', '@@ ', '$$', '&#', '#a\n']);

/** Numbers that are the same in every run. */
const numbers = (seed: number) => {
  let at = seed;
  return (below: number): number => {
    at = (at * 48271) % 2147483647;
    return at % below;
  };
};

test('every text is read to its end, whole, and the same in one go or in steps', () => {
  const next = numbers(7);
  titles().forEach((name) => {
    for (let round = 0; round < 25; round += 1) {
      let code = '';
      for (let i = 0; i < 60; i += 1) code += PIECES[next(PIECES.length)];
      const whole = scan(code, name);
      whole.readTo(code.length);
      const { ends } = whole;
      assert.equal(ends[ends.length - 1], code.length, `${name} ${JSON.stringify(code)}`);
      assert.ok(ends.every((end, i) => end > (ends[i - 1] ?? 0)));

      const steps = scan(code, name);
      while (!steps.done) steps.readTo(steps.pos + 1 + next(20));
      assert.deepEqual(steps.ends, ends, `${name} ${JSON.stringify(code)}`);
      assert.deepEqual(steps.kinds, whole.kinds);
    }
  });
});

test('the time to color a text grows with its length and no faster', () => {
  const LENGTH = 8192;
  const text = (piece: string, length: number) =>
    piece.repeat(Math.ceil(length / piece.length)).slice(0, length);
  const time = (name: string, code: string): number => {
    const start = performance.now();
    scan(code, name).readTo(code.length);
    return performance.now() - start;
  };
  const best = (name: string, code: string): number =>
    Math.min(...Array.from({ length: 5 }, () => time(name, code)));
  const texts = PIECES.map((piece) => ({ piece, code: text(piece, LENGTH) }));
  titles().forEach((name) => {
    texts.forEach(({ piece, code }) => {
      // Most take a quarter of a millisecond; what takes longer is measured with care.
      if (time(name, code) < 5) return;
      const long = best(name, code);
      if (long < 5) return;
      const short = best(name, text(piece, LENGTH / 8));
      assert.ok(
        long < short * 24,
        `${name}, ${JSON.stringify(piece)}: ${short.toFixed(1)} ms, then ${long.toFixed(
          1
        )} ms for 8 times the length`
      );
    });
  });
});

test('a text is split into short blocks of whole lines', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `${i}\n`).join('');
  const long = `a\n${'b'.repeat(4999)}\u{1F600}${'c'.repeat(5000)}\nd`;
  ['', 'a', 'a\n', '\n\n', lines, long].forEach((code) => {
    const blocks = splitCode(code);
    assert.equal(blocks.map(({ from, to }) => code.slice(from, to)).join(''), code);
    blocks.forEach(({ from, to, lines: count, parts }) => {
      assert.ok(count <= 24);
      assert.ok(to === code.length || code[to - 1] === '\n');
      assert.equal(
        parts.map((part) => code.slice(part.from, part.to)).join(''),
        code.slice(from, to)
      );
      parts.forEach((part) => {
        assert.ok(part.to - part.from <= 3000);
        assert.ok(!/^[\udc00-\udfff]/.test(code.slice(part.from, part.to)));
      });
    });
  });
  assert.equal(splitCode(lines).length, 5);
});

test('the parts of a text have the colors that the whole has', () => {
  const code = Array.from({ length: 200 }, (_, i) => `let a${i} = /* ${i}\n*/ "b";\n`).join('');
  const colored = new ColoredCode(code, 'ts');
  const parts = colored.blocks.flatMap((block) => block.parts);
  const kinds = new Array<Kind>(code.length);
  // Not in their order, as after a jump.
  [...parts.slice(5), ...parts.slice(0, 5)].forEach((part) => {
    let at = part.from;
    colored.tokens(part, (from, to, kind) => {
      assert.equal(from, at);
      kinds.fill(kind, from, to);
      at = to;
    });
    assert.equal(at, part.to);
  });
  const whole = scan(code, 'ts');
  whole.readTo(code.length);
  let from = 0;
  whole.ends.forEach((end, i) => {
    assert.ok(kinds.slice(from, end).every((kind) => kind === whole.kinds[i]));
    from = end;
  });
});

test('a text shown again is not read again, and the oldest are forgotten', () => {
  forgetColoredCode();
  const code = 'let a = 1;';
  const first = colorCode(code, 'ts');
  assert.equal(colorCode(code, 'TS'), first);
  assert.notEqual(colorCode(code, 'js'), first);
  assert.notEqual(colorCode(`${code} `, 'ts'), first);
  for (let i = 0; i < 100; i += 1) {
    colorCode(`${i}${'a'.repeat(20_000)}`, 'ts');
    // Used all along, it stays.
    assert.equal(colorCode(code, 'ts'), first);
  }
  assert.ok(keptColoredCode().length <= 500_000);
  assert.ok(keptColoredCode().entries < 30);
  forgetColoredCode();
  assert.deepEqual(keptColoredCode(), { entries: 0, length: 0 });
  assert.notEqual(colorCode(code, 'ts'), first);
});

test('code that names no language has colors only when there is no doubt', () => {
  const sure: Record<string, string> = {
    '#!/bin/sh\nls': 'sh',
    '#!/usr/bin/env python3\nprint(1)': 'python',
    '#!/usr/bin/env fish\nls': 'fish',
    '<?php echo 1;': 'php',
    '<?xml version="1.0"?>\n<a/>': 'xml',
    '<!DOCTYPE html>\n<p>': 'html',
    'diff --git a/a b/a\nindex 1..2': 'diff',
    '--- a\n+++ b\n@@ -1 +1 @@\n-c\n+d': 'diff',
    '{ "a": [1, 2] }\n': 'json',
    '[{ "a": 1 }]': 'json',
  };
  Object.entries(sure).forEach(([code, name]) => {
    assert.equal(surelyIn(code), name, code);
    assert.equal(colorCode(code).colorful, true, code);
    assert.equal(colorCode(code, 'text').colorful, false);
  });
  [
    '',
    'hello there',
    '[1]',
    '{}',
    '{ "a": 1, }',
    'if (a) return 1;',
    '--- a line ---',
    '$ ls',
    '#!/opt/tool\nls',
    'a <?php b',
    'Total: 3\n- one\n+ two',
  ].forEach((code) => assert.equal(surelyIn(code), undefined, code));
});

test('lines are counted only as far as needed', () => {
  assert.equal(countLines(''), 1);
  assert.equal(countLines('a\nb\n'), 3);
  assert.equal(countLines('\n'.repeat(1000), 15), 15);
});
