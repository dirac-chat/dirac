// Languages that few people paste. They cost little: a line or two says how
// each differs from the usual.

import { Quote, Rules } from './codeStep';
import { character, lineNames, lineWords, signed } from './hooks';
import { code, page } from './languages';
import { Kind } from './scanner';

const { Constant, Meta, Tag, Type, Variable } = Kind;

const double: Quote = { open: '"' };
const single: Quote = { open: "'" };
const both = [double, single];
const FLOW = 'if else for while do switch case default break continue return';
/** Comments, quotes and numbers as in C. */
const likeC: Rules = {
  line: ['//'],
  block: [['/*', '*/']],
  quotes: both,
  constants: 'true false null',
};
const parens: [string, string][] = [['(*', '*)']];

/* Programs */

code('ActionScript: actionscript as3 angelscript', {
  ...likeC,
  caps: Type,
  keywords: `${FLOW} catch class const dynamic each extends final finally function get implements import in include instanceof interface internal is namespace native new override package private protected public set static super this throw try typeof use var void with`,
});
code('Apex: apex', {
  ...likeC,
  anyCase: true,
  keywords: `${FLOW} abstract after before catch class delete enum extends final finally global implements inherited insert instanceof interface merge new override private protected public sharing static super testmethod this throw transient trigger try undelete update upsert virtual when with without`,
  types:
    'blob boolean date datetime decimal double id integer list long map object set string time void',
  sigils: { '@': Meta },
});
code('ABAP: abap', {
  line: ['"'],
  anyCase: true,
  wordPart: '-',
  quotes: [single, { open: '|' }, { open: '`' }],
  keywords:
    'and append as assigning at begin by call catch class clear collect constants create data definition delete do else elseif end endcase endclass endat enddo endform endif endinterface endloop endmethod endselect endtry endwhile exit exporting field-symbols final form from function if implementation import importing in inheriting initial insert interface into is join like loop message method methods modify move not object of on or order perform private protected public raise raising read receiving ref report return returning section select sort static table tables then to try type types up update using value when where while with write',
});
code('Eiffel: eiffel', {
  line: ['--'],
  caps: Constant,
  quotes: [double],
  keywords:
    'across alias all and as assign attribute check class convert create debug deferred do else elseif end ensure expanded export external feature from frozen if implies inherit inspect invariant like local loop not note obsolete old once only or redefine rename require rescue retry select separate then undefine until variant when xor',
});
code('GameMaker: gml gamemaker gamemakerlanguage', {
  ...likeC,
  constantCaps: true,
  directives: true,
  keywords: `${FLOW} constructor delete enum exit function globalvar new repeat static then throw try catch finally until var with and or not xor div mod`,
  constants: 'true false undefined noone self other all global',
});
code('LiveScript: livescript ls', {
  line: ['#'],
  block: [['/*', '*/']],
  quotes: both,
  wordPart: '-',
  keywords: `${FLOW} and by class const delete export extends fallthrough finally from function implements import in instanceof is isnt it let loop match new not of or otherwise own super that then this throw til to try typeof unless until var void when where with yield`,
  constants: 'true false null undefined yes no on off',
});
code('OpenCL: opencl', {
  ...likeC,
  directives: true,
  constantCaps: true,
  keywords: `${FLOW} __constant __global __kernel __local __private __read_only __write_only const constant enum extern global goto inline kernel local private read_only restrict sizeof static struct typedef union volatile write_only`,
  types:
    'bool char double float half image2d_t image3d_t int long sampler_t short size_t uchar uint ulong unsigned ushort void float2 float3 float4 float8 float16 int2 int3 int4 int8 int16 uint2 uint3 uint4 uchar4',
});
code('OpenQASM: openqasm qasm', {
  ...likeC,
  keywords: `${FLOW} OPENQASM barrier box cal const def defcal end extern gate gphase in include input let measure opaque output reset stretch`,
  types: 'angle bit bool complex creg duration float int qreg qubit uint',
});
code('Pony: pony ponylang', {
  line: ['//'],
  block: [['/*', '*/']],
  nested: true,
  caps: Type,
  quotes: [{ open: '"""', multi: true }, double, single],
  keywords:
    'actor addressof and as be box break class compile_error consume continue delegate digestof do else elseif embed end error for fun if ifdef iftype in interface is isnt iso let match new not object or primitive recover ref repeat return struct tag then trait trn try type until use val var where while with xor',
  constants: 'true false this None',
});
code('Processing: processing pde', {
  ...likeC,
  caps: Type,
  constantCaps: true,
  keywords: `${FLOW} abstract catch class extends final finally implements import instanceof interface new package private protected public static super this throw throws try`,
  types: 'boolean byte char color double float int long short void',
});
code('Q#: qsharp q# qs', {
  ...likeC,
  caps: Type,
  keywords:
    'Adjoint Controlled adjoint and apply as auto body borrow borrowing controlled distribute elif else fail fixup for function if in internal intrinsic invert is let mutable namespace new newtype not open operation or repeat return self set until use using while within',
  types: 'BigInt Bool Double Int Pauli Qubit Range Result String Unit',
  constants: 'true false One Zero PauliI PauliX PauliY PauliZ',
});
code('Reason: reasonml', {
  ...likeC,
  caps: Type,
  keywords:
    'and as assert class constraint downto else exception external for fun functor if in include inherit initializer lazy let module mutable new nonrec object of open or pri pub rec sig struct switch to try type virtual when while with',
  types: 'array bool char float int list option string unit',
  hook: character(Type),
});
code('Ren’Py: renpy rpy', {
  line: ['#'],
  quotes: [{ open: '"""', multi: true }, ...both],
  keywords:
    'and as at call class def default define else elif for from hide if image import in init is jump label lambda menu not or pass pause play python queue return scene screen show stop style transform while window with',
  constants: 'True False None',
  sigils: { $: Meta },
});
code('Smalltalk: smalltalk st', {
  block: [['"', '"']],
  caps: Type,
  noCalls: true,
  quotes: [{ ...single, escape: '', multi: true }],
  constants: 'true false nil self super thisContext',
  sigils: { '#': Constant },
});
code('SQF: sqf', {
  ...likeC,
  anyCase: true,
  keywords:
    'breakout breakto call case catch default do else exitwith for foreach from if private scopename spawn step switch then throw to try waituntil while with',
  constants: 'true false nil objnull player',
});
code('Squirrel: squirrel nut', {
  ...likeC,
  line: ['//', '#'],
  quotes: [{ open: '@"', close: '"', escape: '', multi: true }, ...both],
  keywords: `${FLOW} base catch class clone const constructor delete enum extends foreach function in instanceof local resume static this throw try typeof yield`,
});
code('SuperCollider: supercollider sclang', {
  ...likeC,
  caps: Type,
  keywords: 'arg classvar const super this var',
  constants: 'true false nil inf pi',
  sigils: { '\\': Constant, '~': Variable },
});
code('UnrealScript: unrealscript uc', {
  ...likeC,
  anyCase: true,
  keywords: `${FLOW} abstract auto class config const defaultproperties dependson enum event exec extends final foreach function goto ignores latent local native new noexport operator optional out placeable private protected public replication return self simulated singular state static stop struct super transient until var within`,
  types: 'bool byte float int name rotator string vector',
});
code('Wolfram: wolfram mathematica mma wl nb', {
  block: parens,
  nested: true,
  caps: Kind.Function,
  wordPart: '$',
  quotes: [{ ...double, multi: true }],
  constants: 'True False Null None All Automatic Infinity Pi E I',
  sigils: { '#': Variable },
});
code('Wren: wren', {
  ...likeC,
  nested: true,
  caps: Type,
  quotes: [
    { open: '"""', multi: true },
    { ...double, insets: [{ open: '%(', close: ')' }] },
  ],
  keywords:
    'as break class construct continue else for foreign if import in is return static super this var while',
});
code('Smali: smali', {
  line: ['#'],
  quotes: both,
  noCalls: true,
  wordPart: '-/',
  sigils: { '.': Meta, ':': Kind.Function },
  hook: lineWords('-/'),
});

