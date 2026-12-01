'use strict';

// How much work the regex itself can do on the name at hand. A backtracking engine's work is the
// number of ways it can read each prefix of the name, times what it tries after each, and the
// position automaton counts those ways: a row of counts per position, stepped over the name. A
// regex that takes exponential time on a worst name takes a few dozen steps on most, and where the
// total is small the regex may run, which is many times faster than a matcher written here.
//
// The rows come up again from name to name, so each is kept once with its work and where it goes,
// and a name met with warm rows costs a table read per code unit.
//
// The automaton reads an assertion as matching nothing, which can only add ways. A lookahead is
// tried once per way of coming to it, so its work is added once per way: a body without a loop has
// a most it can take, and one with a loop is counted along the same name from every place in it,
// which is at least what it takes from the worst place. What the automaton does not count is a loop
// turn that consumes nothing, so a regex with a loop whose body can be empty is refused.

const cs = require('./charset');
const { positionAutomaton } = require('./positions');

// The most work the regex may be given, in characters compared. Measured: V8 takes 0.4 to 1 ns
// for each, and at most 15 us on a name let through.
const WORK_MAX = 16000;
// Rows kept; with one more the table starts again.
const ROWS_MAX = 1000;
// A new row costs about as much as the matcher spends on a few code units, so they are paid for:
// one for every so many code units seen, with enough in hand at first to fill the table once.
const UNITS_PER_ROW = 32;
// A regex whose automaton takes more than this to build is refused.
const SIZE_MAX = 4000;

class Refused extends Error {}

// Whether every match begins at the start of the text.
function anchored(t) {
  switch (t.type) {
    case 'start': return true;
    case 'seq': { const first = t.items.find(x => x.type !== 'look'); return first !== undefined && anchored(first); }
    case 'alt': return t.items.every(anchored);
    case 'repeat': return t.min > 0 && anchored(t.node);
    default: return false;
  }
}

// The automaton of the regex or of one lookahead body: position 0 is the start. to[p] lists
// position, ways, ...; tries[p] is what the engine can try at p: each way on, the end, and one more.
// looks holds the same for each lookahead met, once for each copy of it.
function part(tree, spend) {
  const looks = [];
  const a = positionAutomaton(tree, {
    assertion: n => { if (n.type === 'look') looks.push(n.node); return { nul: 1, first: new Map(), last: new Map() }; },
    charge: spend
  });
  // The table tells code units apart over every set, so a regex of many sets is refused sooner.
  spend(8 * a.sets.length);
  if (a.emptyBodies > 0) throw new Refused();
  const to = Array.from({ length: a.sets.length + 1 }, () => []);
  const tries = [1 + a.nul];
  for (let p = 1; p <= a.sets.length; p++) tries.push(1 + (a.last.get(p) || 0));
  const step = (p, q, ways) => { to[p].push(q, ways); tries[p] += ways; };
  for (const [q, ways] of a.first) step(0, q, ways);
  for (const [k, ways] of a.steps) { const [p, q] = k.split(',').map(Number); step(p, q, ways); }
  return { sets: a.sets, to, tries, most: longest(to, tries), looks: looks.map(n => part(n, spend)) };
}

// The most a part without a loop can take from one start, or null for one with a loop.
function longest(to, tries) {
  const memo = new Array(to.length).fill(undefined);
  const from = p => {
    if (memo[p] !== undefined) return memo[p];
    memo[p] = null;
    let total = tries[p];
    for (let j = 0; j < to[p].length; j += 2) {
      const more = from(to[p][j]);
      if (more === null) return null;
      total += to[p][j + 1] * more;
    }
    return (memo[p] = total);
  };
  return from(0);
}

