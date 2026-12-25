// What counts as one emoji: the pictures of Unicode 15.1, each with the signs
// that may follow it, and the ones that are joined of several. It is written as
// UTF-16, so that it also stands in patterns without the `u` flag.

const unit = (code: number): string => `\\u${code.toString(16).padStart(4, '0')}`;
const span = (first: number, last: number): string =>
  first === last ? unit(first) : `${unit(first)}-${unit(last)}`;
const oneOf = (...patterns: string[]): string => `(?:${patterns.join('|')})`;

/** Any one of these code points, in hexadecimal, alone or from one to another. */
const anyOf = (points: string): string => {
  const single: string[] = [];
  /** Of those that take two units the second ones, by the first. */
  const pairs = new Map<number, string>();
  points.split(' ').forEach((part) => {
    const [first, last = first] = part.split('-').map((point) => parseInt(point, 16));
    if (last < 0x10000) single.push(span(first, last));
    else {
      for (let from = first; from <= last; from = Math.floor(from / 0x400 + 1) * 0x400) {
        const to = Math.min(last, from - (from % 0x400) + 0x3ff);
        const high = 0xd7c0 + Math.floor(from / 0x400);
        const lows = span(0xdc00 + (from % 0x400), 0xdc00 + (to % 0x400));
        pairs.set(high, `${pairs.get(high) ?? ''}${lows}`);
      }
    }
  });
  const all = Array.from(pairs, ([high, lows]) => `${unit(high)}[${lows}]`);
  if (single.length > 0) all.push(`[${single.join('')}]`);
  return oneOf(...all);
};

/** Asks for the sign before it as a picture. */
const PICTURE = '\\ufe0f';
const JOINED = '\\u200d';
const TONES = ['1f3fb', '1f3fc', '1f3fd', '1f3fe', '1f3ff'];
const TONE = anyOf('1f3fb-1f3ff');

/** Signs that are text unless they ask to be pictures. */
const SIGNS = anyOf(
  'a9 ae 203c 2049 2122 2139 2194-2199 21a9-21aa 231a-231b 2328 23cf 23ed-23ef 23f1-23f2 ' +
    '23f8-23fa 24c2 25aa-25ab 25b6 25c0 25fb-25fc 25fe 2600-2604 260e 2611 2614-2615 2618 ' +
    '2620 2622-2623 2626 262a 262e-262f 2638-263a 2640 2642 2648-2653 265f-2660 2663 ' +
    '2665-2666 2668 267b 267e-267f 2692 2694-2697 2699 269b-269c 26a0 26a7 26aa 26b0-26b1 ' +
    '26bd-26be 26c4 26c8 26cf 26d1 26d3 26e9 26f0-26f5 26f7-26f8 26fa 2702 2708-2709 270f ' +
    '2712 2714 2716 271d 2721 2733-2734 2744 2747 2757 2763-2764 27a1 2934-2935 2b05-2b07 ' +
    '2b1b-2b1c 2b55 3030 303d 3297 3299 1f004 1f170-1f171 1f17e-1f17f 1f202 1f237 1f321 ' +
    '1f324-1f32c 1f336 1f37d 1f396-1f397 1f399-1f39b 1f39e-1f39f 1f3cd-1f3ce 1f3d4-1f3df ' +
    '1f3f3 1f3f5 1f3f7 1f43f 1f441 1f4fd 1f549-1f54a 1f56f-1f570 1f573 1f576-1f579 1f587 ' +
    '1f58a-1f58d 1f5a5 1f5a8 1f5b1-1f5b2 1f5bc 1f5c2-1f5c4 1f5d1-1f5d3 1f5dc-1f5de 1f5e1 ' +
    '1f5e3 1f5e8 1f5ef 1f5f3 1f5fa 1f6cb 1f6cd-1f6cf 1f6e0-1f6e5 1f6e9 1f6f0 1f6f3'
);
const PICTURES = anyOf(
  '23e9-23ec 23f0 23f3 25fd 2693 26a1 26ab 26c5 26ce 26d4 26ea 26fd 2705 2728 274c 274e ' +
    '2753-2755 2795-2797 27b0 27bf 2b50 1f0cf 1f18e 1f191-1f19a 1f201 1f21a 1f22f 1f232-1f236 ' +
    '1f238-1f23a 1f250-1f251 1f300-1f320 1f32d-1f335 1f337-1f37c 1f37e-1f384 1f386-1f393 ' +
    '1f3a0-1f3c1 1f3c5-1f3c6 1f3c8-1f3c9 1f3cf-1f3d3 1f3e0-1f3f0 1f3f4 1f3f8-1f43e 1f440 ' +
    '1f444-1f445 1f451-1f465 1f46a 1f46f 1f479-1f47b 1f47d-1f480 1f484 1f488-1f48e 1f490 ' +
    '1f492-1f4a9 1f4ab-1f4fc 1f4ff-1f53d 1f54b-1f54e 1f550-1f567 1f5a4 1f5fb-1f644 ' +
    '1f648-1f64a 1f680-1f6a2 1f6a4-1f6b3 1f6b7-1f6bf 1f6c1-1f6c5 1f6d0-1f6d2 1f6d5-1f6d7 ' +
    '1f6dc-1f6df 1f6eb-1f6ec 1f6f4-1f6fc 1f7e0-1f7eb 1f7f0 1f90d-1f90e 1f910-1f917 ' +
    '1f920-1f925 1f927-1f92f 1f93a 1f93f-1f945 1f947-1f976 1f978-1f9b4 1f9b7 1f9ba ' +
    '1f9bc-1f9cc 1f9d0 1f9de-1f9ff 1fa70-1fa7c 1fa80-1fa88 1fa90-1fabd 1fabf-1fac2 ' +
    '1face-1fadb 1fae0-1fae8'
);
/** People and hands, which may have a color. The second ones are signs otherwise. */
const HANDS = anyOf(
  '270a-270b 1f385 1f3c2-1f3c4 1f3c7 1f3ca 1f442-1f443 1f446-1f450 1f466-1f469 1f46b-1f46e ' +
    '1f470-1f478 1f47c 1f481-1f483 1f485-1f487 1f48f 1f491 1f4aa 1f57a 1f595-1f596 1f645-1f647 ' +
    '1f64b-1f64f 1f6a3 1f6b4-1f6b6 1f6c0 1f6cc 1f90c 1f90f 1f918-1f91f 1f926 1f930-1f939 ' +
    '1f93c-1f93e 1f977 1f9b5-1f9b6 1f9b8-1f9b9 1f9bb 1f9cd-1f9cf 1f9d1-1f9dd 1fac3-1fac5 ' +
    '1faf0-1faf8'
);
const HAND_SIGNS = anyOf('261d 26f9 270c-270d 1f3cb-1f3cc 1f574-1f575 1f590');