/* Data, statistics and questions to data */

code('SAS: sas', {
  block: [['/*', '*/']],
  anyCase: true,
  quotes: both,
  keywords:
    'and array by cards class data datalines delete do drop else end eq format from ge goto group gt having if in infile input inner join keep label le left length libname lt merge model ne not on or order otherwise out output proc put quit rename retain return right run select set stop table then to until update values var when where while',
  sigils: { '%': Meta, '&': Variable },
});
code('Stan: stan stanfuncs', {
  ...likeC,
  line: ['//', '#include'],
  keywords:
    'break continue data else for functions generated if in lower model multiplier offset parameters print profile quantities reject return target transformed upper while',
  types:
    'array complex corr_matrix cov_matrix int matrix ordered real row_vector simplex unit_vector vector void',
});
code('Stata: stata ado', {
  line: ['//', '*'],
  block: [['/*', '*/']],
  quotes: [double, { open: '`', close: "'", kind: Variable }],
  keywords:
    'append by bysort capture clear collapse describe display do drop egen else end foreach forvalues generate gen global graph if import in keep label list local logit merge mata of preserve program quietly regress replace reshape restore return save scalar set sort su summarize sysuse tabulate use using while',
});
code('PromQL: promql', {
  line: ['#'],
  quotes: [...both, { open: '`' }],
  keywords: 'and bool by group_left group_right ignoring offset on or unless without',
});
code('Rego: rego opa', {
  line: ['#'],
  quotes: [double, { open: '`', multi: true, escape: '' }],
  keywords: 'as contains default else every if import in not package some with',
  constants: 'true false null input data',
});
code('Power Query: powerquery pq mscript', {
  ...likeC,
  wordPart: '.',
  keywords:
    'and as each else error if in is let meta not or otherwise section shared then try type',
  types:
    'any binary date datetime duration function list logical none number record table text time',
  quotes: [{ open: '#"', close: '"' }, double],
});
code('DAX: dax', {
  line: ['//', '--'],
  block: [['/*', '*/']],
  anyCase: true,
  keywords: 'asc by column define desc evaluate in measure not order return start table var',
  quotes: [double, { ...single, kind: Type }, { open: '[', close: ']', kind: Kind.Property }],
});
code('XQuery: xquery xq xpath', {
  block: [['(:', ':)']],
  nested: true,
  wordPart: '-',
  quotes: both,
  keywords:
    'and as ascending at attribute by case cast declare default descending div document element else empty every external for function group if import in instance is item let mod module namespace node of option or order return satisfies some text then to treat typeswitch union variable where xquery',
  sigils: { $: Variable, '@': Kind.Property },
});

