/** Measures text length in "tokens". */
export type LengthFunction = (text: string) => number;

/**
 * Rough token estimate (~4 characters per token for Latin-script text). Good enough
 * for chunk sizing; pass a real tokenizer as `lengthFunction` for exact budgets.
 */
export const approxTokenLength: LengthFunction = (text) => Math.ceil(text.length / 4);
