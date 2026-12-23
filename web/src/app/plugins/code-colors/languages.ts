/* eslint-disable no-param-reassign, no-use-before-define, no-script-url */
// Every language the app colors, by its names. What most of them have in
// common is in `codeStep`; a line here says what is different.

import { codeState, codeStep, Quote, Rules } from './codeStep';
import { dockerStep, makeStep, sessionStep, shellState, shellStep } from './shell';
import {
  diffStep,
  httpStep,
  logStep,
  markdownState,
  markdownStep,
  settingsStep,
  yamlState,
  yamlStep,
} from './data';
import {
  bracketQuotes,
  character,
  cppRaw,
  headWord,
  heredoc,
  Hook,
  hooks,
  lineNames,
  linesBetween,
  lineWords,
  longBrackets,
  quotedNames,
  rawHashes,
  rustAttribute,
  sections,
  signed,
  symbols,
} from './hooks';
import { Embed, Markup, markupSteps, withFrontMatter } from './markup';
import { define } from './registry';
import { isLetter, Kind, NEWLINE, Step } from './scanner';
import { styleState, styleStep } from './styles';

const { Type, Constant, Variable, Property, Meta, Keyword } = Kind;

export const code = (titleAndNames: string, rules: Rules | (() => Rules)): void =>
  define(
    titleAndNames,
    () => codeStep(typeof rules === 'function' ? rules() : rules),
    () => codeState()
  );

const double: Quote = { open: '"' };
const single: Quote = { open: "'" };
const tripleDouble: Quote = { open: '"""', multi: true };
const tripleSingle: Quote = { open: "'''", multi: true };
const braces = { open: '${', close: '}' };
const slashes: Pick<Rules, 'line' | 'block'> = { line: ['//'], block: [['/*', '*/']] };
const both = [double, single];
const pascal: Rules = { caps: Type, constantCaps: true };
const TRUTH = 'true false null';
const FLOW = 'if else for while do switch case default break continue return';

/* The C family */

const C_WORDS = `${FLOW} goto sizeof typedef struct union enum static const extern inline volatile register restrict auto alignas alignof _Alignas _Alignof _Atomic _Generic _Noreturn _Static_assert _Thread_local static_assert thread_local typeof constexpr`;
const C_TYPES =
  'void char short int long float double signed unsigned bool _Bool size_t ssize_t ptrdiff_t wchar_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t intptr_t uintptr_t FILE';