/* Descriptions */

code('Grammar: bnf ebnf abnf rbnf antlr antlr4 g4 pest peg yacc bison lex', {
  line: ['//'],
  block: [
    ['/*', '*/'],
    ['(*', '*)'],
  ],
  noCalls: true,
  wordPart: '-',
  quotes: [...both, { open: '<', close: '>', kind: Type }],
  sigils: { '@': Meta, '%': Meta },
  hook: lineNames('=:', '-'),
});
code('Gherkin: gherkin feature cucumber', {
  line: ['#'],
  noCalls: true,
  quotes: [{ open: '"""', multi: true }, double, { open: '<', close: '>', kind: Variable }],
  keywords: 'Feature Rule Background Scenario Outline Example Examples Given When Then And But',
  sigils: { '@': Meta },
});
code('gettext: gettext po pot', {
  line: ['#'],
  quotes: [double],
  keywords: 'msgctxt msgid msgid_plural msgstr',
});
code('Go module: gomod go.mod mod gosum gowork', {
  line: ['//'],
  noCalls: true,
  wordPart: '.-/',
  keywords: 'exclude go module replace require retract toolchain use',
});
code('GN: gn gni', {
  line: ['#'],
  quotes: [{ ...double, insets: [{ open: '${', close: '}' }], variables: '$' }],
  keywords: 'else foreach forward_variables_from if import declare_args defined',
  constants: 'true false',
  hook: lineNames('='),
});
code('Linker script: ld linkerscript linker-script lds', {
  block: [['/*', '*/']],
  quotes: [double],
  constantCaps: true,
  keywords: 'ENTRY KEEP MEMORY OUTPUT_ARCH OUTPUT_FORMAT PHDRS PROVIDE SECTIONS ALIGN AT',
  sigils: { '.': Kind.Property },
});
code('Devicetree: dts dtsi devicetree', {
  ...likeC,
  directives: true,
  noCalls: true,
  wordPart: '-,',
  sigils: { '&': Variable, '/': Kind.Keyword },
  hook: lineNames('=', '-,#'),
});
code('Web IDL: webidl web-idl', {
  ...likeC,
  caps: Type,
  keywords:
    'async attribute callback const constructor deleter dictionary enum getter includes inherit interface iterable maplike mixin namespace optional or partial readonly required setlike setter static stringifier typedef unrestricted',
  types:
    'any bigint boolean byte double float long object octet sequence short symbol undefined unsigned void',
});
code('YANG: yang', {
  ...likeC,
  noCalls: true,
  wordPart: '-',
  keywords:
    'augment base belongs-to case choice config contact container default description enum grouping identity import include key leaf leaf-list list mandatory module namespace notification organization path pattern prefix presence range reference revision rpc status submodule type typedef units uses when yang-version',
});
code('DNS zone: zone dns dnszone dns-zone-file bind', {
  line: [';'],
  noCalls: true,
  wordPart: '-.',
  quotes: [double],
  keywords: 'IN A AAAA CAA CNAME DNSKEY DS HTTPS MX NAPTR NS PTR SOA SRV SSHFP SVCB TLSA TXT',
  sigils: { $: Meta },
});
code('G-code: gcode nc', {
  line: [';'],
  block: [['(', ')']],
  hook: lineWords('.'),
});

