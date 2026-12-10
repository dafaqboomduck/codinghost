// Unit tests for the C runner in src/js/c-runner.js.
// Runs the worker code under Node with the vendored compiler in app/c/ (npm run vendor:c).
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

// Node 18 has no global crypto; the WASI shim uses it for random_get, as a browser worker would.
globalThis.crypto ??= webcrypto;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(path.join(root, "src/js/c-runner.js"), "utf8");
const dbg = { log() {} };
const location = { href: "http://localhost/codinghost.html" };
const { cWasi, cTrapMessage, cWorkerMain, cHarnessSource, cRunner, C_RESULT_FD } = new Function(
  "dbg", "location", "RUN_TIMEOUT_MS", "LOAD_TIMEOUT_MS",
  src + "\nreturn { cWasi, cTrapMessage, cWorkerMain, cHarnessSource, cRunner, C_RESULT_FD };",
)(dbg, location, 5000, 90000);

let ccModule, sysroot;
before(async () => {
  ccModule = await WebAssembly.compile(readFileSync(path.join(root, "app/c/cc.wasm")));
  const json = JSON.parse(readFileSync(path.join(root, "app/c/sysroot.json"), "utf8"));
  sysroot = Object.entries(json).map(([p, b64]) => [p, new Uint8Array(Buffer.from(b64, "base64"))]);
});

// Same steps as cRunner.run, without the Worker: compile, run each test, collect.
async function run(code, fn, tests) {
  const messages = [];
  const { source } = cHarnessSource(code, fn, tests);
  await cWorkerMain({ ccModule, sysroot, source, testCount: tests.length }, (m) => messages.push(m), cWasi, cTrapMessage, C_RESULT_FD);
  return cRunner.collect(fn, tests, messages, code.replace(/\n$/, "").split("\n").length);
}

const add = [
  { args_c: "2, 3", expected_c: "5", hidden: false },
  { args_c: "-1, 1", expected_c: "0", hidden: true },
];

test("correct solution passes every test", async () => {
  const r = await run("int add(int a, int b) {\n  return a + b;\n}\n", "add", add);
  assert.equal(r.error, null);
  assert.deepEqual(r.results.map((x) => x.status), ["pass", "pass"]);
  assert.equal(r.results[1].hidden, true);
  assert.equal(r.results[0].args, "2, 3");
  assert.equal(r.results[0].actual, "5");
});

test("wrong value is a fail with actual and expected", async () => {
  const r = await run("int add(int a, int b) { return a - b; }", "add", add);
  assert.equal(r.results[0].status, "fail");
  assert.equal(r.results[0].actual, "-1");
  assert.equal(r.results[0].expected, "5");
});

test("return types: double with tolerance, strings, bool, char, unsigned, long long", async () => {
  const code = `#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <stdbool.h>
double avg(int *a, int n) { double s = 0; for (int i = 0; i < n; i++) s += a[i]; return s / n; }
char *greet(const char *name) { char *s = malloc(64); snprintf(s, 64, "Hi \\"%s\\"", name); return s; }
bool is_even(int n) { return n % 2 == 0; }
char first(const char *s) { return s[0]; }
unsigned int big(void) { return 4000000000u; }
long long sq(long long x) { return x * x; }
`;
  const cases = [
    ["avg", "(int[]){1, 2, 4}, 3", "7.0 / 3", "pass", "2.33333333333333"],
    ["avg", "(int[]){1, 2}, 2", "1.4", "fail", "1.5"],
    ["greet", '"Bo"', '"Hi \\"Bo\\""', "pass", '"Hi \\"Bo\\""'],
    ["is_even", "3", "false", "pass", "false"],
    ["first", '"zed"', "'z'", "pass", "'z'"],
    ["big", "", "4000000000u", "pass", "4000000000"],
    ["sq", "3000000000LL", "9000000000000000000LL", "pass", "9000000000000000000"],
  ];
  for (const [fn, args_c, expected_c, status, actual] of cases) {
    const r = await run(code, fn, [{ args_c, expected_c }]);
    assert.equal(r.error, null, fn + ": " + r.error);
    assert.equal(r.results[0].status, status, fn);
    assert.equal(r.results[0].actual, actual, fn);
  }
});

test("each test runs in a fresh instance: globals and crashes do not carry over", async () => {
  const code = "int calls = 0;\nint count(int x) { calls++; return calls + x; }\n";
  const r = await run(code, "count", [{ args_c: "0", expected_c: "1" }, { args_c: "0", expected_c: "1" }]);
  assert.deepEqual(r.results.map((x) => x.status), ["pass", "pass"]);
  const crash = await run("int f(int d) { return 10 / d; }", "f", [{ args_c: "0", expected_c: "0" }, { args_c: "5", expected_c: "2" }]);
  assert.equal(crash.results[0].status, "error");
  assert.match(crash.results[0].message, /division by zero/);
  assert.equal(crash.results[1].status, "pass");
});

