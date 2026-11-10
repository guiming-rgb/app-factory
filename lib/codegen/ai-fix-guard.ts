/**
 * AI 修代码的保护：模型只能看到完整的文件，返回的整份内容要像样才覆盖。
 * 以前只给模型看文件前几千字，却拿它返回的内容整份覆盖原文件，后半截会被静默删掉。
 */

/** 超过这个长度的文件不交给 AI 改 */
export const AI_FIX_MAX_CHARS = 24_000;

/** 文件能不能完整地交给 AI */
export function fitsForAiFix(source: string): boolean {
  return source.length <= AI_FIX_MAX_CHARS;
}

/**
 * AI 返回的整份文件是否可信：空的不要；比原文件少了四成以上且超过 1000 字，
 * 多半是只写了一部分，不采用。修报错通常只动几行
 */
export function isPlausibleRewrite(original: string, rewritten: string): boolean {
  if (rewritten.trim().length === 0) return false;
  const lost = original.length - rewritten.length;
  return lost <= Math.max(1000, original.length * 0.4);
}