const cLike: Rules = {
  ...slashes,
  quotes: both,
  directives: true,
  constantCaps: true,
  keywords: C_WORDS,
  types: C_TYPES,
  constants: 'true false NULL nullptr',
};
const CPP_WORDS = `${C_WORDS} asm catch class concept consteval constinit const_cast co_await co_return co_yield decltype delete dynamic_cast explicit export final friend import module mutable namespace new noexcept operator override private protected public reinterpret_cast requires static_cast template this throw try typeid typename using virtual and or not xor`;
code('C: c h cilk ispc', cLike);
const cpp: Rules = {
  ...cLike,
  caps: Type,
  keywords: CPP_WORDS,
  types: `${C_TYPES} string wstring string_view vector map set pair tuple optional variant unordered_map unordered_set unique_ptr shared_ptr char8_t char16_t char32_t`,
  prefixed: [{ words: 'L u U u8', quotes: both }],
  hook: cppRaw,
};
code('C++: cpp c++ cc cxx hpp hh hxx h++ ino arduino', cpp);
code('CUDA: cuda cu', {
  ...cpp,
  keywords: `${CPP_WORDS} __global__ __device__ __host__ __shared__ __constant__ __kernel __global __local`,
});
const appleSigns: Hook = signed('@', Keyword);
const objectiveC: Rules = {
  ...cLike,
  caps: Type,
  keywords: `${C_WORDS} self super in out inout nonatomic atomic strong weak copy assign readonly readwrite nullable nonnull instancetype`,
  types: `${C_TYPES} id BOOL SEL IMP Class`,
  constants: 'YES NO nil Nil NULL true false',
  quotes: [{ open: '@"', close: '"' }, ...both],
  hook: appleSigns,
};
code(
  'Objective-C: objectivec objc obj-c objective-c m mm objectivecpp objective-c++ obj-c++',
  objectiveC
);
code('C#: csharp c# cs dotnet csx cake', () => ({
  ...slashes,
  ...pascal,
  directives: true,
  keywords: `${FLOW} abstract add alias and as async await base catch checked class const delegate event explicit extern finally fixed foreach from get global goto group implicit in init interface internal into is join let lock namespace new not on operator or orderby out override params partial private protected public readonly record ref remove required sealed select set sizeof stackalloc static struct this throw try typeof unchecked unsafe using value virtual volatile when where with yield enum`,
  types:
    'bool byte char decimal double dynamic float int long nint nuint object sbyte short string uint ulong ushort var void',
  constants: TRUTH,
  quotes: [
    { open: '$"""', close: '"""', multi: true, escape: '', insets: [{ open: '{', close: '}' }] },
    { open: '"""', multi: true, escape: '' },
    {
      open: '$@"',
      close: '"',
      multi: true,
      escape: '',
      doubled: true,
      insets: [{ open: '{', close: '}' }],
    },
    {
      open: '@$"',
      close: '"',
      multi: true,
      escape: '',
      doubled: true,
      insets: [{ open: '{', close: '}' }],
    },
    { open: '@"', close: '"', multi: true, escape: '', doubled: true },
    { open: '$"', close: '"', insets: [{ open: '{', close: '}' }] },
    ...both,
  ],
}));
code('Java: java jsp', {
  ...slashes,
  ...pascal,
  keywords: `${FLOW} abstract assert catch class const enum extends final finally goto implements import instanceof interface native new non-sealed package permits private protected public record sealed static strictfp super synchronized this throw throws transient try volatile when yield`,
  types: 'boolean byte char double float int long short void var',
  constants: TRUTH,
  quotes: [tripleDouble, ...both],
  sigils: { '@': Meta },
});
const KOTLIN_STRING = { insets: [braces], variables: '$' };
code('Kotlin: kotlin kt kts', {
  ...slashes,
  ...pascal,
  nested: true,
  keywords:
    'abstract actual annotation as break by catch class companion const constructor continue crossinline data do else enum expect external final finally for fun get if import in infix init inline inner interface internal is lateinit noinline object open operator out override package private protected public reified return sealed set super suspend tailrec this throw try typealias val value var vararg when where while',
  constants: TRUTH,
  quotes: [{ ...tripleDouble, ...KOTLIN_STRING }, { ...double, ...KOTLIN_STRING }, single],
  sigils: { '@': Meta },
});
code('Scala: scala sc sbt', () => ({
  ...slashes,
  ...pascal,
  nested: true,
  keywords:
    'abstract case catch class def do else enum export extends extension final finally for forSome given if implicit import inline lazy macro match new object opaque open override package private protected return sealed super then this throw trait transparent try type using val var while with yield',
  constants: TRUTH,
  prefixed: [
    {
      words: 's f raw',
      quotes: [
        { ...tripleDouble, ...KOTLIN_STRING },
        { ...double, ...KOTLIN_STRING },
      ],
    },
  ],
  quotes: [{ open: '"""', multi: true, escape: '' }, double],
  sigils: { '@': Meta },
  hook: character(Constant),
}));
code('Groovy: groovy gradle gvy jenkinsfile nextflow nf', {
  ...slashes,
  ...pascal,
  regex: true,
  keywords: `${FLOW} abstract as assert catch class def enum extends final finally implements import in instanceof interface native new package private protected public static super synchronized this throw throws trait transient try volatile`,
  types: 'boolean byte char double float int long short void var',
  constants: TRUTH,
  quotes: [
    { ...tripleDouble, ...KOTLIN_STRING },
    tripleSingle,
    { ...double, ...KOTLIN_STRING },
    single,
  ],
  sigils: { '@': Meta },
});
code('Swift: swift', () => ({
  ...slashes,
  ...pascal,
  nested: true,
  directives: true,
  keywords:
    'actor any as associatedtype async await borrowing break case catch class consuming continue convenience default defer deinit didSet do dynamic each else enum extension fallthrough fileprivate final for func get guard if import in indirect infix init inout internal is isolated lazy let macro mutating nonisolated nonmutating open operator optional override package postfix precedencegroup prefix private protocol public repeat required rethrows return self Self set some static struct subscript super switch throw throws try typealias unowned var weak where while willSet yield',
  constants: 'true false nil',
  quotes: [
    { ...tripleDouble, insets: [{ open: '\\(', close: ')' }] },
    { ...double, insets: [{ open: '\\(', close: ')' }] },
  ],
  sigils: { '@': Meta },
  hook: rawHashes(''),
}));
code('Dart: dart flutter', () => ({
  ...slashes,
  ...pascal,
  keywords: `${FLOW} abstract as assert async await base catch class const covariant deferred dynamic enum export extends extension external factory final finally get hide implements import in interface is late library mixin new on operator part required rethrow sealed set show static super sync this throw try typedef var when with yield`,
  types: 'bool double int num void String',
  constants: TRUTH,
  prefixed: [
    {
      words: 'r',
      quotes: [tripleDouble, tripleSingle, { ...double, escape: '' }, { ...single, escape: '' }],
    },
  ],
  quotes: [tripleDouble, tripleSingle, double, single].map((quote) => ({
    ...quote,
    ...KOTLIN_STRING,
  })),
  sigils: { '@': Meta },
}));
const backtickRaw: Quote = { open: '`', multi: true, escape: '' };
code('Go: go golang', {
  ...slashes,
  keywords:
    'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var',
  types:
    'any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr',
  constants: 'true false nil iota',
  quotes: [...both, backtickRaw],
});
code('Rust: rust rs', () => ({
  ...slashes,
  ...pascal,
  nested: true,
  macros: true,
  keywords:
    'as async await become box break const continue crate do dyn else enum extern final fn for if impl in let loop macro_rules match mod move mut override priv pub ref return self static struct super trait try type unsafe use where while yield',
  types: 'bool char f16 f32 f64 f128 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize Self',
  constants: 'true false',
  prefixed: [{ words: 'b c', quotes: [{ ...double, multi: true }, single] }],
  quotes: [{ ...double, multi: true }],
  hook: hooks(rustAttribute, rawHashes('br'), character(Constant)),
}));
code('Zig: zig zon', {
  line: ['//'],
  caps: Type,
  keywords:
    'addrspace align allowzero and anyframe anytype asm async await break callconv catch comptime const continue defer else enum errdefer error export extern fn for if inline linksection noalias noinline nosuspend opaque or orelse packed pub resume return struct suspend switch test threadlocal try union unreachable usingnamespace var volatile while',
  types:
    'anyerror anyopaque bool c_int c_uint c_long c_ulong c_char comptime_float comptime_int f16 f32 f64 f80 f128 i8 i16 i32 i64 i128 isize noreturn type u1 u2 u3 u4 u5 u6 u7 u8 u16 u29 u32 u64 u128 usize void',
  constants: 'true false null undefined',
  quotes: [...both, { open: '\\\\', close: '\n', escape: '' }],
  sigils: { '@': Kind.Function },
});
code('Odin: odin', {
  ...slashes,
  nested: true,
  caps: Type,
  keywords:
    'asm auto_cast bit_set break case cast context continue defer distinct do dynamic else enum fallthrough for foreign if import in map matrix not_in or_else or_return package proc return struct switch transmute typeid union using when where',
  types:
    'any b8 b16 b32 b64 bool byte cstring f16 f32 f64 i8 i16 i32 i64 i128 int quaternion128 rawptr rune string u8 u16 u32 u64 u128 uint uintptr',
  constants: 'true false nil',
  quotes: [...both, backtickRaw],
  sigils: { '@': Meta, '#': Meta },
});
code('D: d dlang di', {
  ...slashes,
  ...pascal,
  keywords: `${CPP_WORDS} alias body foreach foreach_reverse function delegate immutable in inout invariant lazy mixin nothrow out package pragma pure ref scope shared super synchronized unittest version with debug is lazy import finally`,
  types: `${C_TYPES} string ubyte byte ushort uint ulong real wstring dstring dchar wchar`,
  constants: TRUTH,
  quotes: [...both, backtickRaw],
  sigils: { '@': Meta },
});
code('V: v vlang', {
  ...slashes,
  caps: Type,
  keywords:
    'as asm assert atomic break const continue defer else enum fn for go goto if import in interface is isreftype lock match module mut none or pub return rlock select shared sizeof spawn static struct type typeof union unsafe volatile',
  types: 'bool byte f32 f64 i8 i16 i64 int isize rune string u8 u16 u32 u64 usize voidptr',
  constants: 'true false none',
  quotes: both.map((quote) => ({ ...quote, insets: [braces], variables: '$' })),
  sigils: { '@': Meta },
});
code('Solidity: solidity sol', {
  ...slashes,
  ...pascal,
  keywords: `${FLOW} abstract anonymous as assembly calldata catch constant constructor contract delete emit enum error event external fallback final immutable import indexed interface internal is library mapping memory modifier new override payable pragma private public pure receive returns revert storage struct throw try type unchecked using var view virtual function`,
  types:
    'address bool byte bytes bytes4 bytes8 bytes16 bytes20 bytes32 int int8 int128 int256 string uint uint8 uint16 uint32 uint64 uint112 uint128 uint160 uint256 fixed ufixed',
  constants: 'true false this super msg block tx wei gwei ether seconds minutes hours days weeks',
  quotes: both,
});
code('Haxe: haxe hx', {
  ...slashes,
  ...pascal,
  regex: true,
  keywords: `${FLOW} abstract cast catch class dynamic enum extends extern final function implements import in inline interface macro new operator overload override package private public static this throw try typedef untyped using var`,
  constants: TRUTH,
  quotes: both,
  sigils: { '@': Meta },
});
code('Vala: vala', {
  ...slashes,
  ...pascal,
  keywords: `${CPP_WORDS} as async base construct ensures errordomain foreach get in interface internal is lock out owned params ref set signal throws unowned var weak yield abstract finally`,
  types: `${C_TYPES} string uint uchar`,
  constants: TRUTH,
  quotes: [tripleDouble, ...both],
});
const shaderTypes = `void bool int uint float double half ${[
  'bvec',
  'ivec',
  'uvec',
  'dvec',
  'vec',
  'mat',
  'float',
  'int',
  'half',
  'uint',
]
  .flatMap((name) => ['2', '3', '4'].map((n) => name + n))
  .join(
    ' '
  )} mat2x2 mat3x3 mat4x4 float2x2 float3x3 float4x4 sampler2D sampler3D samplerCube sampler Texture2D SamplerState`;
code('GLSL: glsl vert frag shader hlsl fx metal', {
  ...slashes,
  directives: true,
  constantCaps: true,
  keywords: `${FLOW} discard struct const attribute varying uniform in out inout layout precision highp mediump lowp flat smooth buffer shared coherent centroid cbuffer register packoffset technique pass static groupshared namespace using vertex fragment kernel device constant thread template typename`,
  types: shaderTypes,
  constants: 'true false',
  quotes: [double],
});
code('WGSL: wgsl', {
  ...slashes,
  nested: true,
  keywords:
    'alias break case const const_assert continue continuing default diagnostic discard else enable fn for if let loop override requires return struct switch var while',
  types:
    'array atomic bool f16 f32 i32 mat2x2 mat3x3 mat4x4 mat3x3f mat4x4f ptr sampler texture_2d u32 vec2 vec3 vec4 vec2f vec3f vec4f vec2i vec3i vec4i vec2u vec3u vec4u',
  constants: 'true false',
  sigils: { '@': Meta },
});
code('Cairo: cairo move', {
  ...slashes,
  caps: Type,
  macros: true,
  keywords:
    'as acquires break const continue copy else enum extern fn for friend fun has if impl implicits in let loop match mod module move mut native nopanic of pub public ref return script spec struct trait type use where while',
  types: 'address bool felt252 signer u8 u16 u32 u64 u128 u256 usize vector',
  constants: 'true false',
  quotes: both,
  hook: rustAttribute,
});

/* JavaScript and its kin */

