'use strict';

// The match a regex makes, with its groups, in time bounded by the size of the regex times the
// length of the string. The order of things tried is the engine's (the spec's): left branch first,
// greedy or lazy as written, one start after another. What differs is that no step is taken twice.
// Without backreferences, whether the rest of the regex can match from a place in it and a place
// in the string depends on nothing else, so a pair that failed once fails again and is marked.
// The body of a lookahead can be come to again after it held, so its places that led to a match
// are marked apart from the ones that failed.
//
// One thing more has to be part of the place: a loop turn that consumed nothing is refused, so
// inside a loop whose body can be empty it matters whether this turn has consumed anything. That
// is one bit for each such loop around the place.

const cs = require('./charset');
const { read } = require('./regex-reader');

// Loops nested deeper than this, each with a body that can be empty, are left to the regex itself.
const DEPTH_MAX = 8;
// A regex of more steps than this, counted repeats written out, is left to the regex itself.
const STEPS_MAX = 50000;
// Positions whose marks are held in one array, as a power of two.
const BLOCK = 5;

const CHAR = 0; const SPLIT = 1; const JUMP = 2; const SAVE = 3; const CLEAR = 4; const START = 5; const END = 6; const LOOK = 7; const TURN = 8; const TURNED = 9; const LEAVE = 10; const DONE = 11;

class TooMany extends Error {}

function nullable(t) {
  switch (t.type) {
    case 'chars': return false;
    case 'seq': return t.items.every(nullable);
    case 'alt': return t.items.some(nullable);
    case 'repeat': return t.min === 0 || nullable(t.node);
    case 'group': return nullable(t.node);
    default: return true; // eps, ^, $, a lookahead
  }
}

function groupsIn(t, out = []) {
  if (t.type === 'group') out.push(t.index);
  if (t.node) groupsIn(t.node, out);
  if (t.items) for (const item of t.items) groupsIn(item, out);
  return out;
}

// Paths are nearly all ASCII, so whether a set holds such a unit is one read.
const asciiOf = set => Uint8Array.from({ length: 128 }, (_, c) => (cs.has(set, c) ? 1 : 0));

function program(tree) {
  const code = [];
  let depthMax = 0;
  const put = (op, a, b) => {
    if (code.length >= STEPS_MAX) throw new TooMany();
    code.push({ op, a, b });
    return code.length - 1;
  };
  function walk(t, depth) {
    switch (t.type) {
      case 'eps': return;
      case 'chars': put(CHAR, t.set, asciiOf(t.set)); return;
      case 'start': put(START); return;
      case 'end': put(END); return;
      case 'seq': for (const item of t.items) walk(item, depth); return;
      case 'alt': {
        const ends = [];
        t.items.forEach((item, x) => {
          if (x === t.items.length - 1) { walk(item, depth); return; }
          const split = put(SPLIT);
          code[split].a = code.length;
          walk(item, depth);
          ends.push(put(JUMP));
          code[split].b = code.length;
        });
        for (const e of ends) code[e].a = code.length;
        return;
      }
      case 'group':
        put(SAVE, 2 * t.index);
        walk(t.node, depth);
        put(SAVE, 2 * t.index + 1);
        return;
      case 'look': {
        const look = put(LOOK, t.negative);
        walk(t.node, 0);
        put(DONE);
        code[look].b = code.length;
        return;
      }
      case 'repeat': {
        const inside = groupsIn(t.node);
        const reset = () => { if (inside.length) put(CLEAR, inside); };
        for (let i = 0; i < t.min; i++) { reset(); walk(t.node, depth); }
        if (t.max === t.min) return;
        // A turn past the minimum that consumed nothing is refused.
        const guarded = nullable(t.node);
        const inner = guarded ? depth + 1 : depth;
        if (guarded) depthMax = Math.max(depthMax, inner);
        const turn = () => {
          const split = put(SPLIT);
          if (guarded) put(TURN, depth);
          reset();
          walk(t.node, inner);
          if (guarded) put(TURNED, depth);
          return split;
        };
        const aim = (split, body, out) => {
          code[split].a = t.lazy ? out : body;
          code[split].b = t.lazy ? body : out;
        };
        const splits = [];
        if (t.max === Infinity) {
          const split = turn();
          if (guarded) put(LEAVE, depth);
          put(JUMP, split);
          splits.push(split);
        } else {
          for (let i = t.min; i < t.max; i++) { splits.push(turn()); if (guarded) put(LEAVE, depth); }
        }
        const out = code.length;
        for (const s of splits) aim(s, s + 1, out);
        return;
      }
      default: throw new Error('unknown tree node ' + t.type);
    }
  }
  walk(tree, 0);
  put(DONE);
  return { code, width: code.length << depthMax, depthMax };
}

