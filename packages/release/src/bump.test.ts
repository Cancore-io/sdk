import { bumpVersion, extractRationale, parseBumpLevel, parseConventionalBump, resolveBumpSignal } from './bump';
import type { BumpLevel } from './bump';

// Parity table: the same cases CAEF's scripts/agent-session/lib/ring-bump-signal.test.ts runs, so the rule
// cannot drift between the harness and the five Cancore repos. The only intended difference is the trailer
// name: `Release-Bump:` here, `Ring-Bump:` still accepted (CAN-3594 D5).
describe('parseBumpLevel: the trailer', () => {
  it.each<[string, string, BumpLevel]>([
    ['BUG-1641 keeps the trailer above a separate co-author paragraph',
      'fix: handle token (#268)\n\nWhy the change.\n\nRelease-Bump: patch\n\nCo-authored-by: Dev <dev@example.test>', 'patch'],
    ['BUG-1641 reads the final override above a generated squash footer',
      'fix: handle token (#267)\n\n* fix: earlier change\n\nRelease-Bump: major\nCo-Authored-By: Dev <dev@example.test>\n\n* fix: later change\n\nRelease-Bump: patch\n\n---------\n\nCo-authored-by: Dev <dev@example.test>', 'patch'],
    ['BUG-1641 accepts a compact trailer', 'fix: example\n\nRelease-Bump:minor', 'minor'],
    ['BUG-1641 uses the footer after a body example', 'fix: cleanup\n\nRelease-Bump: major\n\nRelease-Bump: patch', 'patch'],
    ['BUG-1641 keeps the final squash override above the generated footer',
      'fix: x (#5)\n\n* fix: earlier\n\nRelease-Bump: patch\n\n* fix: later\n\nRelease-Bump: major\n\n---------\n\nCo-authored-by: Dev <dev@example.test>', 'major'],
    ['BUG-1641 keeps the final squash override with no generated footer',
      'fix: x (#5)\n\n* fix: earlier\n\nRelease-Bump: patch\n\n* fix: later\n\nRelease-Bump: major', 'major'],
    ['BUG-1641 keeps a squashed message\'s own co-author paragraph apart from the generated footer',
      'fix: x (#5)\n\n* fix: earlier\n\nRelease-Bump: patch\n\n* fix: later\n\nRelease-Bump: major\n\nCo-authored-by: Dev <dev@example.test>', 'major'],
    ['BUG-1641 accepts folded trailer metadata', 'fix: x\n\nWhy.\n\nReviewed-by: Dev <dev@example.test>\n  on behalf of the team\nRelease-Bump: minor', 'minor'],
    ['BUG-1641 reads a whitespace-only line as a blank line', 'fix: x\n\nWhy.\n \t\nRelease-Bump: minor', 'minor'],
    ['BUG-1641 reads the trailer after two blank lines', 'fix: x\n\nBody.\n\n\nRelease-Bump: major\n', 'major'],
    ['BUG-1641 drops a separator only when an author-only footer follows it (RX-6)',
      'fix: x (#5)\n\n* fix: a\n\nBody.\n\n---------\n\nRelease-Bump: major', 'major'],
    ['BUG-1641 lets the last bump trailer of one block win (RX-7)',
      'fix: x\n\nWhy.\n\nRelease-Bump: patch\nRelease-Bump: major', 'major'],
    ['Release-Bump minor', 'fix(x): y\n\nbody text\n\nRelease-Bump: minor\n', 'minor'],
    ['Release-Bump, any case', 'fix(x): y\n\nRELEASE-BUMP: Major\n', 'major'],
    ['Release-Bump patch', 'fix(x): y\n\nrelease-bump: patch\n', 'patch'],
    ['Ring-Bump is still accepted (D5)', 'fix(x): y\n\nRing-Bump: minor\n', 'minor'],
  ])('%s', (_name, message, level) => {
    expect(parseBumpLevel(message)).toBe(level);
  });

  it.each([
    ['BUG-1641 ignores an example in the commit body', 'fix: cleanup\n\nRelease-Bump: major\n\nExample above.\n'],
    ['BUG-1641 ignores an indented example block', 'fix: example\n\n  example block:\nRelease-Bump: major'],
    ['BUG-1641 does not read a body example above an ordinary DCO sign-off',
      'fix: parser\n\nTrailer example:\n\nRelease-Bump: major\n\n---------\n\nSigned-off-by: Dev <dev@example.test>'],
    ['BUG-1641 does not treat a DCO sign-off as the GitHub co-author footer',
      'fix: parser (#12)\n\n* fix: parser\n\nRelease-Bump: major\n\n---------\n\nSigned-off-by: Dev <dev@example.test>'],
    ['BUG-1641 keeps the separator in a non-squash commit with co-authors',
      'fix: parser\n\nTrailer example:\n\nRelease-Bump: major\n\n---------\n\nCo-authored-by: Dev <dev@example.test>'],
    ['BUG-1641 ignores a body example before prose and a separate co-author',
      'fix: example\n\nRelease-Bump: major\n\nExample above.\n\nCo-authored-by: Dev <dev@example.test>'],
    ['BUG-1641 reads a bullet body without a PR suffix as one message',
      'fix: x\n\n* fix: bullet one\n\nRelease-Bump: major\n\n* fix: bullet two'],
    ['BUG-1641 reads a PR subject followed by prose as one message',
      'fix: x (#5)\n\nProse first.\n\n* fix: bullet\n\nRelease-Bump: major\n\n* fix: other'],
    ['BUG-1641 does not split a squashed message at a plain Markdown bullet',
      'fix: parser (#12)\n\n* fix: parser\n\nTrailer example:\n\nRelease-Bump: major\n\n* another list item\n\nExplanation.'],
    ['BUG-1641 ignores a body example before a conventional-looking bullet',
      'fix: parser (#12)\n\n* fix: parser\n\nTrailer example:\n\nRelease-Bump: major\n\n* feat: explain the example\n\nExplanation.'],
    ['BUG-1641 ignores the same example when GitHub adds its generated footer',
      'fix: parser (#12)\n\n* fix: parser\n\nTrailer example:\n\nRelease-Bump: major\n\n* chore: explain the example\n\n---------\n\nCo-authored-by: Dev <dev@example.test>'],
    ['BUG-1641 does not split a squashed message at a bullet that only looks like a subject',
      'fix: x (#5)\n\n* fix: a\n\nRelease-Bump: major\n\n* Note: the example above\n\nMore.'],
    ['BUG-1641 does not read a single squashed bullet list as several messages',
      'fix: x (#311)\n\n* item one\n\nRelease-Bump: major\n\n* item two'],
    ['BUG-1641 does not start a squashed message at an unbulleted conventional paragraph (RX-5)',
      'fix: x (#5)\n\n* fix: a\n\nRelease-Bump: major\n\nfix: the example above is prose\n\nMore.'],
    ['BUG-1641 does not read a trailer glued to the subject, as git does not (RX-7)', 'fix: x\nRelease-Bump: major'],
    ['BUG-1641 ignores a non-final override even when the next bullet has no release type (RX-4)',
      'fix: x (#5)\n\n* fix: a\n\nRelease-Bump: major\n\n* Accept compact Git bump trailers\n\nBody.'],
    ['no trailer', 'fix(x): y\n\nno trailer here\n'],
    ['an invalid level is rejected, not guessed', 'fix(x): y\n\nRelease-Bump: huge\n'],
    ['a look-alike key does not match', 'fix(x): y\n\nRelease-Bumpy: minor\n'],
  ])('null: %s', (_name, message) => {
    expect(parseBumpLevel(message)).toBeNull();
  });
});

