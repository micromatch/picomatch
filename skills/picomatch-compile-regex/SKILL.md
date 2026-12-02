---
name: picomatch-compile-regex
description: Compile picomatch globs to RegExp and inspect patterns with scan/parse. Use when building glob tooling, caching compiled regexes, or debugging how a pattern is interpreted.
---

# Compile and inspect picomatch patterns

Use these helpers when you need the RegExp itself, or when splitting a glob into base path vs pattern (for example walking a filesystem).

```js
const picomatch = require('picomatch');
```

## makeRe — glob string to RegExp

```js
const re = picomatch.makeRe('*.js');
//=> /^(?:(?!\.)(?=.)[^/]*?\.js)$/
re.test('a.js'); // true
```

`makeRe(input[, options[, returnOutput[, returnState]]])`:

- `returnOutput: true` — return the regex source string instead of a `RegExp`
- `returnState: true` — attach a `.state` property from the parser onto the returned regex

Fast-path parsing is used for common patterns starting with `.` or `*` unless `fastpaths: false`.

## parse + compileRe

`parse` always disables fast-paths and returns a state object (including `output` for the regex source). `compileRe` turns that state into a `RegExp`:

```js
const state = picomatch.parse('*.js');
const re = picomatch.compileRe(state);
//=> /^(?:(?!\.)(?=.)[^/]*?\.js)$/
```

`compileRe` respects `contains` (omit `^`/`$`) and wraps negated patterns as `^(?!…).*$`.

## toRegex

Build a `RegExp` from a source string (for example `state.output`). Uses `options.flags`, or `i` when `nocase` is set. On invalid source it returns `/$^/` unless `debug: true`, which rethrows.

```js
const { output } = picomatch.parse('*.js');
picomatch.toRegex(output);
```

## scan — split prefix, base, and glob

Useful for implementations that `chdir`/walk a `base` then match the remaining `glob`:

```js
picomatch.scan('!./foo/*.js');
// {
//   prefix: '!./',
//   input: '!./foo/*.js',
//   start: 3,
//   base: 'foo',
//   glob: '*.js',
//   isBrace: false,
//   isBracket: false,
//   isGlob: true,
//   isExtglob: false,
//   isGlobstar: false,
//   negated: true
// }
```

Scan-only options:

- `tokens: true` — include per-segment token objects
- `parts: true` — include segment strings (also enabled when `tokens` is true)

```js
picomatch.scan('!./foo/*.js', { tokens: true });
```

## Constants

`picomatch.constants` exposes shared character/regex constants used by the parser (for advanced tooling).

## Tips for tooling authors

1. Prefer `picomatch(glob)` for matching; use `makeRe` when you must share a `RegExp` with non-picomatch code.
2. Cache `makeRe` / matcher results per `(pattern, normalizedOptions)` key — compiling is the expensive part.
3. Cap pathological input with `maxLength` (default `65536`) and keep `maxExtglobRecursion` at `0` unless you intentionally allow nested quantified extglobs.
4. Set `strictBrackets: true` when invalid brace/bracket/paren balance should throw instead of producing a soft-fail regex.

## Related skills

- Everyday matching API: `picomatch-matching`
- Pattern syntax: `picomatch-glob-patterns`
