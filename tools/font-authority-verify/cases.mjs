export const TOLERANCE_PX = 0.01;

export const REQUIRED_COVERAGE = Object.freeze([
  'latin',
  'cjk',
  'kerning',
  'combining-mark',
  'empty-string',
  'lone-surrogate',
]);

export const COVERAGE_TAGS = Object.freeze([
  ...REQUIRED_COVERAGE,
  'liga-semantics',
  'no-cross-face-fallback',
]);

export function buildFixtureCases() {
  return [
    {
      id: 'latin-sentence',
      font: 'latin-cjk',
      coverage: ['latin', 'kerning'],
      text: 'Score 42: AV Test',
      kind: 'l1',
      fontSpec: {},
    },
    {
      id: 'latin-cjk-mixed',
      font: 'latin-cjk',
      coverage: ['latin', 'cjk'],
      text: 'HP 100 中文',
      kind: 'l1',
      fontSpec: {},
    },
    {
      id: 'cjk-run',
      font: 'latin-cjk',
      coverage: ['cjk'],
      text: '中文测试',
      kind: 'l1',
      fontSpec: {},
    },
    {
      id: 'kerning-pair',
      font: 'latin-cjk',
      coverage: ['kerning', 'latin'],
      text: 'AVATAR',
      kind: 'l1',
      fontSpec: {},
    },
    {
      id: 'empty-string',
      font: 'latin-cjk',
      coverage: ['empty-string'],
      text: '',
      kind: 'l1',
      fontSpec: {},
    },
    {
      id: 'combining-acute',
      font: 'latin-cjk',
      coverage: ['combining-mark'],
      text: 'e\u0301',
      kind: 'non-l1',
      expectedReasonCodes: ['combining-mark'],
      fontSpec: {},
    },
    {
      id: 'lone-high-surrogate',
      font: 'latin-cjk',
      coverage: ['lone-surrogate'],
      text: '\uD800',
      kind: 'non-l1',
      expectedReasonCodes: ['non-bmp-or-emoji-codepoint'],
      fontSpec: {},
    },
    {
      id: 'lone-low-surrogate',
      font: 'latin-cjk',
      coverage: ['lone-surrogate'],
      text: '\uDC00',
      kind: 'non-l1',
      expectedReasonCodes: ['non-bmp-or-emoji-codepoint'],
      fontSpec: {},
    },
    {
      id: 'liga-ffi',
      font: 'liga',
      coverage: ['liga-semantics'],
      text: 'ffi',
      kind: 'liga-semantics',
      expectedReasonCodes: ['gsub-ligature-sequence'],
      fontSpec: {},
    },
    {
      id: 'missing-glyph-single-face',
      font: 'latin-cjk',
      coverage: ['cjk', 'no-cross-face-fallback'],
      text: '漢',
      kind: 'no-cross-face-fallback',
      fontSpec: {},
    },
  ];
}

export function buildSystemCases() {
  return buildFixtureCases()
    .filter((c) => c.font === 'latin-cjk' && c.kind !== 'no-cross-face-fallback')
    .map((c) => ({
      ...c,
      coverage: c.coverage.filter((tag) => tag !== 'no-cross-face-fallback'),
      fontSpec: { ...(c.fontSpec || {}) },
    }));
}

export function assertUniqueCaseIds(cases) {
  if (!Array.isArray(cases)) throw new TypeError('cases must be an array');
  const seen = new Set();
  for (const c of cases) {
    if (!c || typeof c.id !== 'string' || c.id.length === 0) throw new Error('case missing non-empty id');
    if (seen.has(c.id)) throw new Error(`duplicate case id: ${c.id}`);
    seen.add(c.id);
  }
  return true;
}