const JS_WORDS = `${FLOW} async await catch class const debugger delete export extends finally from function get import in instanceof let new of set static super this throw try typeof var void with yield`;
const JS_VALUES = 'true false null undefined NaN Infinity';
const template: Quote = { open: '`', multi: true, insets: [braces] };
const js: Rules = {
  ...slashes,
  ...pascal,
  line: ['//', '#!'],
  regex: true,
  wordStart: '$',
  wordPart: '$',
  keywords: JS_WORDS,
  constants: JS_VALUES,
  quotes: [...both, template],
  sigils: { '@': Meta, '#': Property },
};
const ts: Rules = {
  ...js,
  keywords: `${JS_WORDS} abstract accessor as asserts declare enum implements infer interface is keyof namespace out override private protected public readonly satisfies type unique using`,
  types: 'any bigint boolean never number object string symbol unknown',
};
const withTags = (rules: Rules): Rules => {
  let tags: ReturnType<typeof markupSteps> | undefined;
  const made: Rules = {
    ...rules,
    hook: (s, c) => {
      if (c !== 60 || s.value) return false;
      const n = s.at(1);
      if (!isLetter(n) && n !== 62) return false;
      // `<T,>(x: T) =>` and `<T extends U>` are no tags.
      const to = s.wordEnd('', s.pos + 1);
      if (s.code[to] === ',' || s.code.startsWith(' extends ', to)) return false;
      tags ??= markupSteps({ within: true, braces: () => step });
      s.push(tags.text, tags.state());
      return true;
    },
  };
  const step = codeStep(made);
  return made;
};
code('JavaScript: javascript js jsx mjs cjs es6 node ecmascript react flow mongodb mongosh', () =>
  withTags(js)
);
code('TypeScript: typescript ts mts cts deno', ts);
code('TSX: tsx typescriptreact', () => withTags(ts));
const json: Rules = {
  ...slashes,
  noCalls: true,
  wordPart: '-',
  constants: JS_VALUES,
  hook: hooks(quotedNames, lineNames(':', '-$')),
};
code('JSON: json jsonc jsonp json5 jsonl ndjson geojson webmanifest ipynb topojson har', json);
code('CoffeeScript: coffeescript coffee cson', {
  line: ['#'],
  block: [['###', '###']],
  regex: true,
  caps: Type,
  keywords: `${JS_WORDS} and by is isnt loop no not off on or own then unless until when yes extends`,
  constants: JS_VALUES,
  quotes: [
    { ...tripleDouble, insets: [{ open: '#{', close: '}' }] },
    tripleSingle,
    { ...double, insets: [{ open: '#{', close: '}' }] },
    single,
  ],
  sigils: { '@': Variable },
});
code('ReScript: rescript res resi reason re', {
  ...slashes,
  caps: Type,
  keywords:
    'and as assert async await catch constraint downto else exception external for fun if in include lazy let module mutable of open private rec switch to try type when while',
  types: 'array bool char float int list option string unit',
  constants: 'true false',
  quotes: [double, template],
  sigils: { '@': Meta },
  hook: character(Type),
});

/* Scripts */

const PY_WORDS =
  'and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try type while with yield';
const PY_TYPES =
  'bool bytearray bytes complex dict float frozenset int list object set str tuple type';
const pyQuotes = [tripleDouble, tripleSingle, double, single];
const pyInset = { insets: [{ open: '{', close: '}' }] };
const python: Rules = {
  line: ['#'],
  ...pascal,
  keywords: PY_WORDS,
  types: PY_TYPES,
  constants: 'True False None NotImplemented Ellipsis self cls __name__ __file__',
  prefixed: [
    {
      words: 'f F rf fr Rf fR FR RF t',
      quotes: pyQuotes.map((quote) => ({ ...quote, ...pyInset })),
    },
    { words: 'r b u R B U br rb Rb bR BR RB', quotes: pyQuotes },
  ],
  quotes: pyQuotes,
  sigils: { '@': Meta },
};
// `print >>> x` in a session is Python too: the prompt is read as a sign.
code('Python: python py python3 py3 pyi pyw gyp sage pycon ipython pythonrepl doctest', python);
code('Starlark: starlark bzl bazel star tiltfile', python);
code('Mojo: mojo', {
  ...python,
  keywords: `${PY_WORDS} alias borrowed fn inout let owned raises struct trait var`,
});
code('GDScript: gdscript gd godot', {
  ...python,
  keywords:
    'and as assert await break breakpoint class class_name const continue elif else enum export extends for func if in is master match namespace not onready or pass preload puppet remote return setget signal static super tool trait var void when while yield',
  types: `${PY_TYPES} String Array Dictionary`,
  constants: 'true false null self PI TAU INF NAN',
  quotes: [...pyQuotes, { open: '&"', close: '"' }, { open: '$"', close: '"' }],
  sigils: { '@': Meta, $: Variable },
});
code('Nim: nim nims nimble', {
  line: ['#'],
  block: [['#[', ']#']],
  nested: true,
  caps: Type,
  keywords:
    'addr and as asm bind block break case cast concept const continue converter defer discard distinct div do elif else end enum except export finally for from func if import in include interface is isnot iterator let macro method mixin mod nil not notin object of or out proc ptr raise ref return shl shr static template try tuple type using var when while xor yield',
  types:
    'array bool byte char cstring float float32 float64 int int8 int16 int32 int64 openArray seq set string uint uint8 uint16 uint32 uint64 void',
  constants: 'true false nil',
  quotes: [tripleDouble, double, single],
});
const RUBY_INSET = { insets: [{ open: '#{', close: '}' }] };
const RUBY_WORDS =
  'BEGIN END alias and begin break case class def defined? do else elsif end ensure extend for if in include loop module next not or private protected public raise redo require require_relative rescue retry return self super then undef unless until when while yield attr_accessor attr_reader attr_writer';
