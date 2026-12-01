'use strict';

// How much work a backtracking engine can be made to do on a regex, decided from its position
// automaton rather than timed. Each character set of the regex is one position; the regex reads a
// string by stepping from position to position. With M_x the 0/1 matrix of steps on a code unit x,
// u the start row and the identity for the empty string, the number of ways to read a prefix w is
// u M_w1 ... M_wn summed, and a backtracking engine that fails explores every one of them. How
// those counts grow is fixed by the automaton (Weber and Seidl, 1991; for regexes, Weideman et
// al., 2016):
//
// - exponential: a position with two different loops that read the same string, which shows as a
//   strongly connected part of the product automaton holding both a pair (p, p) and a pair (p, q)
//   with p != q
// - polynomial of degree d: a chain of d links, each from a looping part to another, joined so that
//   one string loops at p, leads from p to q, and loops at q; the triple product finds such a
//   string. The next link may begin anywhere the last one can go on to
// - linear: neither, so every prefix has a bounded number of readings
//
// Lookaheads, ^ and $ are read as matching nothing, which can only add readings, so a class found
// here is an upper bound for a regex that has them; the witness timing says whether it is reached.
// The body of a lookahead is no part of that automaton, and the engine backtracks inside it like
// anywhere else, so each body is classified as a regex of its own and its work added.

const cs = require('./charset');
const { read } = require('./regex-reader');
const { positionAutomaton } = require('./positions');
const { anchored } = require('./work');

// A search that would outgrow this many product states is abandoned and reported as not
// decided, never as "no pattern found".
class Undecided extends Error {}
const SEARCH_LIMIT = 200000;

// The searches below compare loops of the regex in pairs, so their work grows with the square
// of the number of loops: a glob of a hundred stars would take a second to classify. Every unit
// of that work is charged against an allowance, and a search that would pass it is abandoned
// the same way. The caller that builds regexes sets the allowance (CLASSIFY_BUDGET); the tools
// that report a class leave it unlimited.
let spent = 0;
let allowed = Infinity;
function charge(units) {
  spent += units;
  if (spent > allowed) throw new Undecided(`more than ${allowed} units of classifying work`);
}

// The checker's position automaton, read with assertions as matching nothing, and indexed for the
// searches below: position p of the automaton is index p - 1 here, and its start is index S, the
// last one. ways(a, b) is the count on a step, the entry of M: (a+)+ has two ways from a to a,
// and an engine that backtracks can take either.
//
// No step is kept that no string takes: one into a set that holds nothing, such as [], or from a
// position that can only be come to through one.
//
// failing: the steps only a failing search takes. A search ends at its first match, so once it is
// at a position where the regex accepts whatever follows, it cannot come back to try another way
// in; the steps into such positions are dropped. entered keeps them.
function indexed(tree, { failing = false } = {}) {
  const automaton = positionAutomaton(tree, {
    assertion: () => ({ nul: 1, first: new Map(), last: new Map() }),
    charge
  });
  const { sets } = automaton;
  const S = sets.length;
  const follow = Array.from({ length: S + 1 }, () => new Set());
  for (const key of automaton.steps.keys()) {
    const [p, q] = key.split(',').map(Number);
    if (!cs.isEmpty(sets[q - 1])) follow[p - 1].add(q - 1);
  }
  for (const q of automaton.first.keys()) if (!cs.isEmpty(sets[q - 1])) follow[S].add(q - 1);
  const reached = new Set([S]);
  for (const p of reached) for (const q of follow[p]) reached.add(q);
  follow.forEach((to, p) => { if (!reached.has(p)) to.clear(); });
  const ends = new Set([...automaton.last.keys()].map(p => p - 1));
  const entered = follow.map(to => [...to]);
  const accepting = new Set();
  if (failing) {
    // The same positions, with every assertion in the way: what is still an end needs none.
    const unaided = positionAutomaton(tree, { assertion: () => ({ nul: 0, first: new Map(), last: new Map() }), charge });
    for (const p of unaided.last.keys()) accepting.add(p - 1);
    for (const to of follow) for (const q of accepting) to.delete(q);
  }
  const ways = (a, b) => (a === S ? automaton.first.get(b + 1) : automaton.steps.get((a + 1) + ',' + (b + 1))) || 0;
  return { sets, follow, S, size: S, ends, entered, accepting, acceptsEmpty: automaton.nul > 0, ways };
}

