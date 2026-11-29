import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { checkSparql } from "../scripts/check-sparql.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

/** Assert that the checks reject `lines`, and that the reason mentions `hint`. */
function rejects(lines, hint) {
  const errors = checkSparql(lines);
  assert.ok(errors.length > 0, `expected a problem, got none for:\n${lines.join("\n")}`);
  assert.ok(
    errors.some((e) => e.includes(hint)),
    `expected a problem mentioning "${hint}", got: ${JSON.stringify(errors)}`,
  );
}

function accepts(lines) {
  assert.deepEqual(checkSparql(lines), []);
}

test("the label service must ask for mul labels", () => {
  rejects(
    [
      "SELECT ?x ?xLabel WHERE {",
      "  ?x wdt:P31 wd:Q5.",
      '  SERVICE wikibase:label { bd:serviceParam wikibase:language "[AUTO_LANGUAGE],en". }',
      "}",
    ],
    'lack "mul"',
  );
  accepts([
    "SELECT ?x ?xLabel WHERE {",
    "  ?x wdt:P31 wd:Q5.",
    '  SERVICE wikibase:label { bd:serviceParam wikibase:language "[AUTO_LANGUAGE],mul,en". }',
    "}",
  ]);
  // A comment mentioning the label service is not a call.
  accepts(["# wikibase:language \"en\" is not used here", "SELECT ?x WHERE { ?x wdt:P31 wd:Q5. }"]);
});

test("the label service must be the last pattern in the WHERE clause", () => {
  rejects(
    [
      "SELECT ?x WHERE {",
      '  SERVICE wikibase:label { bd:serviceParam wikibase:language "mul,en". }',
      "  ?x wdt:P31 wd:Q5.",
      "}",
    ],
    "must be the last pattern",
  );

  accepts([
    "SELECT ?x WHERE {",
    "  ?x wdt:P31 wd:Q5.",
    '  SERVICE wikibase:label { bd:serviceParam wikibase:language "mul,en". }',
    "}",
  ]);
});

test("solution modifiers and comments may follow the label service", () => {
  accepts([
    "SELECT ?x ?date WHERE {",
    "  ?x wdt:P569 ?date.",
    '  SERVICE wikibase:label { bd:serviceParam wikibase:language "mul,en". }',
    "  # trailing comments are not patterns",
    "}",
    "ORDER BY DESC(?date)",
    "LIMIT 100",
  ]);
});

test("a query without a label service is not second-guessed", () => {
  accepts(["SELECT ?x WHERE {", "  ?x wdt:P31 wd:Q5.", "}"]);
});

test("a comment naming the label service is not a label service call", () => {
  // seatingChain labels by hand and says so in a comment above the patterns
  // that do it; that comment must not be read as the service itself.
  accepts([
    "SELECT ?x ?xLabel WHERE {",
    "  ?x wdt:P31 wd:Q5.",
    "  # labelled by hand rather than by SERVICE wikibase:label",
    "  OPTIONAL { ?x rdfs:label ?xLabel. FILTER(LANG(?xLabel) = \"en\") }",
    "}",
  ]);
});

test("an OPTIONAL holding two unconnected patterns is rejected", () => {
  // The example from TEMPLATE_GUIDE.md: QLever materialises the cross product of two
  // 6M-row relations.
  rejects(
    [
      "SELECT ?a ?b WHERE {",
      "  ?a wdt:P31 ?b.",
      "  OPTIONAL { ?node wdt:P18 ?nodeImage. ?childNode wdt:P18 ?childImage. }",
      "}",
    ],
    "share no variable",
  );
});

test("one OPTIONAL per pattern is accepted", () => {
  accepts([
    "SELECT ?a ?b WHERE {",
    "  ?a wdt:P31 ?b.",
    "  OPTIONAL { ?node wdt:P18 ?nodeImage. }",
    "  OPTIONAL { ?childNode wdt:P18 ?childImage. }",
    "}",
  ]);
});

test("patterns joined by a shared variable stay one OPTIONAL", () => {
  accepts([
    "SELECT ?item ?housenumber WHERE {",
    "  ?item wdt:P669 wd:Q1.",
    "  OPTIONAL {",
    "    ?item p:P669 ?number.",
    "    ?number pq:P670 ?housenumber.",
    "  }",
    "}",
  ]);
});

test("a semicolon continuation is not read as a second pattern", () => {
  accepts([
    "SELECT ?w WHERE {",
    "  ?w wdt:P31 wd:Q5.",
    "  OPTIONAL {",
    "    ?w wdt:P569 ?born;",
    "      wdt:P570 ?died.",
    "  }",
    "}",
  ]);
});

test("a BIND that consumes the pattern's variable keeps the block connected", () => {
  accepts([
    "SELECT ?work ?url WHERE {",
    "  ?work wdt:P31 wd:Q5.",
    "  OPTIONAL {",
    "    ?work wdt:P10626 ?id.",
    '    BIND(IRI(CONCAT("https://www.deckenmalerei.eu/", ?id)) AS ?url)',
    "  }",
    "}",
  ]);
});