/** Two with a color each, never the same one: two of the same are one picture. */
const twoColors = (one: string, between: string, other: string): string =>
  oneOf(
    ...TONES.map((tone) => {
      const others = TONES.filter((another) => another !== tone).join(' ');
      return `${one}${anyOf(tone)}${between}${other}${anyOf(others)}`;
    })
  );

const [MAN, WOMAN, PERSON] = ['1f468', '1f469', '1f9d1'].map(anyOf);
const [BOY, GIRL, CHILD] = ['1f466', '1f467', '1f9d2'].map(anyOf);
const MAN_OR_WOMAN = oneOf(MAN, WOMAN);
const HEART = `${JOINED}\\u2764${PICTURE}?${JOINED}(?:${anyOf('1f48b')}${JOINED})?`;
const SHAKE = `${JOINED}${anyOf('1f91d')}${JOINED}`;
const OFFSPRING = `${JOINED}${oneOf(
  `${GIRL}(?:${JOINED}${oneOf(BOY, GIRL)})?`,
  `${BOY}(?:${JOINED}${BOY})?`
)}`;
const TOGETHER = [
  `${MAN}(?:${JOINED}${MAN_OR_WOMAN})?${OFFSPRING}`,
  `${WOMAN}(?:${JOINED}${WOMAN})?${OFFSPRING}`,
  `${PERSON}(?:${JOINED}${PERSON})?${JOINED}${CHILD}(?:${JOINED}${CHILD})?`,
  `${MAN}${HEART}${MAN}`,
  `${WOMAN}${HEART}${MAN_OR_WOMAN}`,
  `${MAN}${TONE}${HEART}${MAN}${TONE}`,
  `${WOMAN}${TONE}${HEART}${MAN_OR_WOMAN}${TONE}`,
  twoColors(PERSON, HEART, PERSON),
  `${PERSON}${SHAKE}${PERSON}`,
  `${PERSON}${TONE}${SHAKE}${PERSON}${TONE}`,
  twoColors(MAN, SHAKE, MAN),
  twoColors(WOMAN, SHAKE, MAN_OR_WOMAN),
  twoColors(anyOf('1faf1'), JOINED, anyOf('1faf2')),
];