// The strongly connected parts over nodes 0..n-1 (Tarjan's method, without recursion, since a
// product automaton can be deep). Every loop of an automaton lies inside one part.
function connectedParts(n, next) {
  const index = new Int32Array(n).fill(-1);
  const low = new Int32Array(n);
  const on = new Uint8Array(n);
  const comp = new Int32Array(n).fill(-1);
  const stack = [];
  let counter = 0;
  let count = 0;
  for (let root = 0; root < n; root++) {
    if (index[root] >= 0) continue;
    const work = [[root, 0]];
    index[root] = low[root] = counter++;
    stack.push(root); on[root] = 1;
    while (work.length) {
      const frame = work[work.length - 1];
      const v = frame[0];
      const succ = next(v);
      if (frame[1] < succ.length) {
        const w = succ[frame[1]++];
        if (index[w] < 0) { index[w] = low[w] = counter++; stack.push(w); on[w] = 1; work.push([w, 0]); } else if (on[w]) low[v] = Math.min(low[v], index[w]);
      } else {
        work.pop();
        if (work.length) { const u = work[work.length - 1][0]; low[u] = Math.min(low[u], low[v]); }
        if (low[v] === index[v]) {
          let w;
          do { w = stack.pop(); on[w] = 0; comp[w] = count; } while (w !== v);
          count++;
        }
      }
    }
  }
  return { comp, count };
}

// Whether two sets share a code unit: the unit of work every search here is made of.
function meets(a, b) {
  charge(1);
  return !cs.isEmpty(cs.intersect(a, b));
}

// One code unit from a set, a readable one where the set has it.
const READABLE = 'abcdefghijklmnopqrstuvwxyz0123456789./-_!';
function pick(set) {
  for (const ch of READABLE) if (cs.has(set, ch.charCodeAt(0))) return ch;
  return String.fromCharCode(set[0][0]);
}

// The class of a regex source; classifyTree takes a tree the reader has already made of it, so a
// caller that read the source for another purpose does not read it twice.
function classify(source, options = {}) {
  return classifyTree(read(source, options));
}

function classifyTree(tree, { budget = Infinity, failing = false } = {}) {
  spent = 0;
  allowed = budget;
  const cls = classes(tree, failing);
  cls.work = spent;
  return cls;
}

// The class of a tree whose match need not begin at the start of the text, as with picomatch's
// contains option: the engine tries every start, and stops at its first match.
function classifySearch(tree, { budget } = {}) {
  const cls = classifyTree({ type: 'seq', items: [BEFORE, ...(tree.type === 'seq' ? tree.items : [tree])] }, { budget, failing: true });
  // Readings are counted from one start: starting elsewhere is the search's own loop, not a reading.
  if (cls.kind === 'linear') cls.readings = Math.max(cls.readings, classifyTree(tree, { budget, failing: true }).readings);
  return cls;
}

// The class of running the regex as it stands.
const classifyRun = (tree, options) => (anchored(tree) ? classifyTree(tree, options) : classifySearch(tree, options));

// Calls each(look, repeated) for every lookahead outside another one; repeated when a loop stands
// before it or around it, so that one attempt can come to it more than once. Returns whether t
// itself has a loop.
function eachLook(t, repeated, each) {
  switch (t.type) {
    case 'look': each(t, repeated); return false;
    case 'seq': {
      let looped = false;
      for (const item of t.items) looped = eachLook(item, repeated || looped, each) || looped;
      return looped;
    }
    case 'alt': return t.items.reduce((looped, item) => eachLook(item, repeated, each) || looped, false);
    case 'repeat': {
      if (t.max !== Infinity) return eachLook(t.node, repeated, each);
      eachLook(t.node, true, each);
      return true;
    }
    default: return false;
  }
}

// Any text: what a search passes over before the start it matches from.
const BEFORE = { type: 'repeat', min: 0, max: Infinity, node: { type: 'chars', set: cs.ALL } };

// The power of the input length one class of work grows with; loops tells a constant from a line.
const power = c => (c.kind === 'polynomial' ? c.degree + 1 : c.loops ? 1 : 0);