const ruby = (): Rules => ({
  line: ['#'],
  ...pascal,
  regex: true,
  wordPart: '?!',
  keywords: RUBY_WORDS,
  constants: 'true false nil __FILE__ __LINE__ __method__',
  quotes: [
    { ...double, multi: true, ...RUBY_INSET },
    { ...single, multi: true },
    { open: '`', multi: true, ...RUBY_INSET },
  ],
  sigils: { '@': Variable, $: Variable },
  hook: hooks(
    linesBetween('=begin', '=end'),
    signed('@@', Variable),
    heredoc('<<', true),
    bracketQuotes('%', 'w W i I q Q r', '', 'r'),
    symbols()
  ),
});
code('Ruby: ruby rb gemspec podfile rake gemfile rakefile irb vagrantfile podspec thor', ruby);
code('Crystal: crystal cr', () => ({
  ...ruby(),
  keywords: `${RUBY_WORDS} abstract annotation as asm enum fun getter lib macro of out property ptr select setter struct type uninitialized union with`,
}));
const PERL_VARIABLES = { insets: undefined, variables: '$@' };
code('Perl: perl pl pm raku perl6', () => ({
  line: ['#'],
  regex: true,
  keywords:
    'and bless cmp continue default die do each else elsif eq eval exit for foreach ge given gt if keys last le local lt my ne next no not or our package print printf push qw redo ref require return say scalar shift sort state sub undef unless unshift until use wantarray warn when while xor',
  quotes: [
    { ...double, multi: true, ...PERL_VARIABLES },
    { ...single, multi: true },
    { open: '`', multi: true, ...PERL_VARIABLES },
  ],
  sigils: { $: Variable, '@': Variable, '%': Variable },
  hook: hooks(
    linesBetween('=', '=cut'),
    (s, c) => {
      if (c !== 36) return false;
      const n = s.at(1);
      if (!'_&!@/\\0123456789,.;$'.includes(s.code[s.pos + 1] ?? ' ') || isLetter(n) === (n !== 95))
        return false;
      s.takeTo(Math.max(s.wordEnd('', s.pos + 1), s.pos + 2), Variable);
      s.value = true;
      return true;
    },
    heredoc('<<', true),
    bracketQuotes('', 'q qq qw qr m s tr y', 's tr y', 'qr m')
  ),
}));
const PHP_WORDS = `${FLOW} abstract and array as callable catch class clone const declare echo elseif empty enddeclare endfor endforeach endif endswitch endwhile enum exit extends final finally fn foreach function global goto implements include include_once instanceof insteadof interface isset list match namespace new or parent print private protected public readonly require require_once self static throw trait try unset use var xor yield die`;
const php: Rules = {
  ...slashes,
  ...pascal,
  line: ['//', '#'],
  anyCase: true,
  keywords: PHP_WORDS,
  types: 'bool float int iterable mixed never object string void',
  constants: 'true false null',
  quotes: [
    { ...double, multi: true, insets: [{ open: '{$', close: '}' }], variables: '$' },
    { ...single, multi: true },
  ],
  sigils: { $: Variable },
  hook: hooks(rustAttribute, heredoc('<<<', false)),
};
const phpStep = codeStep(php);
const phpEmbeds: Embed[] = ['<?php', '<?=', '<?'].map((open) => ({
  open,
  close: '?>',
  step: () => phpStep,
}));
define(
  'PHP: php php3 php5 php7 php8 phtml',
  () => {
    const page = markupSteps({ embeds: phpEmbeds });
    return (s, frame) => {
      // Most pasted PHP starts without its opening tag.
      if (s.pos === 0 && s.find('<?') < 0) s.push(phpStep, codeState());
      else page.text(s, frame);
    };
  },
  () => ({ depth: 0, begun: false })
);
code('Lua: lua luau moonscript moon', {
  line: ['--'],
  keywords:
    'and break continue do else elseif end export for function goto if in local not or repeat return then until while',
  constants: 'true false nil self',
  quotes: both,
  hook: longBrackets,
});
code('R: r rlang rscript rmd', {
  line: ['#'],
  wordPart: '.',
  keywords: 'break else for function if in library next repeat require return while',
  constants: 'TRUE FALSE NULL NA NaN Inf T F NA_integer_ NA_character_ NA_real_',
  quotes: [...both, { open: '`' }].map((quote) => ({ ...quote, multi: true })),
});
const JULIA_INSET = { insets: [{ open: '$(', close: ')' }], variables: '$' };
code('Julia: julia jl juliarepl jldoctest', () => ({
  line: ['#'],
  block: [['#=', '=#']],
  nested: true,
  caps: Type,
  wordPart: '!',
  keywords:
    'abstract baremodule begin break catch const continue do else elseif end export finally for function global if import in isa let local macro module mutable outer primitive public quote return struct try type using where while',
  constants: 'true false nothing missing Inf NaN pi',
  quotes: [
    { ...tripleDouble, ...JULIA_INSET },
    { ...double, multi: true, ...JULIA_INSET },
  ],
  prefixed: [{ words: 'r raw b v', quotes: [tripleDouble, double] }],
  sigils: { '@': Meta },
  hook: hooks(character(Kind.Plain), symbols(false)),
}));
code('MATLAB: matlab octave mat scilab', {
  line: ['%', '#'],
  block: [['%{', '%}']],
  keywords:
    'break case catch classdef continue do else elseif end endfor endfunction endif endwhile enumeration events for function global if methods otherwise parfor persistent properties return spmd switch try until while',
  constants: 'true false Inf NaN pi eps',
  quotes: [double],
  hook: (s, c) => {
    // After a value the quote turns a matrix around.
    if (c !== 39) return false;
    if (s.value && s.at(-1) !== 32) s.take(1);
    else s.quoted(1, "'", false, -1);
    return true;
  },
});
code('Tcl: tcl tk', {
  line: ['#'],
  keywords:
    'after append array break catch continue else elseif error eval exit expr for foreach global if incr info lappend lindex list llength namespace package proc puts regexp regsub rename return set source string switch unset uplevel upvar variable while',
  quotes: [{ ...double, multi: true, variables: '$' }],
  sigils: { $: Variable },
});
code('AWK: awk gawk mawk', {
  line: ['#'],
  regex: true,
  constantCaps: true,
  keywords:
    'BEGIN END break continue delete do else exit for func function getline if in next nextfile print printf return switch case default while',
  quotes: [double],
  hook: signed('$', Variable),
});
code('jq: jq', {
  line: ['#'],
  keywords: 'and as catch def elif else end foreach if import include label not or reduce then try',
  constants: TRUTH,
  quotes: [{ ...double, insets: [{ open: '\\(', close: ')' }] }],
  sigils: { $: Variable, '@': Kind.Function },
});
const POWERSHELL_INSET = { insets: [{ open: '$(', close: ')' }], variables: '$', escape: '`' };
code('PowerShell: powershell ps1 posh pwsh psm1 psd1 ps', {
  line: ['#'],
  block: [['<#', '#>']],
  anyCase: true,
  wordPart: '-',
  keywords:
    'begin break catch class continue data do dynamicparam else elseif end enum exit filter finally for foreach from function hidden if in param process return static switch throw trap try until using var while',
  quotes: [
    { open: '@"', close: '"@', multi: true, ...POWERSHELL_INSET },
    { open: "@'", close: "'@", multi: true, escape: '' },
    { ...double, multi: true, ...POWERSHELL_INSET },
    { ...single, multi: true, escape: '', doubled: true },
  ],
  hook: (s, c, state) => {
    if (c === 36) {
      const constant = ['$true', '$false', '$null'].find((word) => s.sees(word));
      if (s.at(1) === 123) s.between('${', '}', Variable);
      else if (constant) s.take(constant.length, Constant);
      else if (isLetter(s.at(1)) || s.at(1) === 63) s.takeTo(s.wordEnd(':', s.pos + 2), Variable);
      else return false;
      s.value = true;
      return true;
    }
    if (c === 45 && isLetter(s.at(1)) && !s.value) {
      s.takeTo(s.wordEnd('-', s.pos + 1), Property);
      return true;
    }
    if (isLetter(c) && state.next === Kind.Plain) {
      // `Get-Item`: a verb and a noun.
      const to = s.wordEnd('-');
      if (to - s.pos > 80) return false;
      const dash = s.code.slice(s.pos, to).indexOf('-');
      if (dash < 1 || s.at(-1) === 46) return false;
      s.takeTo(to, Kind.Function);
      s.value = false;
      return true;
    }
    return false;
  },
});
code('Batch: batch bat cmd dos dosbatch', {
  line: ['::'],
  anyCase: true,
  noCalls: true,
  keywords:
    'call choice cls copy defined del do echo else endlocal equ errorlevel exist exit for geq goto gtr if in leq lss md mkdir move neq not off on pause popd pushd rd ren rmdir set setlocal shift type xcopy cd',
  quotes: [{ ...double, escape: '' }],
  hook: hooks(
    (s, c) => {
      // `rem` and `@rem`
      const at = c === 64 ? 1 : 0;
      const word = s.code.slice(s.pos + at, s.pos + at + 4).toLowerCase();
      if (!(word.startsWith('rem') && ' \r\n'.includes(word[3] ?? ' ')) || !s.startsLine())
        return false;
      s.takeTo(s.lineEnd(), Kind.Comment);
      return true;
    },
    (s, c) => {
      if (c === 58 && s.startsLine()) {
        s.takeTo(s.lineEnd(), Kind.Function);
        return true;
      }
      if (c !== 37 && c !== 33) return false;
      const sign = s.code[s.pos];
      const close = s.find(sign, s.pos + 1, s.lineEnd());
      const n = s.code[s.pos + 1] ?? ' ';
      if (sign === '%' && '%~0123456789*'.includes(n)) {
        let to = s.pos + 1;
        while (to < s.pos + 12 && '%~0123456789*'.includes(s.code[to] ?? ' ')) to += 1;
        s.takeTo(s.wordEnd('', to), Variable);
      } else if (close > 0 && close - s.pos < 80) s.takeTo(close + 1, Variable);
      else return false;
      return true;
    }
  ),
});
code('AutoHotkey: autohotkey ahk', {
  ...slashes,
  line: [';'],
  anyCase: true,
  caps: Type,
  keywords: `${FLOW} catch class else exit extends finally global goto gosub if local loop new return static super this throw try until`,
  constants: 'true false',
  quotes: both,
});
code('AppleScript: applescript osascript', {
  line: ['--', '#'],
  block: [['(*', '*)']],
  nested: true,
  keywords:
    'after and application as at back before beginning behind but by considering contain contains continue copy does else end equal error every exit false first from front get given global if ignoring in into is it its last local me my not of on or prop property put repeat return returning script set some tell the then through timeout times to transaction true try until where while whose with without',
  quotes: [double],
});
code('Vim script: vim viml vimscript vimrc', {
  keywords:
    'abort au augroup autocmd break call catch cmap cnoremap colorscheme command continue def echo echom else elseif enddef endfor endfunction endif endtry endwhile execute exe export finally finish fun function hi highlight if imap import inoremap let map nmap nnoremap noremap normal onoremap return set setlocal silent source syntax throw try unlet unmap vim9script vmap vnoremap while xnoremap',
  constants: 'v:true v:false v:null',
  wordPart: '#',
  quotes: [{ ...single, escape: '' }],
  hook: (s, c) => {
    // A quote at the start of a line, or one that nothing closes, is a comment.
    if (c !== 34) return false;
    if (s.startsLine() || s.find('"', s.pos + 1, s.lineEnd()) < 0)
      s.takeTo(s.lineEnd(), Kind.Comment);
    else s.quoted(1, '"', false);
    return true;
  },
});

/* Data bases and requests */