const RIGHT = `${JOINED}\\u27a1${PICTURE}?`;
const GENDER = `${JOINED}[\\u2640\\u2642]${PICTURE}?`;
/** What someone does, has or uses. */
const WITH = `${JOINED}${oneOf(
  anyOf(
    '1f33e 1f373 1f37c 1f393 1f3a4 1f3a8 1f3eb 1f3ed 1f4bb-1f4bc 1f527 1f52c 1f680 1f692 1f9b0-1f9b3'
  ),
  `[\\u2695\\u2696\\u2708]${PICTURE}?`,
  `${anyOf('1f9af 1f9bc-1f9bd')}(?:${RIGHT})?`
)}`;
const PEOPLE = [
  `${oneOf(MAN, WOMAN, PERSON)}${TONE}?${WITH}`,
  `${PERSON}${TONE}?${JOINED}${anyOf('1f384')}`,
  `${anyOf('1f3c3 1f6b6 1f9ce')}${TONE}?${oneOf(`${GENDER}(?:${RIGHT})?`, RIGHT)}`,
  `${anyOf('26f9 1f3cb-1f3cc 1f575')}${oneOf(TONE, PICTURE)}?${GENDER}`,
  `${anyOf(
    '1f3c4 1f3ca 1f46e 1f470-1f471 1f473 1f477 1f481-1f482 1f486-1f487 1f645-1f647 1f64b ' +
      '1f64d-1f64e 1f6a3 1f6b4-1f6b5 1f926 1f935 1f937-1f939 1f93d-1f93e 1f9b8-1f9b9 1f9cd 1f9cf ' +
      '1f9d4 1f9d6-1f9dd'
  )}${TONE}?${GENDER}`,
  `${anyOf('1f46f 1f93c 1f9de-1f9df')}${GENDER}`,
];

/** Two others that make a third, such as a flag and a rainbow; `?` where one may ask to be a picture. */
const PAIRS = [
  '26d3? 1f4a5',
  '2764? 1f525',
  '2764? 1fa79',
  '1f344 1f7eb',
  '1f34b 1f7e9',
  '1f3f3? 26a7?',
  '1f3f3? 1f308',
  '1f3f4 2620?',
  '1f408 2b1b',
  '1f415 1f9ba',
  '1f426 2b1b',
  '1f426 1f525',
  '1f43b 2744?',
  '1f441? 1f5e8?',
  '1f62e 1f4a8',
  '1f635 1f4ab',
  '1f636 1f32b?',
  '1f642 2194-2195?',
].map((pair) =>
  pair
    .split(' ')
    .map((one) => (one.endsWith('?') ? `${anyOf(one.slice(0, -1))}${PICTURE}?` : anyOf(one)))
    .join(JOINED)
);

/** The letters of the flags of countries: the first one, and those that follow it. */
const COUNTRIES =
  'a:cdefgilmoqrstuwxz b:abdefghijlmnoqrstvwyz c:acdfghiklmnopruvwxyz d:egjkmoz e:aceghrstu ' +
  'f:ijkmor g:abdefghilmnpqrstuwy h:kmnrtu i:cdelmnoqrst j:emop k:eghimnprwyz l:abcikrstuvy ' +
  'm:acdefghklmnopqrstuvwxyz n:acefgilopruz o:m p:aefghklmnrstwy q:a r:eosuw ' +
  's:abcdeghijklmnorstvxyz t:acdfghjklmnortvwz u:agmnsyz v:aceginu w:fs x:k y:et z:amw';
const FLAGS = COUNTRIES.split(' ').map((letters) =>
  letters
    .split(':')
    .map((some) =>
      anyOf(Array.from(some, (letter) => (letter.charCodeAt(0) + 0x1f185).toString(16)).join(' '))
    )
    .join('')
);
/** Those of England, Scotland and Wales have their letters as marks. */
const REGIONS = ['e0065 e006e e0067', 'e0073 e0063 e0074', 'e0077 e006c e0073'].map((letters) =>
  `1f3f4 e0067 e0062 ${letters} e007f`.split(' ').map(anyOf).join('')
);

/** One emoji, also of several joined ones, as the source of a pattern. */
export const EMOJI_PATTERN = oneOf(
  `[0-9#*]${PICTURE}?\\u20e3`,
  ...FLAGS,
  ...REGIONS,
  ...TOGETHER,
  ...PEOPLE,
  ...PAIRS,
  `${HANDS}${TONE}?`,
  `${HAND_SIGNS}${oneOf(TONE, PICTURE)}?`,
  `${SIGNS}${PICTURE}?`,
  PICTURES
);