describe('extractRationale', () => {
  it('BUG-1641 drops a compact bump trailer from the explanation', () => {
    expect(extractRationale('fix: x\n\nWhy.\n\nRelease-Bump:minor')).toBe('Why.');
  });

  it('keeps a bare URL at the end of the explanation', () => {
    expect(extractRationale('fix: cleanup\n\nSee the failing run:\nhttps://example.test/runs/1'))
      .toBe('See the failing run:\nhttps://example.test/runs/1');
  });
});

describe('parseConventionalBump', () => {
  it.each<[string, BumpLevel | null]>([
    ['feat!: drop the v1 order endpoint', 'major'],
    ['fix(orders)!: reject an empty memo', 'major'],
    ['feat(orders!): reject an empty memo', 'major'],
    ['chore: cleanup\n\nBREAKING CHANGE: manifest removed', 'major'],
    ['chore: cleanup\n\nBREAKING-CHANGE: manifest removed', 'major'],
    ['feat(skills): add release skill', 'minor'],
    ['✨ feat: emoji prefixed feature', 'minor'],
    ['fix(guard): handle detached head', 'patch'],
    ['docs: archive changelog', 'patch'],
    ['refactor: split the module', 'patch'],
    ['wip untyped commit', null],
    ['Merge pull request #1 from x/y', null],
  ])('%j -> %s', (message, level) => {
    expect(parseConventionalBump(message)).toBe(level);
  });
});