code(
  'SQL: sql postgres postgresql pgsql plpgsql mysql mariadb sqlite sqlite3 tsql mssql plsql oracle psql hql bigquery snowflake ddl clickhouse n1ql',
  {
    line: ['--', '#'],
    block: [['/*', '*/']],
    anyCase: true,
    keywords:
      'add after all alter analyze and any as asc attach auto_increment autoincrement before begin between body by call cascade case cast check close cluster collate column comment commit concurrently conflict constraint create cross cube current cursor database declare default deferrable delete desc detach distinct do drop each else elsif end engine escape except exception execute exists explain extension fetch filter first following for foreign from full function generated global go grant group grouping having if ignore ilike in index inner insert instead intersect interval into is isolation join key language last lateral left level like limit local lock loop match materialized merge minus natural next no not nothing notnull nulls of off offset on only open or order outer over partition pivot policy pragma preceding prepare primary procedure qualify raise range read recursive references release rename replace restrict return returning returns revoke right role rollback rollup row rows savepoint schema select sequence session set show similar some start table tablesample temp temporary then ties to top transaction trigger truncate type unbounded union unique unlogged update use using vacuum values view virtual volatile when where while window with within without work',
    types:
      'bigint bigserial binary bit blob bool boolean bytea char character clob date datetime datetime2 decimal double enum float float8 inet int int2 int4 int8 integer json jsonb money nchar number numeric nvarchar precision real serial smallint string text time timestamp timestamptz tinyint uuid varbinary varchar varchar2 varying xml',
    constants: 'true false null current_date current_time current_timestamp',
    quotes: [
      { ...single, multi: true, escape: '', doubled: true },
      { ...double, escape: '', kind: Kind.Plain },
      { open: '`', escape: '', kind: Kind.Plain },
    ],
    sigils: { '@': Variable },
  }
);
code('GraphQL: graphql gql graphqls', {
  line: ['#'],
  caps: Type,
  noCalls: true,
  keywords:
    'directive enum extend fragment implements input interface mutation on query repeatable scalar schema subscription type union',
  constants: TRUTH,
  quotes: [tripleDouble, double],
  sigils: { $: Variable, '@': Meta },
});
code('Cypher: cypher neo4j', {
  ...slashes,
  anyCase: true,
  keywords:
    'all and any as asc ascending by call case contains create delete desc descending detach distinct else end ends exists foreach in is limit load csv match merge not on optional or order remove return set skip starts then union unique unwind using when where with xor yield',
  constants: TRUTH,
  quotes: both,
  sigils: { $: Variable },
});
code('SPARQL: sparql rq turtle ttl trig', {
  line: ['#'],
  anyCase: true,
  keywords:
    'a as ask base bind by construct delete describe distinct exists filter from graph group having in insert limit minus named not offset optional order prefix reduced select service union using values where with',
  constants: 'true false',
  quotes: [tripleDouble, ...both, { open: '<', close: '>' }],
  hook: hooks(signed('?', Variable), signed('@', Meta)),
});
code('Kusto: kusto kql', {
  line: ['//'],
  keywords:
    'and as asc by contains count datatable desc distinct evaluate extend externaldata facet find has has_any in invoke join kind let limit lookup make-series matches mv-expand nulls on or order parse print project project-away project-rename range regex render sample search serialize sort startswith step summarize take to top toscalar union where with',
  constants: TRUTH,
  types: 'bool datetime decimal dynamic guid int long real string timespan',
  quotes: both,
});
code('Protocol Buffers: protobuf proto proto3 textproto', {
  ...slashes,
  caps: Type,
  noCalls: true,
  keywords:
    'enum extend extensions group import map max message oneof option optional package public repeated required reserved returns rpc service stream syntax to weak edition',
  types:
    'bool bytes double fixed32 fixed64 float int32 int64 sfixed32 sfixed64 sint32 sint64 string uint32 uint64',
  constants: 'true false',
  quotes: both,
});
code('Thrift: thrift capnp capnproto avdl avro-idl', {
  ...slashes,
  line: ['//', '#'],
  caps: Type,
  keywords:
    'const enum exception extends include namespace oneway optional required service struct throws typedef union using interface annotation import',
  types: 'binary bool byte double i8 i16 i32 i64 list map set string void Text Data List',
  constants: 'true false',
  quotes: both,
});
code('Prisma: prisma', {
  line: ['//'],
  caps: Type,
  keywords: 'datasource enum generator model type view',
  constants: TRUTH,
  quotes: [double],
  hook: hooks(signed('@@', Meta, '.'), signed('@', Meta, '.'), lineNames('=')),
});
define(
  'HTTP: http https rest request',
  () => httpStep,
  () => ({})
);

/* Settings, building and running */

const HCL_INSET = { insets: [braces, { open: '%{', close: '}' }] };
code('HCL: hcl terraform tf tfvars opentofu tofu nomad packer', () => ({
  ...slashes,
  line: ['//', '#'],
  wordPart: '-',
  keywords:
    'check data dynamic else endfor endif for if import in locals module moved output provider removed resource terraform variable',
  types: 'any bool list map number object set string tuple',
  constants: TRUTH,
  quotes: [{ ...double, ...HCL_INSET }],
  hook: hooks(heredoc('<<', false), lineNames('=', '-')),
}));
code('Nix: nix nixos', {
  line: ['#'],
  block: [['/*', '*/']],
  wordPart: "-'",
  keywords: 'assert else if in inherit let or rec then with',
  functions:
    'import map toString builtins throw abort baseNameOf derivation fetchTarball removeAttrs',
  constants: TRUTH,
  quotes: [
    { open: "''", multi: true, escape: '', insets: [braces] },
    { ...double, multi: true, insets: [braces] },
  ],
  hook: lineNames('=', "-'."),
});
code('Bicep: bicep', {
  ...slashes,
  keywords:
    'as else existing for func if import in metadata module output param provider resource targetScope type using var',
  types: 'any array bool int object string',
  constants: TRUTH,
  quotes: [tripleSingle, { ...single, insets: [braces] }],
  sigils: { '@': Meta },
});
code('CUE: cue', {
  line: ['//'],
  keywords: 'and div else for if import in let mod or package quo rem',
  types: 'bool bytes float int number string uint',
  constants: 'true false null',
  quotes: [tripleDouble, ...both],
  hook: hooks(quotedNames, lineNames(':', '?-')),
});
code('Dhall: dhall', {
  line: ['--'],
  block: [['{-', '-}']],
  nested: true,
  caps: Type,
  keywords: 'as assert else if in let merge missing then toMap using with forall',
  quotes: [
    { open: "''", multi: true, insets: [braces] },
    { ...double, insets: [braces] },
  ],
});
code('Jsonnet: jsonnet libsonnet', {
  ...slashes,
  line: ['//', '#'],
  keywords:
    'assert else error for function if import importstr in local self super tailstrict then',
  constants: TRUTH,
  quotes: both,
});
const toml: Rules = {
  line: ['#'],
  noCalls: true,
  wordPart: '-',
  constants: 'true false inf nan',
  quotes: [tripleDouble, { ...tripleSingle, escape: '' }, double, { ...single, escape: '' }],
  hook: hooks(sections, lineNames('=.', '-.')),
};
code('TOML: toml cargo pipfile', toml);
const plain = (titleAndNames: string, step: Step) =>
  define(
    titleAndNames,
    () => step,
    () => ({})
  );
plain(
  'INI: ini cfg conf config editorconfig gitconfig systemd service desktop reg inf cnf unit pylintrc npmrc',
  settingsStep()
);
plain('Properties: properties props env dotenv', settingsStep('=:', '#!'));
plain(
  'SSH config: sshconfig ssh_config ssh-config sshd_config gitignore gitattributes dockerignore npmignore hgignore ignore',
  settingsStep('=', '#', true)
);
define(
  'YAML: yaml yml clang-format k8s kubernetes ansible compose docker-compose neon',
  () => yamlStep,
  yamlState
);
plain('Dockerfile: dockerfile docker containerfile', dockerStep);
plain('Makefile: makefile make mk mak gnumakefile', makeStep);
code('CMake: cmake cmakelists', {
  line: ['#'],
  block: [['#[[', ']]']],
  anyCase: true,
  constantCaps: true,
  keywords:
    'and break continue else elseif endforeach endfunction endif endmacro endwhile exists foreach function if in_list include macro matches not or return while cmake_minimum_required project set unset',
  constants: 'on off true false',
  quotes: [{ ...double, multi: true, insets: undefined, variables: '$' }],
  hook: (s, c) => {
    if (c !== 36 || s.at(1) !== 123) return false;
    s.between('${', '}', Variable);
    return true;
  },
});
code('Just: just justfile', {
  line: ['#'],
  wordPart: '-',
  labels: Kind.Function,
  keywords: 'alias else export if import mod set',
  quotes: [...both, { open: '`' }, { open: '{{', close: '}}', kind: Variable }],
});
code('Nginx: nginx nginxconf caddy caddyfile', {
  line: ['#'],
  noCalls: true,
  quotes: both,
  sigils: { $: Variable, '@': Meta },
  constants: 'on off',
  hook: lineWords('-.'),
});
define(
  'Apache: apache apacheconf htaccess',
  () => {
    const rest = codeStep({
      line: ['#'],
      noCalls: true,
      quotes: both,
      constants: 'On Off on off all All None',
      hook: hooks(lineWords(''), (s, c) => {
        if (c === 37 && s.at(1) === 123) s.between('%{', '}', Variable);
        else if (c === 60) s.takeTo(s.wordEnd('/', s.pos + 1), Kind.Tag);
        else return false;
        return true;
      }),
    });
    return rest;
  },
  () => codeState()
);