function classes(tree, failing) {
  let cls = ownClass(tree, failing);
  eachLook(tree, false, (look, repeated) => {
    if (cls.kind === 'exponential') return;
    // A body is never asked for its other matches, so it is judged as a failing search is.
    const body = classes(look.node, true);
    if (body.kind === 'exponential') {
      cls = { ...body, positions: cls.positions + body.positions };
      return;
    }
    const total = (repeated ? Math.max(power(cls), 1) : 0) + power(body);
    const grown = power(body) > 0 && total > Math.max(power(cls), 1);
    const many = Math.max(cls.readings || 1, body.readings || 1);
    if (grown) cls = { kind: 'polynomial', degree: total - 1, positions: cls.positions, witness: body.witness, loops: true };
    else cls.loops = cls.loops || body.loops;
    // Past the limit on readings no length is short enough for the regex itself.
    if (cls.kind === 'linear' || many > READINGS_MAX) cls.readings = many;
  });
  return cls;
}

function ownClass(tree, failing) {
  const A = indexed(tree, { failing });
  const n = A.size;
  charge(n);
  const succ = A.follow.map(s => [...s]);
  const { comp } = connectedParts(n + 1, v => succ[v]);
  const whole = failing ? connectedParts(n + 1, v => A.entered[v]).comp : comp;
  const wholeLoops = new Set();
  A.entered.forEach((to, p) => { for (const q of to) if (whole[p] === whole[q]) wholeLoops.add(whole[p]); });
  const anyLoop = wholeLoops.size > 0;
  // A looping part: more than one position, or one that steps to itself.
  const members = new Map();
  for (let p = 0; p < n; p++) { if (!members.has(comp[p])) members.set(comp[p], []); members.get(comp[p]).push(p); }
  const loops = [...members.entries()].filter(([, ps]) => ps.length > 1 || A.follow[ps[0]].has(ps[0])).map(([c, ps]) => ({ c, ps }));

  // Exponential: within one looping part, the product of that part with itself.
  for (const { ps } of loops) {
    const inPart = new Set(ps);
    const idx = new Map();
    const pairs = [];
    const key = (p, q) => p * (n + 1) + q;
    if (ps.length * ps.length > SEARCH_LIMIT) throw new Undecided(`a looping part of ${ps.length} positions`);
    charge(ps.length * ps.length);
    for (const p of ps) for (const q of ps) { idx.set(key(p, q), pairs.length); pairs.push([p, q]); }
    const step = pairs.map(([p, q]) => {
      const out = [];
      for (const p2 of A.follow[p]) {
        if (inPart.has(p2)) {
          for (const q2 of A.follow[q]) {
            if (inPart.has(q2) && meets(A.sets[p2], A.sets[q2])) out.push(idx.get(key(p2, q2)));
          }
        }
      }
      return out;
    });
    const pc = connectedParts(pairs.length, v => step[v]).comp;
    for (const p of ps) {
      const d = idx.get(key(p, p));
      // Two ways from p to p2 on one code unit, with both inside this part, are already two
      // different readings: the two copies of p split there and meet again.
      for (const p2 of A.follow[p]) {
        if (!inPart.has(p2) || A.ways(p, p2) < 2 || pc[idx.get(key(p2, p2))] !== pc[d]) continue;
        const back = p2 === p ? [] : path(step, idx.get(key(p2, p2)), d, pc);
        const word = [pick(A.sets[p2]), ...back.map(i => pick(cs.intersect(A.sets[pairs[i][0]], A.sets[pairs[i][1]])))].join('');
        return { kind: 'exponential', degree: Infinity, positions: n, loops: true, witness: { prefix: prefixTo(A, p), pump: word } };
      }
      const off = pairs.findIndex(([x, y], i) => x !== y && pc[i] === pc[d]);
      if (off < 0) continue;
      // A cycle (p, p) -> off -> (p, p) inside that part, read off as one string.
      const there = path(step, d, off, pc);
      const back = path(step, off, d, pc);
      const word = [...there, ...back].map(i => pick(cs.intersect(A.sets[pairs[i][0]], A.sets[pairs[i][1]]))).join('');
      return { kind: 'exponential', degree: Infinity, positions: n, loops: true, witness: { prefix: prefixTo(A, p), pump: word } };
    }
  }

  // Polynomial: between two looping parts, the triple product (p, p, q) -> (p, q, q).
  const reach = reachability(n + 1, succ);
  const ida = [];
  for (const a of loops) {
    for (const b of loops) {
      if (a.c === b.c || !reach(a.ps[0], b.ps[0])) continue;
      const found = tripleFind(A, a.ps, b.ps, succ, reach);
      if (found) ida.push(found);
    }
  }
  // An accepting position is come to once in each turn of a loop it stands on, and before going on
  // the engine may try a loop from there that fails: that loop's work, once for every turn.
  const reachEntered = reachability(n + 1, A.entered);
  const turns = [...A.accepting].some(p => wholeLoops.has(whole[p]) && loops.some(({ ps }) => reachEntered(p, ps[0]))) ? 1 : 0;
  if (ida.length === 0) {
    if (turns) return { kind: 'polynomial', degree: 1, positions: n, loops: true, witness: null };
    return { kind: 'linear', degree: 0, positions: n, loops: anyLoop, witness: null, readings: tree.items && tree.items[0] === BEFORE ? 1 : readings(A) };
  }
  // Degree: the longest chain of such links, each begun where the one before it can go on to: two
  // links with a separator between them multiply just as two that meet.
  const memo = new Map();
  const longest = e => {
    if (memo.has(e)) return memo.get(e);
    charge(ida.length);
    let best = [];
    for (const next of ida) if (reach(e.q, next.p) && longest(next).length > best.length) best = longest(next);
    memo.set(e, [e, ...best]);
    return memo.get(e);
  };
  let top = [];
  for (const e of ida) if (longest(e).length > top.length) top = longest(e);
  // Witness: reach the first looping part, then for each link pump its string and walk to the next.
  const segments = top.map((e, i) => ({ pump: e.word, bridge: i + 1 < top.length ? bridge(A, e.q, top[i + 1].p) : '' }));
  return { kind: 'polynomial', degree: top.length + turns, positions: n, loops: true, witness: { prefix: prefixTo(A, top[0].p), segments } };
}

