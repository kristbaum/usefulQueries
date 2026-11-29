// Build-time SPARQL portability checks for templates/queries/*.json.
//
// The schema checks in validate-templates.mjs catch templates that never show
// up. These catch templates that show up and then time out: Wikidata's query
// service (WDQS v2) runs QLever, which plans SPARQL very differently from the
// Blazegraph engine most templates were first written for, and other Wikibases
// still run Blazegraph. The rules encoded below are the ones written up in
// TEMPLATE_GUIDE.md under "Writing the SPARQL".
//
// These are deliberately syntactic. They are not a SPARQL parser and cannot
// judge selectivity — they pin the mistakes that have actually shipped. One is
// about results rather than speed: a label service without "mul" shows bare
// IDs for the many items named only by a language-independent label.

/**
 * Strip `#` comments, ignoring `#` inside string literals.
 * @param {string} line
 * @returns {string}
 */
export function stripComment(line) {
  let inStr = false;
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inStr) {
      if (c === quote && line[i - 1] !== "\\") inStr = false;
    } else if (c === '"' || c === "'") {
      inStr = true;
      quote = c;
    } else if (c === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Split a graph pattern body into top-level statements.
 *
 * Splits on `.` only outside strings, brackets and decimal numbers. `;` is not
 * a split point: it continues the same subject, so those triples are connected
 * by definition.
 * @param {string} body
 * @returns {string[]}
 */
function splitStatements(body) {
  const out = [];
  let cur = "";
  let depth = 0;
  let inStr = false;
  let quote = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (inStr) {
      cur += c;
      if (c === quote && body[i - 1] !== "\\") inStr = false;
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = true;
      quote = c;
      cur += c;
      continue;
    }
    if (c === "(" || c === "{" || c === "[") depth++;
    if (c === ")" || c === "}" || c === "]") depth--;
    if (
      c === "." &&
      depth === 0 &&
      !(/\d/.test(body[i - 1] ?? "") && /\d/.test(body[i + 1] ?? ""))
    ) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean);
}

/**
 * Find every `OPTIONAL { … }` block, matching braces so nested blocks survive.
 * @param {string} query
 * @returns {{body: string, index: number}[]}
 */
function findOptionalBlocks(query) {
  const blocks = [];
  const re = /\bOPTIONAL\s*\{/gi;
  let m;
  while ((m = re.exec(query)) !== null) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < query.length && depth > 0; i++) {
      if (query[i] === "{") depth++;
      else if (query[i] === "}") depth--;
    }
    if (depth === 0) blocks.push({ body: query.slice(start, i - 1), index: m.index });
  }
  return blocks;
}

function variablesIn(text) {
  return new Set((text.match(/\?[A-Za-z_][A-Za-z0-9_]*/g) ?? []));
}

/**
 * Group statements into components that share at least one variable.
 * @param {string[]} statements
 * @returns {string[][]}
 */
function connectedComponents(statements) {
  const vars = statements.map(variablesIn);
  const parent = statements.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < statements.length; i++) {
    for (let j = i + 1; j < statements.length; j++) {
      if ([...vars[i]].some((v) => vars[j].has(v))) parent[find(i)] = find(j);
    }
  }
  const groups = new Map();
  statements.forEach((s, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(s);
  });
  return [...groups.values()];
}

// Lines that may legally follow the label service inside/after the WHERE clause.
const TAIL_RE =
  /^\s*(\}|\)|ORDER\s+BY\b|GROUP\s+BY\b|HAVING\b|LIMIT\b|OFFSET\b|BINDINGS\b|VALUES\b)/i;

/**
 * Rule: `SERVICE wikibase:label` must be the last pattern in the WHERE clause.
 * @param {string[]} lines
 * @returns {string[]}
 */
function checkLabelServiceLast(lines) {
  // Comment-stripped: a comment that only talks about the label service, in a
  // query that labels by hand, is not a label service call.
  const svc = lines.findIndex((l) => /SERVICE\s+wikibase:label/i.test(stripComment(l)));
  if (svc === -1) return [];
  // Skip the service's own body, which may span several lines when it names
  // its label variables explicitly.
  let depth = 0;
  let end = svc;
  for (; end < lines.length; end++) {
    for (const c of stripComment(lines[end])) {
      if (c === "{") depth++;
      else if (c === "}") depth--;
    }
    if (depth <= 0) break;
  }
  const offenders = [];
  for (let i = end + 1; i < lines.length; i++) {
    const line = stripComment(lines[i]).trim();
    if (!line || TAIL_RE.test(line)) continue;
    offenders.push(`line ${i + 1}: ${line}`);
  }
  return offenders.length
    ? [
        "SERVICE wikibase:label must be the last pattern in the WHERE clause " +
          `(WDQS v2 places its rdfs:label lookups from what it sees before it); ` +
          `found ${offenders.length} pattern(s) after it, first is ${offenders[0]}`,
      ]
    : [];
}

/**
 * Rule: an OPTIONAL body must not contain patterns that share no variable —
 * QLever (WDQS v2) materialises the cross product of the two relations.
 * @param {string} query
 * @returns {string[]}
 */
