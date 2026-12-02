---
name: picomatch-glob-patterns
description: Write correct picomatch glob patterns. Use when choosing wildcards, globstars, extglobs, braces, POSIX classes, or negation, or when matching differs from Bash or minimatch.
---

# Write picomatch glob patterns

Patterns follow Bash-style globs as documented in the picomatch README. Accuracy is preferred over clever patterns.

## Basic wildcards

| Token | Meaning |
| --- | --- |
| `*` | Any chars except path separators; does **not** match leading dots unless `dot: true` |
| `?` | Exactly one non-separator char (not a leading dot) |
| `**` | Zero or more chars **including** separators, but only when `**` is the entire path segment |
| `[abc]` | One character from the set |

Important `**` rules (same as Bash segment rules):

- `foo**/bar` ≡ `foo*/bar`
- `foo/a**b/bar` ≡ `foo/a*b/bar`
- `foo/***/bar` ≡ `foo/*/bar` (more than two stars in a segment → one star)
- `**.js` is **not** a cross-directory globstar; adjacent to other characters, `**` behaves like a single `*`

Unlike Bash, picomatch does **not** match nested directories with a lone `*`. Use `**` for nesting: `**/*.js`, not `*.js`, when you need `src/utils/index.js`.

## Negation

A leading `!` negates the pattern (disable with `nonegate: true`):

```js
const pm = require('picomatch');
pm.scan('!./foo/*.js');
// { prefix: '!./', base: 'foo', glob: '*.js', negated: true, isGlob: true, ... }
```

For exclude lists while matching positives, prefer the `ignore` option on the matcher rather than only negated patterns.

## Extglobs

| Pattern | Meaning |
| --- | --- |
| `@(pattern)` | Exactly one of `pattern` |
| `*(pattern)` | Zero or more of `pattern` |
| `+(pattern)` | One or more of `pattern` |
| `?(pattern)` | Zero or one of `pattern` |
| `!(pattern)` | Anything except `pattern` |

```js
const pm = require('picomatch');
pm.isMatch('azzz', 'a*(z)');  // true
pm.isMatch('a', 'a+(z)');     // false
pm.isMatch('az', 'a+(z)');    // true
```

Risky nested/quantified extglobs (for example `+(a|aa)`) are treated as **literals** by default (`maxExtglobRecursion` defaults to `0`). Raise the limit only when you need them:

```js
pm.isMatch('aaa', '+(+(a))', { maxExtglobRecursion: 1 }); // true
```

Set `maxExtglobRecursion: false` to disable the safeguard. Picomatch also refuses Bash’s greedy “backtrack into `!(foo)*`” behavior for `foo` / `foobar`.

## Braces

Supports `{a,b}` and ranges like `{1..3}` / `{a..c}`. Disable with `nobrace: true`. For zero-padded or custom ranges, pass `expandRange`:

```js
const fill = require('fill-range');
const re = pm.makeRe('foo/{01..25}/bar', {
  expandRange(a, b) {
    return `(${fill(a, b, { toRegex: true })})`;
  }
});
```

## POSIX bracket classes

Off by default. Enable with `{ posix: true }`:

```js
pm.makeRe('[[:word:]]+', { posix: true });
```

Supported classes include `alnum`, `alpha`, `ascii`, `blank`, `cntrl`, `digit`, `graph`, `lower`, `print`, `punct`, `space`, `upper`, `word`, `xdigit`.

## Escaping literals

Escape special characters with `\` or quotes when you need a literal `*`, `?`, `[`, etc. `keepQuotes` retains quotes in the generated regex; `unescape` strips preceding backslashes from the pattern.

## Practical examples

```js
// TypeScript sources under src, any depth
'src/**/*.ts'

// Same, but not declaration files — use ignore:
picomatch('src/**/*.ts', { ignore: '**/*.d.ts' })

// Dotfiles
picomatch('.*', { dot: true })

// Extension alternatives
'*.{js,mjs,cjs}'

// Everything except node_modules trees when combined with ignore
picomatch('**/*', { ignore: '**/node_modules/**' })
```

## Related skills

- Creating matchers and options: `picomatch-matching`
- Compiling to RegExp / scanning patterns: `picomatch-compile-regex`
