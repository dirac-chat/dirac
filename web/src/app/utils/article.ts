/** Words whose sound does not go by their first letter: "a user", "an hour". */
const CONSONANT_SOUND = /^(uni(?!n|m)|us(e|u|a)|ut[ei]|ur[ie]|eu|ewe|one|once)/i;
const VOWEL_SOUND = /^(hour|hono|heir|honest)/i;
/** Letters whose names start with a vowel sound, for words spelled out. */
const SPELLED_VOWEL = /^[aefhilmnorsx]/i;

/** The article before `words`: "a sticker", "an order", "an RTC member". */
export const indefiniteArticle = (words: string): 'a' | 'an' => {
  const [first] = words.trim().split(/[\s_-]/);
  if (VOWEL_SOUND.test(first)) return 'an';
  if (CONSONANT_SOUND.test(first)) return 'a';
  if (/^[a-z]+$/i.test(first) && !/[aeiouy]/i.test(first)) {
    return SPELLED_VOWEL.test(first) ? 'an' : 'a';
  }
  return /^[aeiou]/i.test(first) ? 'an' : 'a';
};
