/** Closes a sentence with a period, unless its last word already ends with one ("via N.I.C."). */
export const closeSentence = (text: string) => (text.endsWith('.') ? text : `${text}.`);