describe('BUG-1948 parseConventionalBump: BREAKING CHANGE counts in the footer only', () => {
  it.each<[string, string]>([
    ['a footer above a separate co-author paragraph',
      'fix: rename (#7)\n\nWhy.\n\nBREAKING CHANGE: `memo` is now `note`\n\nCo-authored-by: Dev <dev@example.test>'],
    ['a footer after another footer whose value runs on unindented (rule 10)',
      'fix: x\n\nWhy.\n\nRefs: #1 and the\nfollow-up ticket\nBREAKING CHANGE: gone'],
    ['a footer after a `Fixes #12` footer', 'fix: x\n\nWhy.\n\nFixes #12\nBREAKING CHANGE: gone'],
    ['a footer among other trailers', 'fix: x\n\nWhy.\n\nRefs: #12\nBREAKING CHANGE: gone\nSigned-off-by: Dev <dev@example.test>'],
    ['a footer whose value runs on over the next lines', 'fix: x\n\nWhy.\n\nBREAKING CHANGE: the memo field\nis now called note.'],
    ['the final squash footer above the generated co-author footer',
      'fix: x (#5)\n\n* fix: a\n\n* fix: b\n\nBREAKING CHANGE: gone\n\n---------\n\nCo-authored-by: Dev <dev@example.test>'],
  ])('%s: major', (_case, message) => {
    expect(parseConventionalBump(message)).toBe('major');
  });

  it.each<[string, string, BumpLevel | null]>([
    ['a quote in a body paragraph', 'docs: explain footers\n\nBREAKING CHANGE: none\n\nOnly the docs move.', 'patch'],
    ['a quote in the middle of a squash body',
      'fix: x (#5)\n\n* fix: a\n\nBREAKING CHANGE: example\n\n* fix: b\n\n---------\n\nCo-authored-by: Dev <dev@example.test>', 'patch'],
    ['a no-break space instead of a space after the colon', 'fix: x\n\nWhy.\n\nBREAKING CHANGE:\u00a0gone', 'patch'],
    ['an empty value with the text on the next line', 'test: footers\n\nBREAKING CHANGE:\nDetails follow.', 'patch'],
    ['a footer line after prose in the same paragraph', 'docs: x\n\nThe footer looks like:\nBREAKING CHANGE: desc', 'patch'],
    ['the subject alone', 'BREAKING CHANGE: not a footer', null],
    ['a feat with a quoted footer stays minor', 'feat: y\n\nBREAKING CHANGE: none\n\nMore text.', 'minor'],
  ])('%s: not major', (_case, message, level) => {
    expect(parseConventionalBump(message)).toBe(level);
  });

  it('resolveBumpSignal over the range no longer cuts a major from a quoted footer', () => {
    expect(resolveBumpSignal(['docs: footers\n\nBREAKING CHANGE: none\n\nOnly the docs move.', 'fix: y']).level).toBe('patch');
  });
});