/* Pages, styles and text */

const asCode = (rules: Rules | (() => Rules)): (() => Step) => {
  let step: Step | undefined;
  return () => {
    step ??= codeStep(typeof rules === 'function' ? rules() : rules);
    return step;
  };
};
const script = asCode(ts);
export const page = (titleAndNames: string, markup: Markup, front?: string) => {
  let made: ReturnType<typeof markupSteps> | undefined;
  const steps = () => {
    made ??= markupSteps(markup);
    return made;
  };
  define(
    titleAndNames,
    () => (front ? withFrontMatter(front, steps().text) : steps().text),
    () => steps().state()
  );
};
page('HTML: html htm xhtml xht markup', {});
page(
  'XML: xml svg rss atom xsl xslt xsd plist wsdl mathml csproj vbproj fsproj xaml axaml ui kml gpx pom ssml wsf resx',
  { plain: true }
);
const mustache: Embed = { open: '{{', close: '}}', step: script };
page('Vue: vue vuejs', {
  embeds: [mustache],
  attribute: (name) => (/^(?:v-|[:@#])/.test(name) ? script() : undefined),
});
page('Angular: angular ng', {
  embeds: [mustache],
  attribute: (name) => (/^[[(*]/.test(name) ? script() : undefined),
});
page('Svelte: svelte sveltekit', { braces: script, braceWords: true });
page('Astro: astro', { braces: asCode(() => withTags(ts)) }, 'ts');
const templated: Rules = {
  quotes: both,
  wordPart: '-',
  keywords:
    'and as assign autoescape block break by call capture case cycle do elif else elsif embed end endapply endautoescape endblock endcall endcapture endcase endfilter endfor endif endmacro endraw endset endunless endwith extends filter for from if ignore import in include is loop macro missing not or range raw render set template unless when with without define',
  constants: 'true false null none nil True False None',
  sigils: { $: Variable, '@': Meta, '#': Keyword, '/': Keyword },
};
const templateStep = asCode(templated);
page(
  'Jinja: jinja jinja2 j2 django djangotemplate twig nunjucks njk liquid handlebars hbs mustache gotmpl gohtml helm tera smarty latte soy ftl freemarker velocity tt2 htmlbars',
  {
    embeds: [
      { open: '{#', close: '#}' },
      { open: '{{!--', close: '--}}' },
      { open: '{{', close: '}}', step: templateStep },
      { open: '{%', close: '%}', step: templateStep },
    ],
  }
);
page('ERB: erb rhtml', {
  embeds: [
    { open: '<%#', close: '%>' },
    { open: '<%=', close: '%>', step: asCode(ruby) },
    { open: '<%', close: '%>', step: asCode(ruby) },
  ],
});
page('EJS: ejs eex heex leex', {
  embeds: [
    { open: '<%#', close: '%>' },
    { open: '<%=', close: '%>', step: script },
    { open: '<%', close: '%>', step: script },
  ],
});
page('Blade: blade', {
  embeds: [
    { open: '{{--', close: '--}}' },
    { open: '{!!', close: '!!}', step: () => phpStep },
    { open: '{{', close: '}}', step: () => phpStep },
    ...phpEmbeds,
  ],
});
code('Pug: pug jade haml slim', {
  line: ['//', '-#'],
  keywords: 'block case default doctype each else extends if include mixin unless when while',
  constants: TRUTH,
  quotes: [...both, template],
  sigils: { '.': Type, '#': Type, '%': Kind.Tag, '+': Kind.Function },
  hook: lineWords('-', Kind.Tag),
});
define('CSS: css', () => styleStep(), styleState);
define('SCSS: scss', () => styleStep({ lineComments: true }), styleState);
define('Less: less', () => styleStep({ lineComments: true, variables: true }), styleState);
define(
  'Sass: sass stylus styl',
  () => styleStep({ lineComments: true, indented: true }),
  styleState
);
define(
  'Markdown: markdown md mkd mkdown mdown rmarkdown qmd',
  () => withFrontMatter('yaml', markdownStep),
  markdownState
);
define('MDX: mdx', () => withFrontMatter('yaml', markdownStep), markdownState);
code('LaTeX: latex tex sty cls bibtex bib context', {
  line: ['%'],
  noCalls: true,
  quotes: [{ open: '$$', multi: true }, { open: '$' }],
  hook: (s, c, state) => {
    if (c === 92) {
      const to = s.wordEnd('*@', s.pos + 1);
      const block = s.sees('\\begin{') || s.sees('\\end{');
      s.takeTo(Math.max(to, s.pos + 2), block ? Keyword : Kind.Function);
      if (block) {
        s.take(1);
        state.next = Type;
      }
      return true;
    }
    if (c === 64 && isLetter(s.at(1))) {
      s.takeTo(s.wordEnd('', s.pos + 1), Keyword);
      return true;
    }
    return false;
  },
});
define(
  'Typst: typst typ',
  () => {
    const inner = codeStep({
      ...slashes,
      wordPart: '-',
      keywords:
        'and as break context continue else for if import in include let not or return set show while',
      types: 'array bool bytes content dictionary float int str',
      constants: 'true false none auto',
      quotes: [{ ...double, multi: true }],
      hook: (s, c, state) => {
        // A line ends the code, outside of brackets.
        const extra = (state.extra ??= { depth: 0 }) as { depth: number };
        if (c === 40 || c === 123) extra.depth += 1;
        else if (c === 41 || c === 125) extra.depth -= 1;
        return false;
      },
    });
    return (s, frame) => {
      const state = frame.state as { code?: ReturnType<typeof codeState> };
      if (state.code) {
        const depth = (state.code.extra as { depth: number } | undefined)?.depth ?? 0;
        if (depth < 0 || (depth === 0 && s.at() === NEWLINE) || (depth === 0 && s.at() === 91)) {
          state.code = undefined;
        } else inner(s, { ...frame, state: state.code });
        return;
      }
      const c = s.at();
      if (s.sees('//')) s.takeTo(s.lineEnd(), Kind.Comment);
      else if (s.sees('/*')) s.between('/*', '*/', Kind.Comment);
      else if (c === 35) {
        s.take(1, Keyword);
        state.code = codeState();
        s.value = false;
      } else if (c === 61 && s.startsLine()) s.takeTo(s.lineEnd(), Kind.Heading);
      else if (c === 36) s.quoted(1, '$', true);
      else if (s.sees('```')) s.between('```', '```', Kind.String);
      else if (c === 96) s.quoted(1, '`', false, -1);
      else if (c === 64 && isLetter(s.at(1))) s.takeTo(s.wordEnd('-:', s.pos + 1), Variable);
      else {
        let to = s.pos + 1;
        while (to < s.end && !'/#=$`@'.includes(s.code[to])) to += 1;
        s.takeTo(to);
      }
    };
  },
  () => ({})
);
plain('Diff: diff patch udiff rej', diffStep);
plain('Log: log logs syslog journal logcat accesslog stacktrace traceback', logStep);

/* Functional languages */

const HASKELL_WORDS =
  'case class data default deriving do else family forall foreign hiding if import in infix infixl infixr instance let mdo module newtype of qualified rec then type where';
const haskell: Rules = {
  line: ['-- ', '--\n', '--|', '---'],
  block: [['{-', '-}']],
  nested: true,
  caps: Type,
  noCalls: true,
  wordPart: "'",
  keywords: HASKELL_WORDS,
  constants: 'True False Nothing otherwise',
  quotes: [double],
  hook: hooks(character(Constant), (s, c) => {
    // `name :: Type`
    if (!isLetter(c) || (s.pos > 0 && s.at(-1) !== NEWLINE)) return false;
    const to = s.wordEnd("'");
    if (!s.code.startsWith(' ::', to)) return false;
    s.takeTo(to, Kind.Function);
    return true;
  }),
};
code('Haskell: haskell hs lhs cabal', haskell);
code('PureScript: purescript purs', haskell);
code('Elm: elm', {
  ...haskell,
  keywords: 'alias as case effect else exposing if import in let module of port then type where',
  quotes: [tripleDouble, double],
});
code('Idris: idris idr agda', {
  ...haskell,
  keywords: `${HASKELL_WORDS} abstract codata covering data interface implementation mutual namespace open parameters partial postulate prefix private public record rewrite syntax tactics total using with field constructor`,
});
code('Lean: lean lean4', {
  line: ['--'],
  block: [['/-', '-/']],
  nested: true,
  caps: Type,
  noCalls: true,
  wordPart: "'?!.",
  keywords:
    'abbrev at axiom by calc class def deriving do else end example extends for from fun have if import in inductive infix infixl infixr instance lemma let macro match mutual namespace noncomputable notation open opaque partial prefix private protected return section show structure suffices syntax termination_by then theorem unless universe variable where while with intro apply exact simp rw induction cases constructor',
  constants: 'true false',
  quotes: [double],
  sigils: { '@': Meta, '#': Meta },
});
const ocaml: Rules = {
  block: [['(*', '*)']],
  nested: true,
  caps: Type,
  noCalls: true,
  wordPart: "'",
  keywords:
    'and as assert begin class constraint do done downto else end exception external for fun function functor if in include inherit initializer land lazy let lor lxor match method mod module mutable new nonrec object of open or private rec sig struct then to try type val virtual when while with',
  types: 'array bool char exn float int int32 int64 list option result string unit bytes',
  constants: 'true false None',
  quotes: [{ ...double, multi: true }],
  hook: character(Type),
};
code('OCaml: ocaml ml mli', ocaml);
code('Standard ML: sml', ocaml);
code('F#: fsharp f# fs fsx fsi', {
  ...ocaml,
  line: ['//'],
  directives: true,
  keywords:
    'abstract and as assert async base begin class default delegate do done downcast downto elif else end exception extern finally fixed for fun function global if in inherit inline interface internal lazy let let! match match! member module mutable namespace new not null of open or override private public rec return return! select static struct task then to try type upcast use use! val void when while with yield',
  types:
    'array bool byte char decimal exn float float32 int int64 list obj option result seq string uint32 uint64 unit',
  quotes: [
    { open: '$"""', close: '"""', multi: true, insets: [{ open: '{', close: '}' }] },
    tripleDouble,
    { open: '$"', close: '"', insets: [{ open: '{', close: '}' }] },
    { open: '@"', close: '"', escape: '', multi: true },
    { ...double, multi: true },
  ],
  hook: hooks((s, c) => {
    if (c !== 91 || s.at(1) !== 60) return false;
    s.between('[<', '>]', Meta);
    return true;
  }, character(Type)),
});
code('Coq: coq rocq', {
  ...ocaml,
  keywords:
    'Axiom Check Class Coercion Compute Context Definition End Example Export Fact Fixpoint From Global Goal Hint Hypothesis Import Inductive Instance Lemma Let Local Ltac Module Notation Open Parameter Print Proof Proposition Qed Defined Record Remark Require Scope Search Section Set Structure Theorem Variable apply as at auto by cofix destruct do else end exact exists fix forall fun if in induction intro intros let match reflexivity return rewrite simpl then trivial unfold with',
});
const elixirInset = { insets: [{ open: '#{', close: '}' }] };
code('Elixir: elixir ex exs iex', () => ({
  line: ['#'],
  caps: Type,
  wordPart: '?!',
  keywords:
    'after alias and case catch cond def defdelegate defexception defguard defimpl defmacro defmacrop defmodule defoverridable defp defprotocol defstruct do else end fn for if import in not or quote raise receive require rescue super throw try unless unquote use when with',
  constants: 'true false nil __MODULE__',
  quotes: [
    { ...tripleDouble, ...elixirInset },
    { ...double, multi: true, ...elixirInset },
    { ...single, ...elixirInset },
  ],
  sigils: { '@': Variable, '&': Kind.Plain },
  hook: hooks((s, c) => {
    if (c !== 126 || !isLetter(s.at(1))) return false;
    const to = s.wordEnd('', s.pos + 1);
    const heredocs = s.code.startsWith('"""', to);
    const open = s.code[to] ?? ' ';
    const close = heredocs
      ? '"""'
      : ({ '(': ')', '[': ']', '{': '}', '<': '>' } as Record<string, string>)[open] ?? open;
    if (!'([{</|"\''.includes(open)) return false;
    s.quoted(
      to - s.pos + (heredocs ? 3 : 1),
      close,
      true,
      92,
      s.at(1) === 114 ? Kind.Regex : Kind.String
    );
    return true;
  }, symbols()),
}));
code('Erlang: erlang erl hrl erlang-repl', {
  line: ['%'],
  caps: Variable,
  keywords:
    'after and andalso band begin bnot bor bsl bsr bxor case catch cond div else end fun if let maybe not of or orelse receive rem try when xor',
  constants: 'true false undefined ok error',
  quotes: [
    { ...double, multi: true },
    { ...single, kind: Constant },
  ],
  hook: hooks(signed('-', Meta), signed('?', Constant)),
});
code('Gleam: gleam', {
  line: ['//'],
  caps: Type,
  keywords:
    'as assert auto case const delegate echo else external fn if import let macro opaque panic pub test todo type use',
  constants: 'True False Nil',
  quotes: [{ ...double, multi: true }],
  sigils: { '@': Meta },
});
code('Prolog: prolog datalog', {
  line: ['%'],
  block: [['/*', '*/']],
  caps: Variable,
  keywords: 'is mod rem not dynamic discontiguous initialization module use_module',
  quotes: both,
});
const LISP_CHARS = "-+*/<>=!?.:%&$~^|'";
const LISP_WORDS =
  'and begin block case catch cond declare def defclass defconstant defcustom defface defgeneric define define-macro define-record-type define-syntax defmacro defmethod defmulti defn defn- defonce defpackage defparameter defprotocol defrecord defstruct deftype defun defvar do dolist doseq dotimes else error fn for if if-let if-not import in-package interactive lambda let let* let-values letrec loop module ns or progn prog1 provide quote quasiquote recur reify require return save-excursion setf setq syntax-rules throw try unless unquote unwind-protect use use-package values when when-let when-not while with-slots';
const lisp: Rules = {
  line: [';'],
  block: [['#|', '|#']],
  nested: true,
  noCalls: true,
  wordStart: LISP_CHARS.replace("'", ''),
  wordPart: LISP_CHARS,
  constants: 'nil t true false #t #f',
  quotes: [{ ...double, multi: true }],
  hook: hooks(headWord(LISP_WORDS, LISP_CHARS), signed(':', Constant, LISP_CHARS), (s, c) => {
    // `#\a`, `#t`, `\newline`
    if (c !== 92 && !(c === 35 && (s.at(1) === 92 || s.at(1) === 116 || s.at(1) === 102)))
      return false;
    s.takeTo(Math.max(s.wordEnd('', s.pos + 2), s.pos + 2), Constant);
    return true;
  }),
};
code('Lisp: lisp commonlisp common-lisp cl elisp emacs-lisp emacslisp emacs el', lisp);
code('Clojure: clojure clj cljs cljc edn clojure-repl', lisp);
code('Scheme: scheme scm ss racket rkt guile fennel fnl', lisp);

/* Older languages, hardware and machines */

const PASCAL_WORDS =
  'absolute abstract and array as asm begin case class const constructor destructor div do downto else end except exports external file finalization finally for forward function goto if implementation in inherited initialization inline interface is label library mod nil not object of on operator or out overload override packed private procedure program property protected public published raise read record repeat reintroduce resourcestring set shl shr string then threadvar to try type unit until uses var virtual while with write xor';
code('Pascal: pascal pas delphi dpr objectpascal lazarus', {
  line: ['//'],
  block: [
    ['{', '}'],
    ['(*', '*)'],
  ],
  anyCase: true,
  keywords: PASCAL_WORDS,
  types:
    'boolean byte cardinal char double extended int64 integer longint pchar pointer real shortint single smallint widestring word ansistring',
  constants: 'true false nil',
  quotes: [{ ...single, escape: '', doubled: true }],
});
code('Ada: ada adb ads', {
  line: ['--'],
  anyCase: true,
  caps: Type,
  keywords:
    'abort abs abstract accept access aliased all and array at begin body case constant declare delay delta digits do else elsif end entry exception exit for function generic goto if in interface is limited loop mod new not null of or others out overriding package pragma private procedure protected raise range record rem renames requeue return reverse select separate some subtype synchronized tagged task terminate then type until use when while with xor',
  constants: 'true false',
  quotes: [{ ...double, escape: '' }],
  hook: character(Property),
});
code('Fortran: fortran f f77 f90 f95 f03 f08', {
  line: ['!'],
  anyCase: true,
  keywords:
    'allocatable allocate assign associate block call case close common contains continue cycle data deallocate dimension do else elseif elsewhere end enddo endfunction endif endmodule endprogram endsubroutine entry equivalence exit external forall format function goto if implicit in include inout inquire intent interface intrinsic kind module none nullify only open operator optional out parameter pointer print private procedure program public pure read recursive result return save select stop subroutine target then type use where while write',
  types: 'character complex double integer logical precision real',
  quotes: both.map((quote) => ({ ...quote, escape: '' })),
  hook: (s, c) => {
    if (c !== 46 || !isLetter(s.at(1))) return false;
    const to = s.wordEnd('', s.pos + 1);
    if (s.code[to] !== '.') return false;
    s.takeTo(to + 1, s.sees('.true.') || s.sees('.false.') ? Constant : Keyword);
    return true;
  },
});
code('COBOL: cobol cbl', {
  line: ['*>'],
  anyCase: true,
  wordPart: '-',
  keywords:
    'accept add by call close compute configuration copy data delete display divide division else end end-if end-perform end-read environment evaluate exit file from giving go goback identification if input into is linkage move multiply not of open output perform pic picture procedure program-id read redefines replacing rewrite run search section select set stop string subtract then thru times to until using value varying when with working-storage write',
  constants: 'zero zeros space spaces high-values low-values',
  quotes: both.map((quote) => ({ ...quote, escape: '' })),
});
code('Visual Basic: vb vbnet vb.net visualbasic visual-basic vba vbs vbscript basic qbasic bas', {
  line: ["'"],
  anyCase: true,
  keywords:
    'addhandler addressof alias and andalso as byref byval call case catch class const continue declare default dim do each else elseif end endif enum erase error event exit explicit finally for friend function get goto handles if implements imports in inherits interface is isnot let lib like loop me mod module mustinherit mustoverride mybase namespace new next not of on option optional or orelse overloads overridable overrides paramarray preserve print private property protected public raiseevent readonly redim rem resume return select set shadows shared static step stop structure sub then throw to try until using wend when while with withevents xor',
  types: 'boolean byte char date decimal double integer long object short single string variant',
  constants: 'true false nothing null empty',
  quotes: [{ ...double, escape: '', doubled: true }],
});
code('VHDL: vhdl vhd', {
  line: ['--'],
  anyCase: true,
  keywords:
    'abs after alias all and architecture array assert attribute begin block body buffer bus case component configuration constant disconnect downto else elsif end entity exit file for function generate generic group guarded if impure in inertial inout is label library linkage literal loop map mod nand new next nor not of on open or others out package port postponed procedure process pure range record register reject rem report return rol ror select severity signal shared sla sll sra srl subtype then to transport type unaffected units until use variable wait when while with xnor xor',
  types:
    'bit bit_vector boolean integer natural positive real signed std_logic std_logic_vector string time unsigned',
  constants: 'true false',
  quotes: [{ ...double, escape: '' }],
  hook: character(Property),
});
code('Verilog: verilog v2k vh systemverilog sv svh', {
  ...slashes,
  keywords:
    'always always_comb always_ff always_latch and assert assign assume automatic begin bind break case casex casez class clocking const constraint continue cover covergroup default defparam disable do edge else end endcase endclass endfunction endgenerate endinterface endmodule endpackage endproperty endsequence endtask enum export extends final for force foreach forever fork function generate genvar if iff import initial inout input inside interface join join_any join_none localparam modport module negedge new nor not or output package packed parameter posedge primitive priority program property pure rand randc repeat return sequence static struct super task this typedef union unique virtual wait while with xor',
  types: 'bit byte integer int logic longint real reg shortint string time tri wire',
  quotes: [double],
  hook: hooks(signed('$', Kind.Function), signed('`', Meta), (s, c) => {
    // `8'hff`
    if (c !== 39) return false;
    s.takeTo(s.wordEnd('?', s.pos + 1), Kind.Number);
    return true;
  }),
});
code(
  'Assembly: assembly asm nasm masm gas x86asm armasm arm s mips mipsasm riscv 6502 asm6502 avrasm asmatmel z80',
  {
    line: [';', '//', '# ', '@ '],
    block: [['/*', '*/']],
    labels: Kind.Function,
    noCalls: true,
    wordPart: '.',
    quotes: both,
    sigils: { '%': Variable, '.': Meta, '#': Meta },
    hook: lineWords('.'),
  }
);
code('LLVM IR: llvm ll mlir', {
  line: [';', '//'],
  wordPart: '.-',
  keywords:
    'add align alloca and ashr attributes bitcast br call constant datalayout declare define dso_local eq external fadd fcmp fdiv fmul fsub getelementptr global icmp inbounds inttoptr invoke load lshr mul ne nocapture noundef nsw nuw or phi private ptrtoint ret sdiv select sext sge sgt shl sitofp sle slt source_filename srem store sub switch tail target to triple trunc udiv uge ugt ule ult unnamed_addr unreachable urem xor zeroext zext func return module',
  types:
    'double float half i1 i8 i16 i32 i64 i128 label metadata ptr void index memref tensor vector',
  constants: 'true false null undef zeroinitializer',
  quotes: [double],
  hook: hooks(
    signed('%', Variable, '.-'),
    signed('@', Kind.Function, '.-'),
    signed('!', Meta, '.')
  ),
});
code('WebAssembly: wasm wat wast', {
  ...lisp,
  line: [';;'],
  block: [['(;', ';)']],
  hook: hooks(
    headWord(
      'module func param result local global memory data table elem type import export block loop if then else start',
      '.'
    ),
    signed('$', Variable, LISP_CHARS)
  ),
});
code('OpenSCAD: openscad scad', {
  ...slashes,
  keywords: 'each else for function if include intersection_for let module use',
  constants: 'true false undef',
  quotes: [double],
  sigils: { $: Variable },
});
code('QML: qml', {
  ...js,
  keywords: `${JS_WORDS} alias import on property readonly signal required component`,
  types: 'bool color double int real string url variant var',
  labels: Property,
});
code('Meson: meson', {
  line: ['#'],
  keywords: 'and break continue elif else endforeach endif foreach if in not or',
  constants: 'true false',
  quotes: [{ ...tripleSingle, escape: '' }, single],
});

/* Drawings */

code('Mermaid: mermaid mmd', {
  line: ['%%'],
  noCalls: true,
  keywords:
    'activate actor alt and as autonumber classDef class classDiagram click critical dateFormat deactivate direction else end erDiagram flowchart gantt gitGraph graph journey link linkStyle loop mindmap note opt over par participant pie rect section sequenceDiagram state stateDiagram stateDiagram-v2 style subgraph timeline title BT LR RL TB TD',
  wordPart: '-',
  quotes: [double, { open: '|' }],
});
code('Graphviz: dot graphviz gv', {
  ...slashes,
  line: ['//', '#'],
  keywords: 'digraph edge graph node strict subgraph',
  quotes: [{ ...double, multi: true }],
  hook: lineNames('='),
});
code('PlantUML: plantuml puml uml', {
  line: ["'"],
  keywords:
    'abstract activate actor alt as autonumber boundary class collections component control database deactivate else end entity enum extends group if endif then implements interface left loop note of opt over package participant queue rectangle return right skinparam start state stop title together usecase while endwhile',
  quotes: [double],
  sigils: { '@': Meta, '!': Meta },
});

/** Reads a text as it is. */
export const isPlain = (name: string): boolean =>
  [
    'text',
    'txt',
    'plain',
    'plaintext',
    'none',
    'nohighlight',
    'no-highlight',
    'csv',
    'tsv',
    'ascii',
    'output',
  ].includes(name);

define(
  'Shell: bash sh shell zsh ksh dash ash bashrc zshrc profile fish ebuild pkgbuild',
  () => shellStep,
  () => shellState()
);
define(
  'Shell session: console shell-session shellsession sh-session bash-session terminal term cmdline',
  () => sessionStep,
  () => ({})
);