// A function from a string to what RegExp.prototype.exec gives for it, or null when the source has
// something this cannot follow (the reader's refusals, or one of the limits above).
function matcher(source, flags) {
  let tree;
  let made;
  const names = [];
  let count = 0;
  try {
    tree = read(source, { ignoreCase: flags.includes('i'), groups: names });
    count = names.length;
    made = program(tree);
  } catch (err) {
    if (err instanceof TooMany || err instanceof RangeError) return null;
    throw err;
  }
  if (made.depthMax > DEPTH_MAX) return null;
  const { code, width, depthMax } = made;
  const named = names.some(n => n !== null);
  if (named && new Set(names.filter(n => n !== null)).size !== names.filter(n => n !== null).length) return null;
  const size = code.length;
  const words = (width + 31) >> 5;
  const looks = code.some(op => op.op === LOOK);
  const turned = (1 << depthMax) - 1;
  let steps = 0;

  function match(text) {
    steps = 0;
    const n = text.length;
    // marks[i] has a bit for each place, and each set of turn bits, tried at i. The places of a
    // lookahead's body are its own, so its failures are marked with the rest.
    // Rows are kept in blocks, so a short name takes one array and a long one only the blocks it
    // comes to. won is the same for places of a lookahead's body that led to its end.
    const marks = new Array((n >> BLOCK) + 1).fill(null);
    const won = looks ? new Array((n >> BLOCK) + 1).fill(null) : null;
    const rows = Math.min(n + 1, 1 << BLOCK);
    const held = new Map(); // a lookahead at a position: its groups, or null where it does not hold
    const caps = new Array(2 * (count + 1)).fill(-1);

    // Runs from place pc at position i until DONE; gives the position reached, or -1. body: the
    // place of the lookahead whose body this is. Its trail holds the places tried on the way that
    // have not failed, so what is left of it at the end is the way to the match.
    function run(pc0, i0, body = -1) {
      const trail = [];
      const remembers = body >= 0 && lookGroups(body).length === 0;
      // What to try next: pc, position, turn bits; or a group to put back: -1, slot, value. Each
      // with how long the trail was.
      const stack = [];
      let pc = pc0;
      let i = i0;
      let bits = 0;
      let unit = 0;
      const fail = () => {
        while (stack.length) {
          trail.length = stack.pop();
          const c = stack.pop();
          const b = stack.pop();
          const a = stack.pop();
          if (a >= 0) { pc = a; i = b; bits = c; return true; }
          caps[b] = c;
        }
        return false;
      };
      const set = (slot, value) => { if (caps[slot] !== value) { stack.push(-1, slot, caps[slot], trail.length); caps[slot] = value; } };
      for (;;) {
        const op = code[pc];
        let ok = true;
        // Only where ways part or meet can a place be come to twice.
        if (op.op === SPLIT || op.op === CHAR) {
          const at = bits * size + pc;
          const word = (i & (1 << BLOCK) - 1) * words + (at >> 5);
          const flag = 1 << (at & 31);
          if (remembers && won[i >> BLOCK] !== null && won[i >> BLOCK][word] & flag) return reached(trail, i);
          let block = marks[i >> BLOCK];
          if (block === null) block = marks[i >> BLOCK] = new Uint32Array(rows * words);
          if (block[word] & flag) ok = false;
          else {
            block[word] |= flag;
            steps++;
            if (body >= 0) trail.push(i, at);
          }
        }
        if (ok) {
          switch (op.op) {
            case CHAR:
              if (i === n) { ok = false; break; }
              unit = text.charCodeAt(i);
              if (unit < 128 ? op.b[unit] === 1 : cs.has(op.a, unit)) { i++; pc++; bits = turned; } else ok = false;
              break;
            case SPLIT: stack.push(op.b, i, bits, trail.length); pc = op.a; break;
            case JUMP: pc = op.a; break;
            case SAVE: set(op.a, i); pc++; break;
            case CLEAR: for (const g of op.a) { set(2 * g, -1); set(2 * g + 1, -1); } pc++; break;
            case START: if (i === 0) pc++; else ok = false; break;
            case END: if (i === n) pc++; else ok = false; break;
            case TURN: bits &= ~(1 << op.a); pc++; break;
            case TURNED: if (bits & (1 << op.a)) pc++; else ok = false; break;
            case LEAVE: bits |= 1 << op.a; pc++; break;
            case LOOK: {
              const key = pc * (n + 1) + i;
              if (!held.has(key)) {
                const before = caps.slice();
                const there = run(pc + 1, i, pc);
                held.set(key, there < 0 ? null : caps.slice());
                for (let x = 0; x < caps.length; x++) caps[x] = before[x];
              }
              const groups = held.get(key);
              if ((groups === null) !== op.a) { ok = false; break; }
              if (!op.a) for (const g of lookGroups(pc)) { set(2 * g, groups[2 * g]); set(2 * g + 1, groups[2 * g + 1]); }
              pc = op.b;
              break;
            }
            case DONE: return body < 0 ? i : reached(trail, i, remembers);
            default: throw new Error('unknown step ' + op.op);
          }
        }
        if (!ok && !fail()) return -1;
      }
    }
    function reached(trail, i, remembers = true) {
      for (let x = 0; x < trail.length; x += 2) {
        const b = trail[x] >> BLOCK;
        const word = (trail[x] & (1 << BLOCK) - 1) * words + (trail[x + 1] >> 5);
        const flag = 1 << (trail[x + 1] & 31);
        marks[b][word] &= ~flag;
        if (remembers) (won[b] || (won[b] = new Uint32Array(rows * words)))[word] |= flag;
      }
      return i;
    }
    const within = new Map();
    function lookGroups(pc) {
      if (!within.has(pc)) {
        const found = new Set();
        for (let x = pc + 1; x < code[pc].b; x++) if (code[x].op === SAVE) found.add(code[x].a >> 1);
        within.set(pc, [...found]);
      }
      return within.get(pc);
    }

    for (let start = 0; start <= n; start++) {
      caps.fill(-1);
      const end = run(0, start);
      if (end < 0) continue;
      const result = [text.slice(start, end)];
      for (let g = 1; g <= count; g++) result.push(caps[2 * g + 1] < 0 || caps[2 * g] < 0 ? undefined : text.slice(caps[2 * g], caps[2 * g + 1]));
      result.index = start;
      result.input = text;
      result.groups = undefined;
      if (named) {
        result.groups = Object.create(null);
        names.forEach((name, x) => { if (name !== null) result.groups[name] = result[x + 1]; });
      }
      return result;
    }
    return null;
  }
  match.steps = () => steps;
  return match;
}

module.exports = { matcher };