// @ N3-arhijpeni: the readings of a prefix are counted, and a linear regex with more than READINGS_MAX of them is given the DFA.
//   The cause was 'linear' taken as safe with its bound never worked out: ?(a) x 55 has no loop and 2 to the 52nd readings.
//
// The most ways any prefix can be read, for a regex with neither kind of loop pattern. The row
// u M_w1 ... M_wn of the header is kept as counts per position and stepped over every class of
// code units the regex tells apart; without those patterns only finitely many different rows
// can come up, so the walk ends. It stops early, with Infinity, at the first row whose counts
// sum to more than READINGS_MAX: past that the number is not needed, only that it is too many.
const READINGS_MAX = 16;
function readings(A) {
  // Many positions hold the same set, so the code units are told apart over the different sets.
  const different = [];
  const numbered = new Map();
  const which = A.sets.map(set => {
    const key = cs.key(set);
    if (!numbered.has(key)) { numbered.set(key, different.length); different.push(set); }
    return numbered.get(key);
  });
  const atoms = cs.partition(different);
  charge(atoms.length);
  // steps[x][p]: where position p goes on atom x, as [position, ways] pairs.
  const steps = atoms.filter(atom => atom.signature.includes('1')).map(atom => A.follow.map((to, p) => {
    const out = [];
    for (const q of to) if (atom.signature[which[q]] === '1') out.push(q, A.ways(p, q));
    return out;
  }));
  // A row is a list of position, count, position, count, with at most READINGS_MAX pairs.
  const count = new Int32Array(A.S + 1);
  const seen = new Set([A.S + ':1']);
  const queue = [[A.S, 1]];
  let most = 1;
  for (let h = 0; h < queue.length; h++) {
    if (queue.length > SEARCH_LIMIT) throw new Undecided(`more than ${SEARCH_LIMIT} rows of readings`);
    charge(1);
    const row = queue[h];
    for (const step of steps) {
      const reached = [];
      let total = 0;
      for (let i = 0; i < row.length; i += 2) {
        const to = step[row[i]];
        for (let j = 0; j < to.length; j += 2) {
          if (count[to[j]] === 0) reached.push(to[j]);
          count[to[j]] += row[i + 1] * to[j + 1];
          total += row[i + 1] * to[j + 1];
        }
      }
      if (total > READINGS_MAX) return Infinity;
      if (total === 0) continue;
      most = Math.max(most, total);
      reached.sort((a, b) => a - b);
      const next = [];
      for (const q of reached) { next.push(q, count[q]); count[q] = 0; }
      const key = next.join(',');
      if (!seen.has(key)) { seen.add(key); queue.push(next); }
    }
  }
  return most;
}