describe('bumpVersion', () => {
  it.each([
    ['5.0.0', 'patch', '5.0.1'],
    ['5.0.0', 'minor', '5.1.0'],
    ['5.1.2', 'major', '6.0.0'],
    ['1.4.2', 'minor', '1.5.0'],
    ['1.4.2', 'patch', '1.4.3'],
  ] as const)('%s + %s = %s', (current, level, next) => {
    expect(bumpVersion(current, level)).toBe(next);
  });

  // @edge: a breaking change on 1.4.2 releases 2.0.0, never 2.4.2 or 2.4.0.
  it('major resets minor and patch', () => {
    expect(bumpVersion('1.4.2', 'major')).toBe('2.0.0');
    expect(bumpVersion('1.4.2', 'minor')).toBe('1.5.0');
  });

  it.each(['not-a-version', '1.4', 'v1.4.2', '1.4.2-dev.1'])('rejects %j rather than guessing', (bad) => {
    expect(() => bumpVersion(bad, 'patch')).toThrow(/invalid/i);
  });
});

describe('resolveBumpSignal', () => {
  it('a Release-Bump trailer beats the conventional commits, whatever their order', () => {
    const signal = resolveBumpSignal([
      'feat(a)!: breaking by subject',
      'fix(b): small\n\nWhy minor: new optional field.\n\nRelease-Bump: minor\n',
    ]);
    expect(signal).toEqual({ level: 'minor', rationale: 'Why minor: new optional field.', defaulted: false });
  });

  it('the highest trailer wins across commits', () => {
    const signal = resolveBumpSignal([
      'feat(a): x\n\nRelease-Bump: patch\n',
      'feat(a): y\n\nMajor shift.\n\nRelease-Bump: major\n',
      'feat(a): z\n\nRing-Bump: minor\n',
    ]);
    expect(signal).toMatchObject({ level: 'major', rationale: 'Major shift.', defaulted: false });
  });

  it('without a trailer the highest conventional commit decides: feat! > feat > fix', () => {
    expect(resolveBumpSignal(['fix: a', 'feat: b', 'feat(c)!: d']).level).toBe('major');
    expect(resolveBumpSignal(['fix: a', 'feat: b']).level).toBe('minor');
    expect(resolveBumpSignal(['fix: a', 'docs: b']).level).toBe('patch');
  });

  it('a BREAKING CHANGE footer on a non-feat commit makes it major', () => {
    expect(resolveBumpSignal(['fix(api): rename a field\n\nBREAKING CHANGE: `memo` is now `note`']).level).toBe('major');
  });

  it('nothing declared: patch, flagged as defaulted', () => {
    const signal = resolveBumpSignal(['wip a\n\nbody\n', 'wip b\n']);
    expect(signal.level).toBe('patch');
    expect(signal.defaulted).toBe(true);
    expect(signal.rationale).toMatch(/defaulted to PATCH/);
  });

  it('an empty range defaults to patch too', () => {
    expect(resolveBumpSignal([])).toMatchObject({ level: 'patch', defaulted: true });
  });
});

describe('resolveBumpSignal: rationale fallbacks', () => {
  it('a bare trailer says it carried no rationale', () => {
    expect(resolveBumpSignal(['fix: x\n\nRelease-Bump: minor\n']).rationale).toMatch(/no rationale/);
  });

  it('a bodiless conventional commit quotes its subject', () => {
    expect(resolveBumpSignal(['feat(api): add a field']).rationale).toBe('feat(api): add a field');
  });

  it('CRLF messages read the same as LF', () => {
    expect(resolveBumpSignal(['chore: x\r\n\r\nBREAKING CHANGE: gone\r\n']).level).toBe('major');
  });
});