test("bad pointer, deep recursion and exit() are errors with C-style messages", async () => {
  const oob = await run("int f(int i) { int *p = (int *)0x7fffffff; return p[i]; }", "f", [{ args_c: "0", expected_c: "0" }]);
  assert.match(oob.results[0].message, /^Segmentation fault/);
  const deep = await run("int f(int n) { char buf[512]; buf[0] = (char)n; return f(n + 1) + buf[0]; }", "f", [{ args_c: "0", expected_c: "0" }]);
  assert.equal(deep.results[0].status, "error");
  const quit = await run("#include <stdlib.h>\nint f(int n) { exit(3); }", "f", [{ args_c: "0", expected_c: "0" }]);
  assert.match(quit.results[0].message, /exited with code 3/);
});

test("printf output is kept, including output printed before a crash", async () => {
  const r = await run('#include <stdio.h>\nint f(int d) { printf("d=%d", d); return 1 / d; }', "f", [{ args_c: "2", expected_c: "0" }, { args_c: "0", expected_c: "0" }]);
  assert.equal(r.stdout, "d=2d=0");
  assert.equal(r.results[0].status, "pass");
  assert.equal(r.results[1].status, "error");
});

test("compile error in the learner's code points at their line", async () => {
  const r = await run("int add(int a, int b) {\n  int s = a + b\n  return s;\n}\n", "add", add);
  assert.equal(r.results.length, 0);
  assert.equal(r.error_line, 3);
  assert.match(r.error, /`;' expected\n    at line 3 of solution.c/);
});

test("missing function and bad test definitions are reported as such", async () => {
  const missing = await run("int plus(int a, int b) { return a + b; }", "add", add);
  assert.equal(missing.error, "error: define a function named 'add'");
  const badTest = await run("int add(int a, int b) { return a + b; }", "add", [{ args_c: "1, 2, 3", expected_c: "6" }]);
  assert.match(badTest.error, /^Bad test definition \(test 1\)/);
});

test("learner may define main; the harness's main runs instead", async () => {
  const code = '#include <stdio.h>\nint add(int a, int b) { return a + b; }\nint main(void) { printf("mine\\n"); return 1; }\n';
  const r = await run(code, "add", add);
  assert.equal(r.error, null);
  assert.equal(r.stdout, "");
  assert.deepEqual(r.results.map((x) => x.status), ["pass", "pass"]);
});

test("warnings in the learner's code reach stderr", async () => {
  const r = await run("int add(int a, int b) { if (a) return a + b; }", "add", [{ args_c: "1, 2", expected_c: "3" }]);
  assert.match(r.stderr, /^solution\.c:1: warning: `return' required/);
});

test("limits.h and puts(\"\") fixes are in the vendored libc", async () => {
  const code = '#include <stdio.h>\n#include <limits.h>\nint f(void) { printf("%d %u %d|", INT_MIN, UINT_MAX, 7); puts(""); return 0; }';
  const r = await run(code, "f", [{ args_c: "", expected_c: "0" }]);
  assert.equal(r.stdout, "-2147483648 4294967295 7|\n");
});

test("tests may use true, false and NULL without the learner including headers", async () => {
  const r = await run("int pos(int x) { return x > 0; }\nchar *nothing(void) { return 0; }", "pos", [{ args_c: "3", expected_c: "true" }]);
  assert.equal(r.error, null);
  const n = await run("char *nothing(void) { return 0; }", "nothing", [{ args_c: "", expected_c: "NULL" }]);
  assert.equal(n.results[0].status, "pass");
  assert.equal(n.results[0].actual, "NULL");
});

test("learner code that includes every header still compiles with the harness's prototypes", async () => {
  const headers = ["stdio", "stdlib", "string", "ctype", "math", "stdbool", "stdint", "inttypes", "limits", "float", "stddef", "stdarg", "assert", "errno", "time", "unistd"];
  const code = headers.map((h) => "#include <" + h + ".h>").join("\n") + "\nint add(int a, int b) { return a + b; }\n";
  const r = await run(code, "add", add);
  assert.equal(r.error, null);
});

test("$ patterns in a test's string stay literal", async () => {
  const r = await run("const char *echo(const char *s) { return s; }", "echo", [{ args_c: '"a$&b$\'c"', expected_c: '"a$&b$\'c"' }]);
  assert.equal(r.results[0].status, "pass");
  assert.equal(r.results[0].actual, '"a$&b$\'c"');
});

test("sample C plan: reference solutions pass, repairs pass, starter code fails", async () => {
  const plan = JSON.parse(readFileSync(path.join(root, "app/dev/sample-plan-c.json"), "utf8"));
  const broken = new Set(["ex3"]); // deliberate test bug for the repair path in the dev shim
  for (const ex of plan.exercises) {
    const r = await run(ex.reference_solution, ex.function_name, ex.tests);
    const ok = r.error === null && r.results.every((x) => x.status === "pass");
    assert.equal(ok, !broken.has(ex.id), ex.id + ": " + JSON.stringify(r));
    const s = await run(ex.starter_code, ex.function_name, ex.tests);
    assert.equal(s.error, null, ex.id + " starter compiles: " + s.error);
    assert.ok(s.results.some((x) => x.status !== "pass"), ex.id + " starter fails a test");
  }
  for (const ex of Object.values(plan._dev_repairs)) {
    const r = await run(ex.reference_solution, ex.function_name, ex.tests);
    assert.ok(r.error === null && r.results.every((x) => x.status === "pass"), "repair " + ex.id + ": " + JSON.stringify(r));
  }
});

test("calling printf without its #include says which header to add", async () => {
  const r = await run('int add(int a, int b) {\n    printf("%d", a);\n    return a + b;\n}\n', "add", add);
  assert.equal(r.error_line, 2);
  assert.match(r.error, /`printf' undeclared/);
  assert.match(r.error, /add #include <stdio\.h> at the top of your code\.$/);
});

test("a missing closing brace points at the end of the learner's code, not the harness", async () => {
  const r = await run("int add(int a, int b) {\n    return a + b;\n", "add", add);
  assert.match(r.error, /^error: the code ends before something is closed/);
  assert.equal(r.error_line, 2);
  const hashIf = await run("#if 1\nint add(int a, int b) { return a + b; }\n", "add", add);
  assert.match(hashIf.error, /ends before something is closed/);
});

test("standard functions xcc lacks say so, instead of suggesting the header", async () => {
  const r = await run("#include <math.h>\ndouble big(double a, double b) { return fmax(a, b); }", "big", [{ args_c: "1.0, 2.0", expected_c: "2.0" }]);
  assert.match(r.error, /fmax is not available in this C compiler's library: pick the larger value/);
  assert.doesNotMatch(r.error, /add #include/);
});

test("a type name used without its header gets the include hint too", async () => {
  const r = await run("bool pos(int a) { return a > 0; }", "pos", [{ args_c: "1", expected_c: "true" }]);
  assert.match(r.error, /bool is declared in <stdbool\.h>/);
});

test("(char[]){\"...\"} arguments are writable, full-size strings", async () => {
  const code = "char *rev(char *s) {\n    int n = 0;\n    while (s[n]) n++;\n    for (int i = 0; i < n / 2; i++) { char c = s[i]; s[i] = s[n - 1 - i]; s[n - 1 - i] = c; }\n    return s;\n}\n";
  const r = await run(code, "rev", [{ args_c: '(char[]){"hello"}', expected_c: '"olleh"' }, { args_c: '(char[]){"a"}', expected_c: '"a"' }]);
  assert.equal(r.error, null);
  assert.deepEqual(r.results.map((x) => x.status), ["pass", "pass"]);
});

test("printf handles the h and hh length modifiers", async () => {
  const r = await run('#include <stdio.h>\nint f(void) { short s = -5; char c = 7; printf("%hd %hhd %s %d %hhu", s, c, "ok", 42, 300); return 0; }', "f", [{ args_c: "", expected_c: "0" }]);
  assert.equal(r.stdout, "-5 7 ok 42 44");
});

test("limits.h constants work in tests without the learner including it", async () => {
  const r = await run("unsigned int wrap(unsigned int x) { return x - 1; }", "wrap", [{ args_c: "0", expected_c: "UINT_MAX" }]);
  assert.equal(r.error, null);
  assert.equal(r.results[0].status, "pass");
});

test("function names t, argc and argv do not clash with the harness", async () => {
  for (const name of ["t", "argc", "argv", "p"]) {
    const r = await run("int " + name + "(int x) { return x + 1; }", name, [{ args_c: "1", expected_c: "2" }]);
    assert.equal(r.error, null, name + ": " + r.error);
  }
});

test("char results show as a letter or a number, matching how expected_c is written", async () => {
  const code = "#include <stdint.h>\nint8_t inc8(int8_t x) { return x + 1; }\nchar next(char c) { return c + 1; }\n";
  const n = await run(code, "inc8", [{ args_c: "64", expected_c: "66" }]);
  assert.equal(n.results[0].actual, "65");
  const c = await run(code, "next", [{ args_c: "'a'", expected_c: "'c'" }]);
  assert.equal(c.results[0].actual, "'b'");
});