// Shortest path from a to b in a graph, staying inside a's strongly connected part.
function path(step, a, b, comp) {
  const prev = new Map([[a, -1]]);
  const queue = [a];
  for (let h = 0; h < queue.length; h++) {
    const v = queue[h];
    for (const w of step[v]) {
      if (comp[w] !== comp[a] || prev.has(w)) continue;
      prev.set(w, v);
      if (w === b) {
        const out = [];
        for (let x = b; x !== a; x = prev.get(x)) out.push(x);
        return out.reverse();
      }
      queue.push(w);
    }
  }
  if (a === b) return [];
  throw new Error('no path inside the part');
}

function reachability(n, succ) {
  const memo = new Map();
  return (a, b) => {
    if (!memo.has(a)) {
      const seen = new Uint8Array(n);
      const queue = [a];
      seen[a] = 1;
      for (let h = 0; h < queue.length; h++) for (const w of succ[queue[h]]) if (!seen[w]) { seen[w] = 1; queue.push(w); }
      charge(queue.length);
      memo.set(a, seen);
    }
    return memo.get(a)[b] === 1;
  };
}

// A string w and positions p in part P, q in part Q with p ->w p, p ->w q and q ->w q: a path in
// the triple product from (p, p, q) to (p, q, q). The first copy stays in P, the third in Q.
function tripleFind(A, P, Q, succ, reach) {
  const inP = new Set(P);
  const inQ = new Set(Q);
  const between = v => inP.has(v) || inQ.has(v) || (reach(P[0], v) && reach(v, Q[0]));
  for (const p of P) {
    for (const q of Q) {
      const startKey = [p, p, q].join(',');
      const goal = [p, q, q].join(',');
      const prev = new Map([[startKey, null]]);
      const queue = [[p, p, q]];
      for (let h = 0; h < queue.length; h++) {
        if (queue.length > SEARCH_LIMIT) throw new Undecided(`more than ${SEARCH_LIMIT} product states`);
        charge(1);
        const [x, y, z] = queue[h];
        for (const x2 of succ[x]) {
          if (!inP.has(x2)) continue;
          for (const y2 of succ[y]) {
            if (!between(y2) || !meets(A.sets[x2], A.sets[y2])) continue;
            const xy = cs.intersect(A.sets[x2], A.sets[y2]);
            for (const z2 of succ[z]) {
              if (!inQ.has(z2) || !meets(xy, A.sets[z2])) continue;
              const k = [x2, y2, z2].join(',');
              if (prev.has(k)) continue;
              prev.set(k, [x, y, z].join(','));
              if (k === goal) {
                const keys = [];
                for (let c = k; c !== startKey; c = prev.get(c)) keys.push(c);
                keys.reverse();
                const word = keys.map(c => { const [a, b, d] = c.split(',').map(Number); return pick(cs.intersect(cs.intersect(A.sets[a], A.sets[b]), A.sets[d])); }).join('');
                return { p, q, word };
              }
              queue.push([x2, y2, z2]);
            }
          }
        }
      }
    }
  }
  return null;
}

// The shortest string that brings the start state to position p.
const prefixTo = (A, p) => bridge(A, A.S, p);

// The shortest string that brings position o to position p.
function bridge(A, o, p) {
  const prev = new Map([[o, -1]]);
  const queue = [o];
  for (let h = 0; h < queue.length; h++) {
    const v = queue[h];
    if (v === p) break;
    for (const w of A.follow[v]) if (!prev.has(w)) { prev.set(w, v); queue.push(w); }
  }
  if (!prev.has(p)) return null;
  const out = [];
  for (let x = p; x !== o; x = prev.get(x)) out.push(pick(A.sets[x]));
  return out.reverse().join('');
}