/* Settings and tasks */

code('Puppet: puppet pp', {
  line: ['#'],
  caps: Type,
  quotes: [
    { ...double, multi: true, insets: [{ open: '${', close: '}' }], variables: '$' },
    single,
  ],
  keywords:
    'and application attr case class consumes default define else elsif environment false function if import in include inherits node or private produces require site true type undef unless',
  sigils: { $: Variable },
});
code('NSIS: nsis nsi nsh', {
  line: [';', '#'],
  block: [['/*', '*/']],
  quotes: [...both, { open: '`' }],
  keywords:
    'Abort Call CreateDirectory CreateShortcut Delete DetailPrint Exec ExecWait File Function FunctionEnd Goto IfFileExists InstallDir MessageBox Name OutFile Page Pop Push Quit ReadRegStr RequestExecutionLevel Return RMDir Section SectionEnd SetOutPath StrCmp StrCpy UninstPage Var WriteRegStr WriteUninstaller',
  sigils: { $: Variable, '!': Meta },
  labels: Kind.Function,
});
code('RouterOS: routeros mikrotik', {
  line: ['#'],
  quotes: [{ ...double, variables: '$' }],
  wordPart: '-',
  keywords:
    'add delay disable do else enable error export find foreach from global if import in local log on-error print put remove return set step to while',
  constants: 'yes no true false',
  sigils: { $: Variable, ':': Kind.Keyword, '/': Kind.Function },
});
code('Robot Framework: robot robotframework', {
  line: ['#'],
  noCalls: true,
  quotes: [
    { open: '${', close: '}', kind: Variable },
    { open: '@{', close: '}', kind: Variable },
    { open: '&{', close: '}', kind: Variable },
    { open: '***', close: '***', kind: Kind.Heading },
    { open: '[', close: ']', kind: Meta },
  ],
  keywords: 'IF ELSE END FOR IN RANGE WHILE TRY EXCEPT FINALLY RETURN BREAK CONTINUE',
});

/* Pages */

page('Razor: razor cshtml blazor aspnet aspx vbhtml', {});
code('MediaWiki: wiki mediawiki wikitext', {
  noCalls: true,
  block: [['<!--', '-->']],
  quotes: [
    { open: '[[', close: ']]', kind: Kind.String },
    { open: '{{', close: '}}', kind: Variable, multi: true },
    { open: '<', close: '>', kind: Tag },
  ],
});
code('AsciiDoc: asciidoc adoc', {
  line: ['//'],
  noCalls: true,
  quotes: [
    { open: '----\n', close: '\n----', multi: true, escape: '' },
    { open: '`' },
    { open: '[', close: ']', kind: Meta },
    { open: '{', close: '}', kind: Variable },
  ],
  hook: signed('=', Kind.Heading, '= '),
});
