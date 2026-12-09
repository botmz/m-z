const financialTerms = new Map<string, string>([
  ["bullish", "صعودي"],
  ["bearish", "هبوطي"],
  ["long", "شراء"],
  ["short", "بيع"],
  ["support", "دعم"],
  ["resistance", "مقاومة"],
]);

const termPattern = new RegExp(
  `(?<![\\p{L}\\p{N}_-])(${[...financialTerms.keys()].join("|")})(?![\\p{L}\\p{N}_-])`,
  "giu",
);

export function applyFinancialGlossary(text: string): { text: string; applied: boolean } {
  let applied = false;
  const translated = text.replace(termPattern, term => {
    const translation = financialTerms.get(term.toLowerCase());
    if (!translation) return term;
    applied = true;
    return translation;
  });
  return { text: translated, applied };
}
