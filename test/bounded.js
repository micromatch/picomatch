'use strict';

const assert = require('assert');
const { spawnSync } = require('child_process');
const picomatch = require('..');
const { makeRe, isMatch } = picomatch;

// Runs `makeRe(glob).test(input)` in a child process, so that a regex that backtracks
// without bound shows up as a timeout instead of hanging the suite.
const finishes = (glob, input, options = {}) => {
  const script = 'const pm = require(process.argv[1]);'
    + 'const [glob, input, options] = JSON.parse(process.argv[2]);'
    + 'process.stdout.write(String(pm.makeRe(glob, options).test(input)));';
  const child = spawnSync(process.execPath, ['-e', script, require.resolve('..'), JSON.stringify([glob, input, options])], {
    timeout: 5000,
    encoding: 'utf8'
  });
  return { timedOut: Boolean(child.error), output: child.stdout };
};

describe('bounded backtracking', function() {
  // Many of these start child processes with deadlines of their own.
  this.timeout(60000);

  describe('regexes that cannot backtrack badly', () => {
    it('should return a plain RegExp', () => {
      for (const glob of ['*.js', '**/*.js', 'src/**/*.{ts,tsx}', '!(*.test).js', '!(a|b)', 'a/b/c']) {
        const regex = makeRe(glob);
        assert.strictEqual(Object.getPrototypeOf(regex), RegExp.prototype, glob);
        assert.strictEqual(regex.test, RegExp.prototype.test, glob);
        assert.strictEqual(regex.exec, RegExp.prototype.exec, glob);
        assert.deepStrictEqual(Object.getOwnPropertyNames(regex), ['lastIndex'], glob);
      }
    });
  });

  describe('regexes that can', () => {
    const risky = [
      ['+(*a)', 'a'.repeat(40) + '/'],
      ['*(*a)', 'a'.repeat(40) + '/'],
      ['+(a|*a)', 'a'.repeat(40) + '/'],
      ['+(!(a))', 'b'.repeat(40) + '/'],
      ['@(*a)+', 'a'.repeat(40) + '/'],
      ['{*a,b}+', 'a'.repeat(40) + '/'],
      ['*a*a*a*a*b', 'a'.repeat(400) + '/'],
      ['**/+(*.)+(spec|test).+(ts|js)?(x)', '.a'.repeat(40) + '/'],
      ['@(+(*a)c|*b)', 'a'.repeat(40) + '/'],
      // The slow part is inside a lookahead.
      ['!(+(*a))', 'a'.repeat(40) + '//'],
      ['!(+(a|*a))', 'a'.repeat(40) + '//']
    ];

    it('should finish on inputs that almost match', () => {
      for (const [glob, input] of risky) {
        const result = finishes(glob, input);
        assert(!result.timedOut, `${glob} did not finish`);
        assert.strictEqual(result.output, 'false', glob);
      }
    });

    it('should finish with the nocase option', () => {
      const result = finishes('+(*A)', 'a'.repeat(40) + '/', { nocase: true });
      assert(!result.timedOut);
      assert.strictEqual(result.output, 'false');
    });

    it('should compile and answer a glob too large to classify', () => {
      // Classifying is capped: past the cap the regex is treated as one that can backtrack.
      const result = finishes('*a'.repeat(300), 'a'.repeat(500) + '//');
      assert(!result.timedOut, 'a glob of 300 stars did not finish');
      assert.strictEqual(result.output, 'false');
      assert(isMatch('a'.repeat(500), '*a'.repeat(300)));
    });

    it('should finish on a chain of optional groups, which has no loop', () => {
      // No loop, so the regex is linear, and still a prefix has about 2 to the 52nd readings.
      const glob = '?(a)'.repeat(55);
      const result = finishes(glob, 'a'.repeat(144));
      assert(!result.timedOut, 'a chain of 55 optional groups did not finish');
      assert.strictEqual(result.output, 'false');
      assert(isMatch('a'.repeat(55), glob));
      assert(!isMatch('a'.repeat(56), glob));
      // A short chain has few readings and stays a plain RegExp.
      assert.strictEqual(makeRe('?(a)?(a)?(a)').test, RegExp.prototype.test);
    });

    it('should keep the source, flags and prototype of the regex', () => {
      for (const [glob] of risky) {
        const regex = makeRe(glob);
        const plain = new RegExp(regex.source, regex.flags);
        assert.strictEqual(Object.getPrototypeOf(regex), RegExp.prototype, glob);
        assert.deepStrictEqual(regex, plain, glob);
        assert.strictEqual(String(regex), String(plain), glob);
        assert.strictEqual(makeRe(glob, { nocase: true }).flags, 'i', glob);
      }
    });

    it('should give the same answers as the regex alone', () => {
      // Short inputs only: the regex alone is what backtracks on long ones.
      const inputs = ['', 'a', 'b', 'aa', 'ab', 'ba', 'aaa', 'aab', 'a/a', 'a/', '/a', '.a', 'a.a', 'x.spec.ts',
        'src/x.spec.ts', 'a.b.test.jsx', 'x.spec.tsz', 'aaaaaaab', 'abababab', 'a!', 'a\n'];
      for (const [glob] of risky) {
        for (const options of [{}, { dot: true }, { nocase: true }]) {
          const regex = makeRe(glob, options);
          const plain = new RegExp(regex.source, regex.flags);
          for (const input of inputs) {
            assert.strictEqual(regex.test(input), plain.test(input), `${glob} ${JSON.stringify(options)} on ${JSON.stringify(input)}`);
          }
        }
      }
    });

    it('should keep capture groups', () => {
      const regex = makeRe('(*a)+');
      const plain = new RegExp(regex.source, regex.flags);
      assert.deepStrictEqual(Array.from(regex.exec('xa')), Array.from(plain.exec('xa')));
      assert.strictEqual(regex.exec('xb'), null);
      assert.deepStrictEqual('xa'.match(regex).slice(), 'xa'.match(plain).slice());
      assert.strictEqual('xa'.replace(regex, '[$1]'), 'xa'.replace(plain, '[$1]'));
    });

    it('should match through the main API', () => {
      assert(isMatch('aaa', '+(*a)'));
      assert(!isMatch('aab', '+(*a)'));
      assert(picomatch('**/+(*.)+(spec|test).+(ts|js)?(x)')('src/app/auth.spec.ts'));
      assert(!picomatch('**/+(*.)+(spec|test).+(ts|js)?(x)')('src/app/auth.ts'));
    });
  });

  describe('lookaheads', () => {
    it('should classify what is inside them', () => {
      const { classify } = require('../lib/bounded/backtracking');
      const expected = [
        ['^(?=.)(?!\\.)[^/]*?$', 'linear', 0],
        ['^(?!(?:a+)+$)[^/]*?$', 'exponential', Infinity],
        ['^(?!(?!(?:a+)+$)b)c$', 'exponential', Infinity],
        // A body is never asked for its other matches, so a loop that can already accept is safe,
        ['^(?!(?:a*)*)c$', 'linear', 0],
        // unless each turn of it tries another loop that fails.
        ['^(?=(?:a(?:a*b)?)*)c$', 'polynomial', 1],
        // Come to once for each turn of the loop before it.
        ['^[^/]*?(?!a*b)c$', 'polynomial', 1]
      ];
      for (const [source, kind, degree] of expected) {
        const found = classify(source);
        assert.strictEqual(found.kind, kind, source);
        if (kind === 'polynomial') assert.strictEqual(found.degree, degree, source);
      }
    });

    it('should count the readings of what is inside them', () => {
      const { classify } = require('../lib/bounded/backtracking');
      assert(classify('^(?!' + '(?:a)?'.repeat(55) + '$)b$').readings > 16);
    });

    it('should leave ordinary negated globs a plain RegExp', () => {
      for (const glob of ['!(foo)', '!(*.test)', '!(*.min).js', '**/!(a|b)/*.js']) {
        assert.strictEqual(makeRe(glob).test, RegExp.prototype.test, glob);
      }
    });
  });

  describe('the contains option', () => {
    const contains = glob => makeRe(glob, { contains: true });

    it('should count every start the regex is tried from', () => {
      const { regexLengthLimit } = require('../lib/bounded/backtracking');
      const limit = regex => regexLengthLimit(regex.source, regex.flags);
      for (const glob of ['*a', '*.js', '*/*.js']) {
        assert.strictEqual(limit(makeRe(glob)), Infinity, glob);
        assert.strictEqual(limit(contains(glob)), 1000, glob);
      }
      assert.strictEqual(limit(makeRe('*a*b')), 1000);
      assert.strictEqual(limit(contains('*a*b')), 99);
      assert.strictEqual(limit(contains('+(*a)b')), 0);
    });

    it('should leave a glob without a loop to fail in a plain RegExp', () => {
      for (const glob of ['abc', 'a?c', 'a/b', '{ab,cd}', 'a'.repeat(40)]) {
        assert.strictEqual(contains(glob).test, RegExp.prototype.test, glob);
      }
    });

    it('should finish on a near miss in every method', () => {
      const script = 'const re = require(process.argv[1]).makeRe(process.argv[2], { contains: true }), s = "b".repeat(300000);'
        + 'process.stdout.write(JSON.stringify([re.test(s), re.exec(s), s.match(re), s.search(re), s.replace(re, "") === s, re.exec(s + "a.jsc") !== null]));';
      for (const glob of ['*a', '*.js', '*a*c']) {
        const child = spawnSync(process.execPath, ['-e', script, require.resolve('..'), glob], { timeout: 10000, encoding: 'utf8' });
        assert(!child.error, `${glob} did not finish`);
        assert.strictEqual(child.stdout, '[false,null,null,-1,true,true]', glob);
      }
    });

    it('should give the match of the regex on both sides of the limit', () => {
      for (const glob of ['*a', '*.js', '*/*.js', '*a*b', 'a*']) {
        const regex = contains(glob);
        const plain = new RegExp(regex.source, regex.flags);
        for (const n of [0, 1, 60, 99, 100, 999, 1001, 1500]) {
          for (const end of ['', 'a', 'a.js', '/x.js', '\na']) {
            const name = 'b'.repeat(n) + end;
            const [mine, theirs] = [regex.exec(name), plain.exec(name)];
            assert.deepStrictEqual(mine && [mine.index].concat(Array.from(mine)), theirs && [theirs.index].concat(Array.from(theirs)), `${glob} on ${n} letters and ${end}`);
            assert.strictEqual(regex.test(name), theirs !== null);
          }
        }
      }
    });
  });

  describe('names that match', () => {
    const strings = (alphabet, max) => {
      let all = [''];
      for (let length = 0, level = ['']; length < max; length++) {
        level = [].concat(...level.map(s => alphabet.map(c => s + c)));
        all = all.concat(level);
      }
      return all;
    };
    const shape = m => m && { all: Array.from(m), index: m.index, input: m.input, groups: m.groups && Object.assign({}, m.groups) };

    it('should finish in every method', () => {
      // The regex alone takes exponential time before it comes to the match.
      const script = 'const pm = require(process.argv[1]);'
        + 'const glob = process.argv[2], s = "a".repeat(4000) + "b", re = pm.makeRe(glob);'
        + 'process.stdout.write(JSON.stringify([re.test(s), re.exec(s)[0] === s, s.match(re)[0] === s, s.search(re), s.replace(re, ""), pm.isMatch(s, glob), pm(glob)(s)]));';
      for (const glob of ['!(+(*a))', '!(+(a|*a))', '@(+(*a)c|*b)', '{+(*a)c,*b}']) {
        const child = spawnSync(process.execPath, ['-e', script, require.resolve('..'), glob], { timeout: 5000, encoding: 'utf8' });
        assert(!child.error, `${glob} did not finish`);
        assert.strictEqual(child.stdout, '[true,true,true,0,"",true,true]', glob);
      }
    });

    it('should give the match of the regex alone, groups included', () => {
      const names = strings(['a', 'b', 'c', '/', '.'], 5);
      let matched = 0;
      for (const glob of ['@(+(*a)c|*b)', '{+(*a)c,*b}', '!(+(*a))', '+(*a)', '*(a|*b)c', '+(!(a))', '*(*a)@(b|c)', '**/+(*.)+(a|b)?(c)']) {
        // A negated extglob has no valid source with the capture option.
        const capture = !glob.includes('!');
        for (const options of [{}, { contains: true }, { capture }, { capture, contains: true }, { capture, nocase: true }]) {
          const regex = makeRe(glob, options);
          const plain = new RegExp(regex.source, regex.flags);
          // A search that ends in a loop stops at its first match, so some of these are plain.
          if (!options.contains) assert.notStrictEqual(regex.exec, RegExp.prototype.exec, glob);
          for (const name of names) {
            const expected = plain.exec(name);
            assert.deepStrictEqual(shape(regex.exec(name)), shape(expected), `${glob} ${JSON.stringify(options)} on ${JSON.stringify(name)}`);
            if (expected) matched++;
          }
        }
      }
      assert(matched > 1000, `only ${matched} matches`);
    });

    it('should try things in the order of the engine', () => {
      const { matcher } = require('../lib/bounded/groups');
      // Lazy loops, groups reset by each turn, loops whose body can be empty, lookaheads that
      // capture, lookaheads come to more than once, and starts past the first.
      const sources = ['(a*)*b', '(a*?)*b', '(?:(a)|(b)|c)*', '(a?)+?b', '(a|ab)(c|bcd)(d*)', '((a*)*)*b', '(a{0,2})*b',
        '(?:(a*)(b*))*c', '(?:(?=(a))a|b)+', '^(?:(a+)b|a*)$', '(z)((a+)?(b+)?(c))*', '(?<first>a)|(?<second>b)', '(a*)+$',
        '(?:(a)|b)*?c', '(?:(?=a*b)a)*b', '(?:(?=(a*)b)a)*b', '(?:(?!a*c)[ab])*', '(?:(?!(?=a*b)a*bc)a)*', '(a*?)(a+?)?$'];
      const names = strings(['a', 'b', 'c', 'A', 'z'], 5);
      for (const source of sources) {
        for (const flags of ['', 'i']) {
          const plain = new RegExp(source, flags);
          const match = matcher(source, flags);
          assert(match, source);
          for (const name of names) {
            assert.deepStrictEqual(shape(match(name)), shape(plain.exec(name)), `/${source}/${flags} on ${JSON.stringify(name)}`);
          }
        }
      }
    });

    it('should take steps in proportion to the name', () => {
      const script = 'const { matcher } = require(process.argv[1]);'
        + 'process.stdout.write(JSON.stringify(JSON.parse(process.argv[2]).map(source => {'
        + 'const match = matcher(source, "");'
        + 'return [500, 1000, 2000].map(n => { match("a".repeat(n) + "b"); return match.steps(); }); })));';
      const sources = ['^(?:((?:[^/]*?a)+)c|([^/]*?)b)$', '^(?:(?!(?:(?:a|[^/]*?a)+)$)([^/]*?))$', '^((a*)*)*b$', '^(?:(?=a*b)a)*b$', '^(?:(?!a*c)a)*b$'];
      const child = spawnSync(process.execPath, ['-e', script, require.resolve('../lib/bounded/groups'), JSON.stringify(sources)], { timeout: 10000, encoding: 'utf8' });
      assert(!child.error, 'did not finish');
      const all = JSON.parse(child.stdout);
      assert.strictEqual(all.length, sources.length);
      all.forEach((steps, i) => {
        assert(steps[0] > 500, `${sources[i]}: ${steps.join(', ')} steps`);
        assert(steps[2] < steps[0] * 6, `${sources[i]}: ${steps.join(', ')} steps`);
      });
    });

    it('should have a near miss answered by the DFA', () => {
      const regex = makeRe('@(+(*a)c|*b)');
      assert.strictEqual(regex.states(), 0);
      // Long enough that the regex may not answer it, short enough that it could.
      assert.strictEqual(regex.exec('a'.repeat(20) + '/'), null);
      assert(regex.states() > 1);
    });
  });

  describe('names the regex may answer', () => {
    const bounds = () => require('../lib/bounded/work');
    const tree = source => require('../lib/bounded/regex-reader').read(source);

    // The characters a backtracking engine compares, counted by one that keeps nothing.
    const compared = (root, text, lazy) => {
      const { has } = require('../lib/bounded/charset');
      let steps = 0;
      const run = (t, i, then) => {
        switch (t.type) {
          case 'chars': steps++; return i < text.length && has(t.set, text.charCodeAt(i)) && then(i + 1);
          case 'start': return i === 0 && then(i);
          case 'end': return i === text.length && then(i);
          case 'look': return run(t.node, i, () => true) !== t.negative && then(i);
          case 'alt': return t.items.some(item => run(item, i, then));
          case 'seq': {
            const from = (n, at) => (n === t.items.length ? then(at) : run(t.items[n], at, next => from(n + 1, next)));
            return from(0, i);
          }
          case 'repeat': {
            const loop = (count, at) => {
              const more = () => count < t.max && run(t.node, at, next => (next !== at || count < t.min) && loop(count + 1, next));
              return count < t.min ? more() : lazy ? then(at) || more() : more() || then(at);
            };
            return loop(0, i);
          }
          default: return then(i);
        }
      };
      for (let i = 0; i <= text.length; i++) if (run(root, i, () => true)) break;
      return steps;
    };

    it('should be bounded by no less than the work they take', () => {
      const { workBound, WORK_MAX } = bounds();
      const parts = ['a', '[ab]+', 'b*', 'a?', '(?:a+)+', '(?:a|a)+', '(?:a+b?)*', '(?:a|ab)(?:b|bb)?', '(?:a?b?){3}', '(?!a+b)', '(?!(?:a+)+$)', '(?=(?!a+b)[ab]+b)', '(?:(?!a+b)[ab])+',
        '(?=a+$)', '(?!a*$)', '(?:(?=b)[ab]|a)*', '(?:(?!b)a?){4}', '(?=a|b)'];
      let names = [''];
      for (let length = 0, level = ['']; length < 6; length++) {
        level = [].concat(...level.map(s => ['a', 'b'].map(c => s + c)));
        names = names.concat(level);
      }
      let checked = 0;
      let closest = 0;
      for (const p of parts) {
        for (const q of parts) {
          for (const source of [p + q, `^${p}${q}`, `^${p}${q}$`]) {
            const root = tree(source);
            const bound = workBound(root);
            for (const name of names) {
              const most = bound.of(name);
              if (most === Infinity) continue;
              assert(most <= WORK_MAX, source);
              for (const lazy of [false, true]) {
                const steps = compared(root, name, lazy);
                assert(steps <= most, `/${source}/ on ${name}: ${steps} steps, bound ${most}`);
                closest = Math.max(closest, steps / most);
                checked++;
              }
            }
          }
        }
      }
      assert(checked > 50000, `only ${checked} checked`);
      assert(closest > 0.4, `the bound is far above every case: ${closest}`);
    });

    it('should leave the DFA unused on an ordinary name', () => {
      const regex = makeRe('**/+(*.)+(spec|test).+(ts|js)?(x)');
      for (const name of ['src/app/auth.spec.ts', 'packages/core/src/lib/some.service.spec.tsx', 'x.test.js']) {
        assert.deepStrictEqual(Array.from(regex.exec(name)), [name]);
      }
      assert.strictEqual(regex.exec('src/app/auth.ts'), null);
      assert.strictEqual(regex.states(), 0);
      assert(regex.rows() > 1);
    });

    it('should not be the ones with many readings', () => {
      const { workBound } = bounds();
      for (const glob of ['@(+(*a)c|*b)', '!(+(*a))', '+(a|*a)']) {
        const bound = workBound(tree(makeRe(glob).source));
        assert(bound.of('ab') < Infinity, glob);
        assert.strictEqual(bound.of('a'.repeat(5000)), Infinity, glob);
        assert(bound.made() < 40, `${glob}: ${bound.made()} rows`);
      }
      // Each part of this one alone is under the limit.
      assert.strictEqual(workBound(tree(makeRe('!(+(*a))').source)).of('aaaaaaaa'), Infinity);
    });

    it('should not be looked for in a regex that is not followed', () => {
      const { workBound } = bounds();
      // Loops whose body can be empty, then too many sets.
      for (const source of ['^(?:a*)*$', '^(?:(?!a)b?)+$', '^(?!(?:a*)*$)b$', `^${'[ab]'.repeat(900)}$`]) {
        assert.strictEqual(workBound(tree(source)), null, source);
      }
    });

    it('should not make the table of rows grow without end', () => {
      const { workBound, ROWS_MAX } = bounds();
      const bound = workBound(tree(makeRe('*a*b*c*.*a*b*c*.+(*a)').source));
      let r = 1;
      for (let i = 0; i < 20000; i++) {
        let name = '';
        for (let j = 0; j < 30; j++) {
          r = (Math.imul(r, 1664525) + 1013904223) >>> 0;
          name += 'abc.'[r >>> 30];
        }
        bound.of(name);
        assert(bound.rows() <= ROWS_MAX, `${bound.rows()} rows`);
      }
      assert(bound.restarts() > 0);
      // Rows are paid for by the length of the names.
      assert(bound.made() < 2 * ROWS_MAX + 20000 * 30 / 32, `${bound.made()} rows were made`);
      for (let i = 0; i < 100; i++) bound.of('b');
      assert(bound.of('b') < Infinity);
    });
  });

  describe('what one regex may cost besides time', () => {
    // Runs a script in a child process with this module's path as its first argument.
    const child = (script, nodeOptions = []) => spawnSync(process.execPath, [...nodeOptions, '-e', script, require.resolve('..')], {
      timeout: 20000,
      encoding: 'utf8'
    });

    it('should answer a glob of thousands of characters', () => {
      for (const n of [9000, 30000]) {
        const isLong = picomatch('a'.repeat(n) + '*b*c*');
        assert.strictEqual(isLong('a'.repeat(n) + 'bxx'), false);
        assert.strictEqual(isLong('a'.repeat(n) + 'bxc'), true);
      }
    });

    it('should finish on slow parts that a separator keeps apart', () => {
      const part = 'a'.repeat(331);
      for (const [glob, input] of [
        ['*a*a/*a*a/*a*a', `${part}/${part}/${part}!`],
        ['*(a)*(a)c*(b)*(b)c*(a)*(a)', `${part}c${'b'.repeat(331)}c${part}!`],
        // Short enough for a cubic regex, which this is not.
        ['*(a)*(a)*(a)*(a)c*(b)*(b)*(b)*(b)c*(a)*(a)*(a)*(a)', `${'a'.repeat(31)}c${'b'.repeat(31)}c${'a'.repeat(31)}!`]
      ]) {
        assert.deepStrictEqual(finishes(glob, input), { timedOut: false, output: 'false' }, glob);
      }
    });

    it('should compile a glob with a bracket that matches nothing', () => {
      for (const glob of ['{[^\\w\\W]*a*a,foo}', '@([^\\d\\D]*a*a|foo)', '*([^\\s\\S]+(*a)|foo)']) {
        assert(isMatch('foo', glob), glob);
        assert(!isMatch('aaa', glob), glob);
      }
      // Nothing gets past the bracket, so the loops after it are no reason not to run the regex.
      assert.strictEqual(makeRe('[^\\w\\W]+(*a)').test, RegExp.prototype.test);
    });

    it('should leave a glob too deep for the stack to the regex', () => {
      // A chain of optional groups, then groups nested inside each other.
      const chain = makeRe('?(a)'.repeat(3000));
      assert.strictEqual(chain.test('a'.repeat(3000)), true);
      assert.strictEqual(chain.test('b'), false);
      assert(isMatch('a', '('.repeat(3000) + 'a' + ')'.repeat(3000)));
    });

    it('should keep deciding after a name takes the DFA past its state limit', function() {
      this.timeout(30000);
      // More than 4,000 states of this glob are reachable, and the long name reaches them.
      const script = 'const re = require(process.argv[1]).makeRe("+(*a)??????????????");'
        + 'let name = "", r = 1;'
        + 'for (let i = 0; i < 9000; i++) { r = (Math.imul(r, 1664525) + 1013904223) >>> 0; name += (r >>> 30) & 1 ? "a" : "b"; }'
        + 'const out = [re.test(name + "a".repeat(15)), re.restarts() > 0, re.states() <= 4000];'
        + 'out.push(re.test("a".repeat(42) + "/"), re.test("a".repeat(60) + "/"));'
        + 'process.stdout.write(JSON.stringify(out));';
      const result = child(script);
      assert(!result.error, 'the near miss after the long name did not finish');
      assert.strictEqual(result.stdout, '[true,true,true,false,false]');
    });

    it('should give the same answers with a table of a few states', () => {
      const { globRegExp } = require('../lib/bounded/glob-regexp');
      let inputs = [''];
      for (let length = 0, level = ['']; length < 6; length++) {
        level = [].concat(...level.map(s => ['a', 'b', '.', '/'].map(c => s + c)));
        inputs = inputs.concat(level);
      }
      let restarts = 0;
      for (const glob of ['+(*a)', '*(*a)', '+(a|*a)', '+(!(a))', '*a*a*b', '**/+(*.)+(a|b).+(a|b)?(x)', '*(!(*a*)*b)']) {
        const plain = picomatch.makeRe(glob);
        for (const maxStates of [2, 3, 7]) {
          const regex = globRegExp(plain.source, plain.flags, { dfa: 'always', maxStates });
          for (const input of inputs) {
            assert.strictEqual(regex.test(input), RegExp.prototype.test.call(plain, input), `${glob} on ${JSON.stringify(input)} with ${maxStates} states`);
          }
          assert(regex.states() <= maxStates, `${glob} holds ${regex.states()} states`);
          restarts += regex.restarts();
        }
      }
      assert(restarts > 1000, `only ${restarts} restarts`);
    });

    it('should not keep the terms of a regex that is gone', function() {
      this.timeout(30000);
      const script = 'const pm = require(process.argv[1]);'
        + 'const heap = () => { global.gc(); return process.memoryUsage().heapUsed / 1e6; };'
        + 'for (let i = 0; i < 1000; i++) pm.makeRe("+(*v" + i + ")").test("xxxxxx/");'
        + 'const before = heap();'
        + 'for (let i = 0; i < 10000; i++) pm.makeRe("+(*w" + i + ")").test("xxxxxx/");'
        + 'process.stdout.write((heap() - before).toFixed(1));';
      const result = child(script, ['--expose-gc']);
      assert(!result.error, 'did not finish');
      const grown = Number(result.stdout);
      assert(result.stdout !== '' && Number.isFinite(grown), `no number: ${result.stdout} ${result.stderr.slice(-200)}`);
      assert(grown < 10, `the heap grew ${grown} MB over 10,000 globs`);
    });
  });

  describe('regexes that are left alone', () => {
    it('should return a plain RegExp for flags other than "i"', () => {
      const regex = makeRe('+(*a)', { flags: 'g' });
      assert.strictEqual(regex.flags, 'g');
      assert.strictEqual(regex.test, RegExp.prototype.test);
    });

    it('should still return a regex that matches nothing for an invalid source', () => {
      assert.strictEqual(String(picomatch.toRegex('(')), String(/$^/));
      assert.throws(() => picomatch.toRegex('(', { debug: true }));
    });
  });
});