function checkOptionalsConnected(query) {
  const errors = [];
  for (const { body } of findOptionalBlocks(query)) {
    const statements = splitStatements(body).filter((s) => variablesIn(s).size);
    if (statements.length < 2) continue;
    const groups = connectedComponents(statements);
    if (groups.length > 1) {
      errors.push(
        `OPTIONAL { ${statements.join(" . ")} } holds ${groups.length} pattern groups ` +
          `that share no variable — split it into one OPTIONAL per group ` +
          `(QLever materialises the cross product)`,
      );
    }
  }
  return errors;
}

/**
 * Rule: the same OPTIONAL body must not appear twice — that is the per-UNION-arm
 * duplication that should be hoisted below the UNION instead.
 * @param {string} query
 * @returns {string[]}
 */
function checkNoDuplicateOptionals(query) {
  const seen = new Map();
  for (const { body } of findOptionalBlocks(query)) {
    const key = splitStatements(body).join(" . ");
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return [...seen.entries()]
    .filter(([, n]) => n > 1)
    .map(
      ([key, n]) =>
        `OPTIONAL { ${key} } appears ${n} times — hoist a single copy below the ` +
        `UNION instead of repeating it per arm`,
    );
}

/**
 * Rule: the label service's language list must include "mul". Wikidata
 * stores many names once, language-independently, as a "mul" label (Q42's
 * "Douglas Adams" is one); without it those items show up as bare IDs.
 * @param {string} query - Comment-stripped query
 * @returns {string[]}
 */
function checkLabelLanguages(query) {
  const errors = [];
  for (const m of query.matchAll(/wikibase:language\s+"([^"]*)"/g)) {
    const languages = m[1].split(",").map((l) => l.trim());
    if (!languages.includes("mul")) {
      errors.push(
        `SERVICE wikibase:label languages "${m[1]}" lack "mul" — items named only by a ` +
          `language-independent label (e.g. Q42) would show their ID; use e.g. "[AUTO_LANGUAGE],mul,en"`,
      );
    }
  }
  return errors;
}

/**
 * Find every `<keyword> … { … }` / `<keyword> ( … )` block, matching the
 * bracket that follows the keyword. Returns [start, end) ranges.
 * @param {string} query
 * @param {RegExp} re - Global regex ending at the opening bracket
 * @returns {[number, number][]}
 */
function bracketRanges(query, re) {
  const ranges = [];
  let m;
  while ((m = re.exec(query)) !== null) {
    const open = query[m.index + m[0].length - 1];
    const close = open === "(" ? ")" : "}";
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < query.length && depth > 0; i++) {
      if (query[i] === open) depth++;
      else if (query[i] === close) depth--;
    }
    ranges.push([m.index, i]);
  }
  return ranges;
}

function cutRanges(text, ranges) {
  let out = text;
  for (const [a, b] of [...ranges].sort((x, y) => y[0] - x[0])) {
    out = out.slice(0, a) + " " + out.slice(b);
  }
  return out;
}

/**
 * Rule: every `?xLabel` / `?xDescription` / `?xAltLabel` the query projects
 * needs its `?x` bound by a triple pattern. WDQS v2 turns a label lookup for
 * a variable that is never bound — selected by mistake, or computed by a BIND
 * that can come out unbound — into a join against every labelled entity, and
 * the query times out (Blazegraph silently returned nothing).
 * @param {string} query - Comment-stripped query
 * @returns {string[]}
 */
function checkLabelTargetsBound(query) {
  if (!/SERVICE\s+wikibase:label/i.test(query)) return [];
  const select = /\bSELECT\b/i.exec(query);
  if (!select) return [];
  const brace = query.indexOf("{", select.index);
  if (brace === -1) return [];
  // Variables introduced as `(… AS ?x)` are computed, not looked up.
  const head = query.slice(select.index, brace).replace(/\bAS\s+\?[A-Za-z_][A-Za-z0-9_]*/gi, " ");
  const body = cutRanges(query.slice(brace), [
    ...bracketRanges(query.slice(brace), /\bBIND\s*\(/gi),
    ...bracketRanges(query.slice(brace), /\bSERVICE\s+wikibase:label\s*\{/gi),
  ]);
  // A `…Label` the query assigns itself (`BIND("Birth" AS ?edgeLabel)`) is
  // not looked up either.
  const assigned = new Set([...query.matchAll(/\bAS\s+(\?[A-Za-z_][A-Za-z0-9_]*)/gi)].map((m) => m[1]));
  const errors = [];
  for (const v of variablesIn(head)) {
    const m = /^\?([A-Za-z_][A-Za-z0-9_]*?)(AltLabel|Label|Description)$/.exec(v);
    if (!m || !m[1] || assigned.has(v)) continue;
    if (new RegExp(`\\?${m[1]}(?![A-Za-z0-9_])`).test(body)) continue;
    errors.push(
      `${v} is selected, but ?${m[1]} is not bound by any triple pattern — WDQS v2 then ` +
        `looks up labels for every entity and times out; label a variable the WHERE clause binds`,
    );
  }
  return errors;
}

/**
 * Run every SPARQL portability check over one query template's lines.
 * @param {string[]} lines - The `template` array of a query template
 * @returns {string[]} Human-readable problems; empty means clean.
 */
export function checkSparql(lines) {
  const query = lines.map(stripComment).join("\n");
  return [
    ...checkLabelServiceLast(lines),
    ...checkOptionalsConnected(query),
    ...checkNoDuplicateOptionals(query),
    ...checkLabelLanguages(query),
    ...checkLabelTargetsBound(query),
  ];
}
