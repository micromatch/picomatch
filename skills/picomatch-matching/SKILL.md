---
name: picomatch-matching
description: Match strings and file paths with picomatch. Use when creating matchers, filtering paths, applying ignore patterns, or choosing between picomatch() and picomatch.isMatch in Node.js.
---

# Match paths with picomatch

Picomatch is a dependency-free Node.js (`>=12`) glob matcher. Install with `npm install --save picomatch`. Homepage: https://github.com/micromatch/picomatch

## Prefer a reusable matcher

`picomatch(glob[, options])` returns a function. Build it once and call it many times (for example while watching files):

```js
const picomatch = require('picomatch');
const isMatch = picomatch('*.js');

isMatch('a.js');    // true
isMatch('a.md');    // false
isMatch('a/b.js');  // false — `*` does not cross `/`
```

Pass an array of globs; the first matching pattern wins:

```js
const isMatch = picomatch(['*.md', '*.txt']);
```

For a one-off check, use `picomatch.isMatch(string, patterns[, options])`:

```js
picomatch.isMatch('a.a', ['b.*', '*.a']); // true
```

## Matcher return value

Call the matcher with a second `true` argument to get a result object instead of a boolean:

```js
const isMatch = picomatch('*.js');
isMatch('a.js', true);
// { glob, state, regex, posix, input, output, match, isMatch }
```

## Common options

| Option | Default | Effect |
| --- | --- | --- |
| `dot` | `false` | Match dotfiles (`.gitignore`, `.env`) without writing a leading `.` in the pattern |
| `nocase` | `false` | Case-insensitive match (overridden by `flags`) |
| `basename` / `matchBase` | `false` | Patterns without `/` also match against the basename of a longer path |
| `ignore` | — | Glob(s) to exclude after a positive match |
| `windows` | OS auto | Also treat `\` as a path separator. Main entry defaults from `os.platform()`; `picomatch/posix` defaults to POSIX only |
| `contains` | — | Allow the glob to match any substring, not the whole string |
| `strictSlashes` | — | When `true`, a single `*` does not match a trailing slash |
| `noglobstar` | `false` | Disable `**` matching across directories |
| `nonegate` | `false` | Disable leading `!` negation |
| `noextglob` | `false` | Disable `@(…)`, `*(…)`, `+(…)`, `?(…)`, `!(…)` |

Example with ignore and basename matching:

```js
const isMatch = picomatch('*.js', {
  ignore: ['**/fixture/**', '**/*.test.js']
});

picomatch.matchBase('foo/bar.js', '*.js'); // true
```

Callbacks: `onMatch`, `onIgnore`, and `onResult` receive `{ glob, regex, input, output }` (and related fields) as matches are evaluated.

## POSIX entry

In environments without Node OS detection, or when you always want POSIX separators:

```js
const picomatch = require('picomatch/posix');
const isMatch = picomatch('a/*');
isMatch('a\\b'); // false
isMatch('a/b');  // true

// Still opt into Windows separators when needed:
picomatch('a/*', { windows: true })('a\\b'); // true
```

## Related skills

- Writing `*`, `**`, extglobs, braces, and negation: `picomatch-glob-patterns`
- `scan`, `parse`, `makeRe` for tooling: `picomatch-compile-regex`
