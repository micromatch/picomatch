'use strict';

// The regex for a source picomatch built, made so that a long input cannot stall it. What comes
// back is always a plain RegExp from picomatch's own source and flags, so everything a caller
// can read off it (source, flags, toString, its prototype, capture groups) is picomatch's. The
// source is read and its backtracking classified once, when the regex is made
// (backtracking.js), and the class decides the rest:
//
// - linear: the RegExp is returned as it is. Nothing can stall it, and it costs exactly what
//   picomatch's costs, on every engine.
// - polynomial: the RegExp carries its own test() and exec(), not enumerable. Up to the length
//   at which its work reaches WORK_BUDGET the regex itself runs; past it a DFA built as inputs
//   reach it decides.
// - exponential, or not decided: the same two methods, with the DFA deciding every input.
//
// The DFA cannot backtrack. A string that does not match returns false or null without the
// regex running. One that does match can still take the regex exponential time, when a branch
// that fails is tried before the one that matches, so past the limit exec() has its groups from
// groups.js. That matcher is slow on the short names most callers have, so exec() first asks
// work.js for a bound on what the regex can do on this very name, and runs the regex where that is
// small. So the work on an input of n code units is at most the larger of WORK_BUDGET and a
// multiple of n.
//
// String.prototype.match, replace and search reach the object through its own exec(). split
// does not: the spec has it build a new RegExp from this one and run that, so split backtracks
// exactly as picomatch's regex does.

const { machine } = require('./dfa');
const { read, forTest, UnsupportedRegex } = require('./regex-reader');
const { matcher } = require('./groups');
const { workBound } = require('./work');
const { regexLengthLimit, keptLimit } = require('./backtracking');

const builtinExec = RegExp.prototype.exec;
const made = new WeakSet();

// The flags picomatch uses: none, or i for nocase. Anything else is not built and gives null.
// limits.dfa 'always' sends every input to the DFA, which is how the tests reach it on globs
// whose regex would otherwise answer.
function globRegExp(source, flags, limits = {}) {
  if (flags !== '' && flags !== 'i') return null;
  const always = limits.dfa === 'always';
  // A source already known to be linear needs no reading at all.
  if (!always && keptLimit(source, flags) === Infinity) return new RegExp(source, flags);
  // One reading of the source serves the classifier and, later, the DFA. A source the reader
  // cannot read throws here, and the caller falls back.
  let tree;
  let lengthLimit;
  try {
    tree = read(source, { ignoreCase: flags === 'i' });
    lengthLimit = always ? -1 : regexLengthLimit(source, flags, tree);
  } catch (err) {
    // Groups nested thousands deep overflow the stack of the reader, which takes a call per
    // level. Such a source is one the reader cannot read, and is reported as one.
    if (err instanceof RangeError) throw new UnsupportedRegex('nested too deep to read');
    throw err;
  }
  const re = new RegExp(source, flags);
  if (lengthLimit === Infinity) return re;

  // The same regex without the methods below, for the engine's own test().
  const plain = new RegExp(source, flags);
  let dfa = null;
  // The matcher behind exec(), made when first needed; null for a regex it cannot follow.
  let groups;
  // What bounds the regex's work on one name, made when first needed; null where that is not followed.
  let work;
  // Set when working out a state overflowed the stack; from then on the regex answers alone, as
  // picomatch's does. Measured: ?(a) repeated 3,000 times does this, and 500 times does not.
  let fallback = null;

  // true when the regex itself may run on this input.
  const bounded = text => text.length <= lengthLimit || fallback !== null;
  // The DFA keeps to its state limit by starting its table again (dfa.js), so reaching that
  // limit does not take the answer back to the regex.
  function byDfa(text) {
    try {
      if (dfa === null) dfa = machine(forTest(tree), limits);
      return dfa.test(text);
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      fallback = 'a term too deep for the stack';
      dfa = undefined;
      return plain.test(text);
    }
  }

  // Own properties, not enumerable, so deepStrictEqual and a property listing see picomatch's
  // regex; writable, as the prototype's methods are.
  Object.defineProperty(re, 'test', {
    value: function test(input) {
      const text = String(input);
      return bounded(text) ? plain.test(text) : byDfa(text);
    },
    writable: true, configurable: true, enumerable: false
  });
  Object.defineProperty(re, 'exec', {
    value: function exec(input) {
      const text = String(input);
      if (!bounded(text)) {
        if (work === undefined) work = always ? null : workBound(tree);
        if (work !== null && work.of(text) !== Infinity) return builtinExec.call(re, text);
        if (!byDfa(text)) {
          if (re.global || re.sticky) re.lastIndex = 0;
          return null;
        }
        if (groups === undefined) groups = re.global || re.sticky ? null : matcher(source, flags);
        if (groups !== null && fallback === null) return groups(text);
      }
      return builtinExec.call(re, text);
    },
    writable: true, configurable: true, enumerable: false
  });
  Object.defineProperty(re, 'fallback', { get: () => fallback, enumerable: false, configurable: true });
  // For the tests: the states and terms the DFA holds now, and how often its table was restarted.
  Object.defineProperty(re, 'rows', { value: () => (work ? work.rows() : 0), enumerable: false, configurable: true });
  for (const count of ['states', 'restarts', 'terms']) {
    Object.defineProperty(re, count, { value: () => (dfa ? dfa[count]() : 0), enumerable: false, configurable: true });
  }
  made.add(re);
  return re;
}

// Whether a regex came back with the DFA behind it; false for a linear one, returned plain.
const isGlobRegExp = re => made.has(re);

module.exports = { globRegExp, isGlobRegExp };