// Whether every position can be reached from the start and can reach an end. For an unambiguous
// regex this settles the class without the products: a position with two loops on one string, or
// a loop leading to another loop on the same string, could then be entered from the start and
// left to an end, and some string would have two readings. So unambiguous and trimmed is linear.
function trimmed(source, options = {}) {
  // A report for the tests, on regexes of thousands of positions: no allowance applies.
  spent = 0;
  allowed = Infinity;
  const A = indexed(read(source, options));
  const n = A.size;
  // A position whose set is empty, such as [], can never be read, so no path goes through it.
  const readable = p => p === A.S || !cs.isEmpty(A.sets[p]);
  const forward = new Uint8Array(n + 1);
  const queue = [A.S];
  forward[A.S] = 1;
  for (let h = 0; h < queue.length; h++) for (const w of A.follow[queue[h]]) if (!forward[w] && readable(w)) { forward[w] = 1; queue.push(w); }
  const back = Array.from({ length: n + 1 }, () => []);
  A.follow.forEach((s, a) => { for (const b of s) back[b].push(a); });
  const backward = new Uint8Array(n + 1);
  const q2 = [...A.ends].filter(readable);
  for (const e of q2) backward[e] = 1;
  for (let h = 0; h < q2.length; h++) for (const w of back[q2[h]]) if (!backward[w] && readable(w)) { backward[w] = 1; q2.push(w); }
  const dead = [];
  for (let p = 0; p < n; p++) if (readable(p) && (!forward[p] || !backward[p])) dead.push(p);
  return { trimmed: dead.length === 0, positions: n, dead };
}

// The longest input on which the regex itself may run: a backtracking engine's work on n code
// units grows like n^(degree + 1), and it is allowed up to WORK_BUDGET of that. Past the length
// returned, or always when the class is exponential or was not decided, the caller uses the DFA.
// A linear regex has no limit: on it the engine is already as safe as the DFA, and faster.
const WORK_BUDGET = 1e6;
// The classifying work one regex may cost when it is made. Measured: the regexes of ordinary
// globs take up to about 1,000 units, a unit being under a microsecond; a glob of thirty stars
// takes 46,000 and one of a hundred 1.7 million. A regex over the allowance is not decided, and
// so always gets the DFA.
const CLASSIFY_BUDGET = 4000;
// The limit is kept per source and flags, so compiling the same glob again costs a lookup. tree
// is the reader's tree for that source and those flags, when the caller already has it.
//
// The sources are the keys, so what is kept is capped: at most LIMITS_KEPT limits, the oldest
// dropped first, and none for a source over LIMIT_KEY_MAX characters. A limit not kept is
// worked out again, which costs time and changes no answer.
const LIMITS_KEPT = 1000;
const LIMIT_KEY_MAX = 2000;
const limits = new Map();
function regexLengthLimit(source, flags, tree) {
  const key = flags + '/' + source;
  let limit = limits.get(key);
  if (limit !== undefined) return limit;
  let cls;
  try {
    cls = classifyRun(tree || read(source, { ignoreCase: flags.includes('i') }), { budget: CLASSIFY_BUDGET });
  } catch (err) {
    if (!(err instanceof Undecided)) throw err;
    cls = { kind: 'undecided' };
  }
  if (cls.kind === 'linear') limit = cls.readings > READINGS_MAX ? 0 : Infinity;
  else if (cls.readings > READINGS_MAX) limit = 0;
  else if (cls.kind === 'polynomial') limit = Math.floor(WORK_BUDGET ** (1 / (cls.degree + 1)));
  else limit = 0;
  if (source.length > LIMIT_KEY_MAX) return limit;
  // A Map lists its keys oldest first.
  if (limits.size >= LIMITS_KEPT) limits.delete(limits.keys().next().value);
  limits.set(key, limit);
  return limit;
}

// The limit kept for a source and flags seen before, or undefined.
const keptLimit = (source, flags) => limits.get(flags + '/' + source);

// For measurements of a first compile: drops every kept limit.
const forgetLimits = () => limits.clear();
const keptCount = () => limits.size;

module.exports = { classify, classifyTree, classifySearch, trimmed, regexLengthLimit, keptLimit, keptCount, forgetLimits, Undecided, WORK_BUDGET, CLASSIFY_BUDGET, READINGS_MAX, LIMITS_KEPT, LIMIT_KEY_MAX };