test("decimals and dotted IRIs do not split a pattern", () => {
  accepts([
    "SELECT ?p WHERE {",
    "  ?p wdt:P625 ?coord.",
    "  OPTIONAL {",
    '    ?p wdt:P2044 ?elev.',
    "    FILTER(?elev > 1.5)",
    "  }",
    "}",
  ]);
});

test("the same OPTIONAL repeated per UNION arm is rejected", () => {
  rejects(
    [
      "SELECT ?place WHERE {",
      "  {",
      "    wd:Q64 wdt:P190 ?place.",
      "    OPTIONAL { ?place wdt:P18 ?image. }",
      "  }",
      "  UNION",
      "  {",
      "    wd:Q64 wdt:P47 ?place.",
      "    OPTIONAL { ?place wdt:P18 ?image. }",
      "  }",
      "}",
    ],
    "hoist a single copy",
  );
});

test("every shipped query template satisfies the portability rules", async () => {
  const dir = path.join(repoRoot, "templates", "queries");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
  assert.ok(files.length > 0, "no query templates found");

  const problems = [];
  for (const file of files) {
    const tpl = JSON.parse(await readFile(path.join(dir, file), "utf8"));
    for (const error of checkSparql(tpl.template)) {
      problems.push(`${file}: ${error}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("a multi-line label service block still counts as last", () => {
  accepts([
    "SELECT ?x ?xLabel WHERE {",
    "  ?x wdt:P31 wd:Q5.",
    "  SERVICE wikibase:label {",
    '    bd:serviceParam wikibase:language "mul,en".',
    "    ?x rdfs:label ?xLabel.",
    "  }",
    "}",
    "LIMIT 10",
  ]);
  rejects(
    [
      "SELECT ?x ?xLabel WHERE {",
      "  SERVICE wikibase:label {",
      '    bd:serviceParam wikibase:language "mul,en".',
      "  }",
      "  ?x wdt:P31 wd:Q5.",
      "}",
    ],
    "must be the last pattern",
  );
});

test("labelled variables must be bound by a triple pattern", () => {
  const svc = '  SERVICE wikibase:label { bd:serviceParam wikibase:language "[AUTO_LANGUAGE],mul,en". }';
  // The shipped artworks template: ?creator was never bound, and WDQS v2
  // labelled every entity instead.
  rejects(
    ["SELECT ?item ?creator ?creatorLabel ?image WHERE {", "  ?item wdt:P170 wd:Q1.", svc, "}"],
    "?creatorLabel is selected, but ?creator is not bound",
  );
  // A BIND result that can be unbound has the same effect (old seatingOrder).
  rejects(
    [
      "SELECT ?participant ?participantLabel WHERE {",
      "  wd:Q1 wdt:P710 ?value.",
      '  BIND(IF(STRSTARTS(STR(?value), "http://www.wikidata.org/entity/"), ?value, ?unnamed) AS ?participant)',
      svc,
      "}",
    ],
    "?participant is not bound",
  );
  // Explicit label triples do not count as binding the labelled variable.
  rejects(
    [
      "SELECT ?x ?xLabel WHERE {",
      "  wd:Q1 wdt:P31 ?y.",
      '  SERVICE wikibase:label { bd:serviceParam wikibase:language "mul,en". ?x rdfs:label ?xLabel. }',
      "}",
    ],
    "?x is not bound",
  );
  accepts(["SELECT ?item ?itemLabel ?itemDescription WHERE {", "  ?item wdt:P170 wd:Q1.", svc, "}"]);
  // Labels used inside SELECT expressions, computed columns named …Label.
  accepts([
    "SELECT (IF(BOUND(?v), ?vLabel, ?u) AS ?participantLabel) (COALESCE(?aLabel, ?bLabel) AS ?roleLabel) WHERE {",
    "  wd:Q1 wdt:P710 ?v.",
    "  OPTIONAL { wd:Q1 wdt:P1 ?a. }",
    "  OPTIONAL { wd:Q1 wdt:P2 ?b. }",
    '  SERVICE wikibase:label { bd:serviceParam wikibase:language "mul,en". ?v rdfs:label ?vLabel. }',
    "}",
  ]);
  // No label service: nothing to look up.
  accepts(["SELECT ?xLabel WHERE { wd:Q1 rdfs:label ?xLabel. }"]);
});

test("a …Label variable the query assigns itself is not a label lookup", () => {
  accepts([
    "SELECT ?item ?edgeLabel WHERE {",
    "  ?item wdt:P170 wd:Q1.",
    '  BIND("Artwork" AS ?edgeLabel)',
    '  SERVICE wikibase:label { bd:serviceParam wikibase:language "mul,en". }',
    "}",
  ]);
});