// For a tree the reader has made: of(text) is at least the work of the regex on text, or Infinity
// where that is over WORK_MAX or was not worked out. null for a regex it does not follow.
function workBound(tree) {
  let spent = 0;
  let root;
  try {
    root = part(tree, units => { spent += units; if (spent > SIZE_MAX) throw new Refused(); });
  } catch (err) {
    if (err instanceof Refused || err instanceof RangeError) return null;
    throw err;
  }
  // The parts stepped along the name, one after another in one row: the regex itself, then each
  // body with a loop. A body, and a regex that is not anchored, starts at every place.
  const stepped = [];
  const place = (p, every) => {
    if (every && p.most !== null) p.at = -1;
    else { p.at = stepped.length; p.every = every; stepped.push(p); }
    for (const look of p.looks) place(look, true);
  };
  root.every = !anchored(tree);
  place(root, root.every);
  if (root.at < 0) { root.at = 0; stepped.unshift(root); for (let i = 1; i < stepped.length; i++) stepped[i].at = i; }

  const start = [];
  const sets = [];
  const to = [];
  const tries = [];
  const partOf = [];
  stepped.forEach((p, x) => {
    const base = to.length;
    start.push(base);
    sets.push(null, ...p.sets);
    p.to.forEach((list, i) => {
      to.push(list.map((v, j) => (j % 2 ? v : v + base)));
      tries.push(p.tries[i]);
      partOf.push(x);
    });
  });
  const atoms = cs.partition(sets.filter(s => s !== null));
  const atomOf = c => atoms.findIndex(atom => cs.has(atom.set, c));
  const ascii = Int32Array.from({ length: 128 }, (_, c) => atomOf(c));
  // holds[q * atoms + x]: whether position q reads atom x.
  const holds = new Uint8Array(sets.length * atoms.length);
  sets.forEach((set, q) => { if (set !== null) atoms.forEach((atom, x) => { if (cs.has(set, atom.rep)) holds[q * atoms.length + x] = 1; }); });

  // Row r: its counts as position, count, ...; the work of each part at it; where it goes on each
  // atom, -2 when not worked out yet. No name goes on from a row whose work is over WORK_MAX.
  let counts;
  let work;
  let next;
  let index;
  let restarts = 0;
  const open = row => {
    const key = row.join(',');
    const known = index.get(key);
    if (known !== undefined) return known;
    const own = new Float64Array(stepped.length);
    for (let i = 0; i < row.length; i += 2) own[partOf[row[i]]] += row[i + 1] * tries[row[i]];
    const r = counts.length;
    counts.push(row);
    work.push(own);
    next.push(new Int32Array(atoms.length).fill(-2));
    index.set(key, r);
    return r;
  };
  const begin = () => {
    counts = [];
    work = [];
    next = [];
    index = new Map();
    open([].concat(...start.map(s => [s, 1])));
  };
  begin();

  const reached = new Float64Array(to.length);
  function after(r, x) {
    const row = counts[r];
    const list = [];
    for (let i = 0; i < row.length; i += 2) {
      const ways = to[row[i]];
      for (let j = 0; j < ways.length; j += 2) {
        if (holds[ways[j] * atoms.length + x] === 0) continue;
        if (reached[ways[j]] === 0) list.push(ways[j]);
        reached[ways[j]] += row[i + 1] * ways[j + 1];
      }
    }
    stepped.forEach((p, k) => { if (p.every) { list.push(start[k]); reached[start[k]] = 1; } });
    list.sort((a, b) => a - b);
    const out = [];
    for (const q of list) { out.push(q, reached[q]); reached[q] = 0; }
    // With the table full, the name goes on from its row in a new one.
    if (index.size >= ROWS_MAX) {
      begin();
      restarts++;
      return open(out);
    }
    return (next[r][x] = open(out));
  }

  const value = (p, sums) => {
    let each = 1;
    for (const look of p.looks) each += value(look, sums);
    return (p.at < 0 ? p.most : sums[p.at]) * each;
  };
  const single = stepped.length === 1;
  // What each way of coming to a place costs, when no body has a loop.
  const each = single ? value(root, [1]) : 1;

  const sums = new Float64Array(stepped.length);
  let inHand = ROWS_MAX;
  let made = 0;
  function of(text) {
    inHand = Math.min(ROWS_MAX, inHand + text.length / UNITS_PER_ROW);
    let r = 0;
    let own = work[0][0];
    if (!single) for (let k = 0; k < sums.length; k++) sums[k] = work[0][k];
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      const x = c < 128 ? ascii[c] : atomOf(c);
      let t = next[r][x];
      if (t === -2) {
        if (inHand < 1) return Infinity;
        inHand--;
        made++;
        t = after(r, x);
      }
      r = t;
      // The whole is at least each part of it.
      let most = 0;
      if (single) most = (own += work[r][0]) * each;
      else for (let k = 0; k < sums.length; k++) most = Math.max(most, (sums[k] += work[r][k]));
      if (most > WORK_MAX) return Infinity;
    }
    const total = single ? own * each : value(root, sums);
    return total > WORK_MAX ? Infinity : total;
  }

  return { of, rows: () => index.size, restarts: () => restarts, made: () => made };
}

module.exports = { workBound, anchored, WORK_MAX, ROWS_MAX };
