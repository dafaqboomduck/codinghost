// cRunner: C exercises. xcc's compiler (c/cc.wasm) compiles the learner's code plus a generated
// test harness to WebAssembly inside a fresh Web Worker; each test then runs in its own instance.

// Minimal in-memory WASI (preview1): only the calls cc.wasm and the programs it builds import.
// Copied into the worker source with toString(), so it may only use its arguments and globals.
// files: Map of absolute path -> Uint8Array; "/" is the one preopened directory (fd 3).
// Writes to resultFd go to onResult instead of a file: the harness reports each test there,
// apart from the learner's own stdout.
function cWasi({ args, files, onStdout, onStderr, onResult, resultFd }) {
  const E = { SUCCESS: 0, BADF: 8, EXIST: 20, NOENT: 44 };
  const enc = new TextEncoder();
  const EXIT = {}; // thrown by proc_exit; carries the code
  let memory = null;
  // An open fd holds a node { data } rather than a path: wcc unlinks its temp file while it is
  // still open and keeps writing to it.
  const fds = new Map();
  const nodes = new Map();
  let nextFd = 4;
  const view = () => new DataView(memory.buffer);
  const u8 = () => new Uint8Array(memory.buffer);
  const str = (ptr, len) => new TextDecoder().decode(u8().subarray(ptr, ptr + len));

  function resolve(rel) {
    const parts = [];
    for (const p of rel.split("/")) {
      if (!p || p === ".") continue;
      if (p === "..") parts.pop(); else parts.push(p);
    }
    return "/" + parts.join("/");
  }
  const isDir = (path) => path === "/" || [...files.keys()].some((k) => k.startsWith(path + "/"));
  function nodeOf(path) {
    if (!files.has(path)) return null;
    if (!nodes.has(path)) nodes.set(path, { data: files.get(path) });
    return nodes.get(path);
  }
  function iovs(ptr, n) {
    const v = view(), out = [];
    for (let i = 0; i < n; i++) out.push([v.getUint32(ptr + i * 8, true), v.getUint32(ptr + i * 8 + 4, true)]);
    return out;
  }
  function filestat(ptr, size, dir) {
    const v = view();
    for (let i = 0; i < 64; i += 4) v.setUint32(ptr + i, 0, true);
    v.setUint8(ptr + 16, dir ? 3 : 4); // filetype: directory or regular_file
    v.setBigUint64(ptr + 32, BigInt(size), true);
    return E.SUCCESS;
  }

  const imports = {
    args_sizes_get(countPtr, sizePtr) {
      view().setUint32(countPtr, args.length, true);
      view().setUint32(sizePtr, args.reduce((n, a) => n + enc.encode(a).length + 1, 0), true);
      return E.SUCCESS;
    },
    args_get(ptrs, buf) {
      for (const a of args) {
        view().setUint32(ptrs, buf, true);
        ptrs += 4;
        const b = enc.encode(a + "\0");
        u8().set(b, buf);
        buf += b.length;
      }
      return E.SUCCESS;
    },
    environ_sizes_get(countPtr, sizePtr) { view().setUint32(countPtr, 0, true); view().setUint32(sizePtr, 0, true); return E.SUCCESS; },
    environ_get() { return E.SUCCESS; },
    random_get(ptr, len) { crypto.getRandomValues(u8().subarray(ptr, ptr + len)); return E.SUCCESS; },
    clock_time_get(id, precision, out) { view().setBigUint64(out, BigInt(Math.round(performance.now() * 1e6)), true); return E.SUCCESS; },
    proc_exit(code) { EXIT.code = code; throw EXIT; },
    fd_prestat_get(fd, ptr) {
      if (fd !== 3) return E.BADF;
      view().setUint8(ptr, 0);
      view().setUint32(ptr + 4, 1, true);
      return E.SUCCESS;
    },
    fd_prestat_dir_name(fd, ptr) { if (fd !== 3) return E.BADF; u8()[ptr] = 0x2f; return E.SUCCESS; },
    fd_fdstat_get(fd, ptr) {
      if (fd > 3 && !fds.has(fd)) return E.BADF;
      const v = view();
      for (let i = 0; i < 24; i += 4) v.setUint32(ptr + i, 0, true);
      v.setUint8(ptr, fd <= 2 ? 2 : fd === 3 || fds.get(fd).dir ? 3 : 4);
      return E.SUCCESS;
    },
    path_open(dirFd, dirflags, pathPtr, pathLen, oflags, rightsBase, rightsInherit, fdflags, outFd) {
      const path = resolve(str(pathPtr, pathLen));
      const creat = oflags & 1, directory = oflags & 2, excl = oflags & 4, trunc = oflags & 8;
      const exists = files.has(path);
      if (directory || (!exists && isDir(path))) {
        if (!isDir(path)) return E.NOENT;
        fds.set(nextFd, { dir: true });
      } else {
        if (exists && creat && excl) return E.EXIST;
        if (!exists && !creat) return E.NOENT;
        if (!exists || trunc) {
          files.set(path, new Uint8Array(0));
          nodes.set(path, { data: files.get(path) });
        }
        fds.set(nextFd, { path, node: nodeOf(path), pos: 0, append: !!(fdflags & 1) });
      }
      view().setUint32(outFd, nextFd++, true);
      if (nextFd === resultFd) nextFd++; // a real file on resultFd would be read as test results
      return E.SUCCESS;
    },
    fd_close(fd) { return fds.delete(fd) || fd <= 3 ? E.SUCCESS : E.BADF; },
    fd_read(fd, iovPtr, iovCount, outN) {
      let total = 0;
      if (fd !== 0) { // stdin stays empty: exercises take input through arguments
        const f = fds.get(fd);
        if (!f || f.dir) return E.BADF;
        for (const [ptr, len] of iovs(iovPtr, iovCount)) {
          const chunk = f.node.data.subarray(f.pos, f.pos + len);
          u8().set(chunk, ptr);
          f.pos += chunk.length;
          total += chunk.length;
          if (chunk.length < len) break;
        }
      }
      view().setUint32(outN, total, true);
      return E.SUCCESS;
    },
    fd_write(fd, iovPtr, iovCount, outN) {
      let total = 0;
      const chunks = iovs(iovPtr, iovCount).map(([ptr, len]) => { total += len; return u8().slice(ptr, ptr + len); });
      if (fd === 1 || fd === 2 || (resultFd && fd === resultFd)) {
        const sink = fd === 1 ? onStdout : fd === 2 ? onStderr : onResult;
        for (const c of chunks) sink(c);
      } else {
        const f = fds.get(fd);
        if (!f || f.dir) return E.BADF;
        let data = f.node.data;
        if (f.append) f.pos = data.length;
        for (const c of chunks) {
          if (f.pos + c.length > data.length) {
            const grown = new Uint8Array(Math.max(f.pos + c.length, data.length * 2));
            grown.set(data);
            data = grown.subarray(0, f.pos + c.length);
          }
          data.set(c, f.pos);
          f.pos += c.length;
        }
        f.node.data = data;
        if (nodes.get(f.path) === f.node) files.set(f.path, data);
      }
      view().setUint32(outN, total, true);
      return E.SUCCESS;
    },
    fd_seek(fd, offset, whence, outPos) {
      const f = fds.get(fd);
      if (!f || f.dir) return fd <= 2 ? E.SUCCESS : E.BADF;
      const base = whence === 0 ? 0 : whence === 1 ? f.pos : f.node.data.length;
      f.pos = Number(BigInt(base) + BigInt(offset));
      view().setBigUint64(outPos, BigInt(f.pos), true);
      return E.SUCCESS;
    },
    fd_filestat_get(fd, ptr) {
      if (fd <= 2) return filestat(ptr, 0, false);
      if (fd === 3) return filestat(ptr, 0, true);
      const f = fds.get(fd);
      if (!f) return E.BADF;
      return filestat(ptr, f.dir ? 0 : f.node.data.length, !!f.dir);
    },
    path_filestat_get(dirFd, flags, pathPtr, pathLen, ptr) {
      const path = resolve(str(pathPtr, pathLen));
      if (files.has(path)) return filestat(ptr, files.get(path).length, false);
      return isDir(path) ? filestat(ptr, 0, true) : E.NOENT;
    },
    path_unlink_file(dirFd, pathPtr, pathLen) {
      const path = resolve(str(pathPtr, pathLen));
      nodes.delete(path);
      return files.delete(path) ? E.SUCCESS : E.NOENT;
    },
  };

  // A program that imports a call missing here fails with this name, not a vague link error.
  const wasi = new Proxy(imports, {
    get: (target, name) => target[name] || (() => { throw new Error("WASI call not supported: " + String(name)); }),
  });

  return {
    imports: { wasi_snapshot_preview1: wasi },
    // Runs _start. Returns the exit code; a trap (RuntimeError) is rethrown.
    start(instance) {
      memory = instance.exports.memory;
      try {
        instance.exports._start();
        return 0;
      } catch (e) {
        if (e === EXIT) return EXIT.code;
        throw e;
      }
    },
  };
}

// fd the harness writes test results to; any number the program cannot open itself.
const C_RESULT_FD = 9;

// Turns a WebAssembly trap into a message a C learner can act on.
function cTrapMessage(e) {
  const msg = String((e && e.message) || e);
  if (/out of bounds/.test(msg)) return "Segmentation fault: memory access out of bounds (a bad pointer, an array index past the end, or very deep recursion)";
  if (/divide by zero/.test(msg)) return "Floating point exception: integer division by zero";
  if (/integer overflow/.test(msg)) return "Floating point exception: integer overflow in division";
  if (/call stack/i.test(msg)) return "Stack overflow: too much recursion (is there a base case?)";
  if (/unreachable/.test(msg)) return "Program aborted (reached unreachable code)";
  return "RuntimeError: " + msg;
}

// Runs inside the worker (copied with toString()). Compiles once, then runs each test in a fresh
// instance, so a crash or a changed global in one test cannot affect the next.
// Posts { type: "compiled", ok, stderr } and then { type: "test", index, ... } per test.
async function cWorkerMain(msg, post, wasi, trapMessage, resultFd) {
  const { ccModule, sysroot, source, testCount } = msg;
  const files = new Map(sysroot);
  files.set("/tmp/.keep", new Uint8Array(0)); // /tmp must exist: wcc writes temp files there
  files.set("/work/main.c", new TextEncoder().encode(source));
  const dec = new TextDecoder();

  async function exec(module, args, resultFd) {
    const out = [], err = [], res = [];
    const w = wasi({ args, files, resultFd, onStdout: (c) => out.push(c), onStderr: (c) => err.push(c), onResult: (c) => res.push(c) });
    const instance = await WebAssembly.instantiate(module, w.imports);
    const text = (cs) => cs.map((c) => dec.decode(c)).join("");
    let code = null, trap = null;
    try {
      code = w.start(instance);
    } catch (e) {
      trap = trapMessage(e);
      // stdout is buffered inside the program; flush what it printed before the crash.
      try { if (instance.exports.fflush) instance.exports.fflush(0); } catch (e2) { /* memory may be unusable */ }
    }
    return { code, trap, stdout: text(out), stderr: text(err), result: text(res) };
  }

  const cc = await exec(ccModule, ["cc", "--stack-size=1048576", "-e", "fflush", "-o", "/work/a.wasm", "/work/main.c"]);
  const ok = cc.code === 0 && files.has("/work/a.wasm");
  post({ type: "compiled", ok, stderr: cc.stderr + (cc.trap ? "\n" + cc.trap : "") });
  if (!ok) return;
  const module = await WebAssembly.compile(files.get("/work/a.wasm"));
  for (let i = 0; i < testCount; i++) post(Object.assign({ type: "test", index: i }, await exec(module, ["solution", String(i)], resultFd)));
  post({ type: "done" });
}

// The C source for one run: the learner's code, then a main() that runs test argv[1].
// Learner code may define its own main (to try things out); it is renamed so the harness's runs.
// Each test calls fn(args) and passes the value and the expected value to CH_CHECK, which picks
// a comparison by the return type. The harness writes one record to C_RESULT_FD:
// "P" or "F", then a C-style rendering of the actual value.
// Returns { source, userStart }: userStart is the first line of learner code inside source.
function cHarnessSource(code, fnName, tests) {
  const prefix = "#define main ch_learner_main\n#line 1 \"solution.c\"\n";
  const harness = String.raw`
#undef main
#line 1 "harness"
// Tests may use bool, true, false, NULL and INT_MAX-style limits without the learner having
// included their headers. These define only macros and types, so they cannot clash with a
// learner's function.
#include <stdbool.h>
#include <stddef.h>
#include <limits.h>
// Prototypes instead of #include: a header pulled in after the learner's code could clash with
// a function they named the same. These match the libc headers, so including those is fine too.
int snprintf(char *, unsigned long, const char *, ...);
int strcmp(const char *, const char *);
long write(int, const void *, unsigned long);
static char ch_buf[400];
static void ch_report(int pass, const char *shown) {
  static char rec[420];
  int n = snprintf(rec, sizeof rec, "%c%s", pass ? 'P' : 'F', shown);
  write(RESULT_FD, rec, n < (int)sizeof rec ? n : (int)sizeof rec - 1);
}
static void ch_ll(long long a, long long e) { snprintf(ch_buf, sizeof ch_buf, "%lld", a); ch_report(a == e, ch_buf); }
static void ch_ull(unsigned long long a, unsigned long long e) { snprintf(ch_buf, sizeof ch_buf, "%llu", a); ch_report(a == e, ch_buf); }
static void ch_bool(_Bool a, _Bool e) { ch_report(a == e, a ? "true" : "false"); }
// xcc's int8_t is plain char, so a char result may be a letter or a small number. Both forms go
// out, split by \x1f; collect() shows the one that matches how expected_c is written.
static void ch_char(char a, char e) {
  if (a >= 32 && a < 127 && a != '\'' && a != '\\') snprintf(ch_buf, sizeof ch_buf, "'%c'\x1f%d", a, (int)a);
  else snprintf(ch_buf, sizeof ch_buf, "%d", (int)a);
  ch_report(a == e, ch_buf);
}
static void ch_dbl(double a, double e) {
  double d = a - e, m = (e < 0 ? -e : e) > 1 ? (e < 0 ? -e : e) : 1;
  snprintf(ch_buf, sizeof ch_buf, "%.15g", a);
  ch_report(a == e || (d < 0 ? -d : d) <= 1e-9 * m, ch_buf);
}
static void ch_str(const char *a, const char *e) {
  if (!a) { ch_report(!e, "NULL"); return; }
  int n = 0;
  ch_buf[n++] = '"';
  for (const char *p = a; *p && n < (int)sizeof ch_buf - 8; p++) {
    char c = *p;
    if (c == '"' || c == '\\') { ch_buf[n++] = '\\'; ch_buf[n++] = c; }
    else if (c == '\n') { ch_buf[n++] = '\\'; ch_buf[n++] = 'n'; }
    else if (c == '\t') { ch_buf[n++] = '\\'; ch_buf[n++] = 't'; }
    else ch_buf[n++] = c;
  }
  if (a[0] && n >= (int)sizeof ch_buf - 8) { ch_buf[n++] = '.'; ch_buf[n++] = '.'; ch_buf[n++] = '.'; }
  ch_buf[n++] = '"';
  ch_buf[n] = 0;
  ch_report(e && strcmp(a, e) == 0, ch_buf);
}
#define CH_CHECK(a, e) _Generic((a), \
  _Bool: ch_bool, char: ch_char, \
  unsigned int: ch_ull, unsigned long: ch_ull, unsigned long long: ch_ull, \
  float: ch_dbl, double: ch_dbl, \
  char *: ch_str, const char *: ch_str, \
  default: ch_ll)((a), (e))
// ch_ names throughout: a learner function called t or argc would be shadowed by these locals.
int main(int ch_argc, char **ch_argv) {
  int ch_t = 0;
  for (const char *ch_p = ch_argv[1]; *ch_p; ch_p++) ch_t = ch_t * 10 + (*ch_p - '0');
  switch (ch_t) {
CASES  }
  return 0;
}
`;
  const cases = tests.map((t, i) => "  case " + i + ": {\n#line " + (i + 1) + " \"test\"\n    CH_CHECK(" + fnName + "(" + (t.args_c || "") + "), (" + t.expected_c + "));\n#line " + (i + 1) + " \"harness\"\n    break;\n  }\n").join("");
  const source = prefix + code + (code.endsWith("\n") ? "" : "\n") +
    harness.replace("RESULT_FD", String(C_RESULT_FD)).replace("CASES", () => cases);
  return { source, userStart: 3 };
}

// Reads wcc's compile errors. Lines look like "solution.c(4): `;' expected", then the source line
// and a caret line. Returns { message, line, from } for the first error ("from" is solution, test
// or harness), or null if stderr has no located error.
function cCompileError(stderr) {
  const lines = String(stderr || "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(solution\.c|test|harness)\((\d+)\): (?!warning:)(.*)$/);
    if (m) return { from: m[1] === "solution.c" ? "solution" : m[1], line: +m[2], message: m[3], context: lines.slice(i + 1, i + 3).join("\n") };
  }
  return null;
}

// Which header declares a standard name. xcc rejects a call to an undeclared function (gcc only
// warns), so a missing #include is a common first error; the message then names the header.
const C_HEADER_OF = {};
for (const [header, names] of Object.entries({
  "stdio.h": "printf puts putchar snprintf sprintf fprintf fputs sscanf NULL",
  "string.h": "strlen strcpy strncpy strcmp strncmp strcat strncat strchr strrchr strstr strdup memcpy memmove memset memcmp",
  "stdlib.h": "malloc calloc realloc free abs labs atoi atol strtol qsort bsearch exit rand srand",
  "ctype.h": "isalpha isdigit isalnum isspace isupper islower ispunct isprint toupper tolower",
  "math.h": "sqrt pow fabs floor ceil round fmod log exp sin cos tan",
  "stdbool.h": "bool true false",
  "stddef.h": "size_t",
  "limits.h": "INT_MAX INT_MIN UINT_MAX LLONG_MAX LLONG_MIN CHAR_MAX",
  "stdint.h": "int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t",
})) for (const n of names.split(" ")) C_HEADER_OF[n] = header;

// Standard functions xcc's libc does not have, with what to write instead. Including the header
// does not help for these, so the message must not suggest it.
const C_MISSING = {
  fmax: "pick the larger value with a > b ? a : b", fmin: "pick the smaller value with a < b ? a : b",
  trunc: "cast to an integer type, for example (long long)x", hypot: "use sqrt(x * x + y * y)",
  cbrt: "use pow(x, 1.0 / 3) for x >= 0", exp2: "use pow(2, x)",
  lround: "use (long)round(x)", llround: "use (long long)round(x)",
  sqrtf: "use sqrt", powf: "use pow", roundf: "use round", floorf: "use floor", ceilf: "use ceil",
  abort: "use exit(1)", div: "use / and % separately",
  strcasecmp: "compare tolower() of each character", strncasecmp: "compare tolower() of each character",
  isblank: "test c == ' ' || c == '\\t'", clock: "timing is not available here",
};
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// The extra line for an error about a standard name: which header to include, or that the
// function does not exist here. name: the identifier the error is about, or null.
function cNameHint(name) {
  if (!name) return "";
  if (own(C_MISSING, name)) return "\n" + name + " is not available in this C compiler's library: " + C_MISSING[name] + ".";
  if (own(C_HEADER_OF, name)) return "\n" + name + " is declared in <" + C_HEADER_OF[name] + ">: add #include <" + C_HEADER_OF[name] + "> at the top of your code.";
  return "";
}

// The identifier the caret points at, from an error's source line and caret line.
function cCaretWord(context) {
  const [src, caret] = String(context || "").split("\n");
  const col = caret ? caret.indexOf("^") : -1;
  if (col < 0 || !src) return null;
  const m = src.slice(col).match(/^[A-Za-z_]\w*/);
  return m ? m[0] : null;
}

// Warnings for the learner's own code, as gcc-style "solution.c:3: warning: ..." lines.
function cWarnings(stderr) {
  return String(stderr || "").split("\n")
    .map((l) => l.match(/^solution\.c\((\d+)\): warning: (.*)$/))
    .filter(Boolean)
    .map((m) => "solution.c:" + m[1] + ": warning: " + m[2]);
}

const cRunner = (() => {
  const MAX_OUT = 20000;
  const supported = typeof Worker === "function" && typeof Blob === "function" && typeof WebAssembly === "object";
  const listeners = new Set();
  let status = { state: "idle", detail: "", mode: "worker" };
  let ready = null;
  let ccModule = null;
  let sysroot = null; // [path, Uint8Array] pairs, posted to each worker
  let queue = Promise.resolve();
  let seq = 0;
  let stage = "idle";
  let workerURL = null;

  function setStatus(state, detail) {
    status = { state, detail: detail || "", mode: "worker" };
    dbg.log("c_status", { state, detail: detail || "" });
    listeners.forEach((fn) => {
      try { fn(status); } catch (e) { console.error("CodingHost: status listener failed", e); }
    });
  }

  // Fetches and compiles the compiler once; every run reuses the module.
  function start() {
    if (ready) return ready;
    if (!supported) {
      setStatus("failed", "This browser cannot run WebAssembly in a Web Worker.");
      ready = Promise.reject(new Error(status.detail));
    } else {
      setStatus("loading");
      ready = (async () => {
        const C_BASE = new URL("c/", location.href).href; // absolute: the workers run from blob: URLs
        const [wasm, json] = await Promise.all([
          fetch(C_BASE + "cc.wasm").then((r) => { if (!r.ok) throw new Error("C compiler could not be loaded (HTTP " + r.status + ")"); return r.arrayBuffer(); }),
          fetch(C_BASE + "sysroot.json").then((r) => { if (!r.ok) throw new Error("C headers could not be loaded (HTTP " + r.status + ")"); return r.json(); }),
        ]);
        ccModule = await WebAssembly.compile(wasm);
        sysroot = Object.entries(json).map(([path, b64]) => {
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return [path, bytes];
        });
      })().then(() => setStatus("ready"), (e) => { setStatus("failed", (e && e.message) || String(e)); throw e; });
    }
    ready.catch(() => {});
    return ready;
  }

  const failResult = (msg, extra) => Object.assign({ stdout: "", stderr: "", results: [], error: msg, error_line: null, timed_out: false }, extra || {});
  const clip = (s) => (s.length <= MAX_OUT ? s : s.slice(0, MAX_OUT) + "\n... output truncated ...\n");

  function logEnd(id, res) {
    const results = res.results || [];
    dbg.log("run_end", {
      run: id, mode: "c-worker", ms: Math.round(res.ms || 0),
      error: res.error ? res.error.split("\n")[0] : null,
      timed_out: !!res.timed_out,
      passed: results.filter((r) => r.status === "pass").length,
      failed: results.filter((r) => r.status !== "pass").length,
      stdout_chars: (res.stdout || "").length,
    });
  }

  // Builds the run result from the worker's messages. Kept apart from run() so the unit tests can
  // feed it messages from cWorkerMain under Node.
  // codeLines: the learner's line count, to place errors that only show up after their code ends.
  function collect(fnName, tests, messages, codeLines) {
    const res = failResult(null);
    const compiled = messages.find((m) => m.type === "compiled");
    if (!compiled) return res;
    const warnings = cWarnings(compiled.stderr);
    if (!compiled.ok) {
      const err = cCompileError(compiled.stderr);
      // An unclosed { ( or comment (or #if) in the learner's code only fails once the compiler reads
      // on into the harness, so those errors belong to the end of the learner's code.
      const unclosed = () => failResult("error: the code ends before something is closed: check for a missing } or ) or an unfinished comment or #if" +
        (codeLines ? "\n    at line " + codeLines + " of solution.c" : ""), { error_line: codeLines || null });
      if (!err) return /not closed|unterminated/i.test(compiled.stderr) ? unclosed() : failResult("Compile error:\n" + compiled.stderr.trim());
      if (err.from === "solution") {
        const missing = err.message.match(/^`(\w+)' undeclared/);
        const name = missing ? missing[1] : /^unexpected token/.test(err.message) ? cCaretWord(err.context) : null;
        return failResult("error: " + err.message + "\n    at line " + err.line + " of solution.c" + (err.context ? "\n" + err.context : "") + cNameHint(name), { error_line: err.line });
      }
      if (new RegExp("^`" + fnName + "' undeclared").test(err.message)) {
        return failResult("error: define a function named '" + fnName + "'");
      }
      if (err.from === "test") {
        // Either the test is wrong or the learner changed the function's parameters or return type.
        const t = tests[err.line - 1];
        return failResult("Bad test definition (test " + err.line + "): " + err.message +
          "\n    The test calls " + fnName + "(" + (t ? t.args_c : "") + ") and compares the result with " + (t ? t.expected_c : "?") +
          ".\n    Keep the parameters and the return type from the starter code.");
      }
      return unclosed();
    }
    let stdout = "", stderr = warnings.length ? warnings.join("\n") + "\n" : "";
    for (const m of messages.filter((x) => x.type === "test")) {
      const t = tests[m.index];
      const item = { index: m.index, hidden: !!t.hidden, args: t.args_c, expected: t.expected_c, actual: null, status: "pass", message: null, line: null };
      stdout += m.stdout;
      stderr += m.stderr;
      if (m.result) {
        item.status = m.result[0] === "P" ? "pass" : "fail";
        const [asChar, asNumber] = m.result.slice(1).split("\x1f");
        item.actual = asNumber !== undefined && !/^\s*'/.test(t.expected_c) ? asNumber : asChar;
      } else {
        item.status = "error";
        item.message = m.trap || (m.code !== 0 && m.code !== null ? "The program exited with code " + m.code + " before " + fnName + " returned" : "No result: " + fnName + " did not return");
      }
      res.results.push(item);
    }
    res.stdout = clip(stdout);
    res.stderr = clip(stderr);
    return res;
  }

  // Same contract as runner.run. Each run gets a new worker, so a timeout only has to terminate it.
  function run(code, fn, tests, timeoutMs = RUN_TIMEOUT_MS, meta = {}) {
    const id = ++seq;
    dbg.log("run_queued", { run: id, lang: "c", purpose: meta.purpose || "run", exercise: meta.exercise || null, fn, tests: tests.length });
    const job = queue.then(async () => {
      stage = "loading the C compiler";
      try {
        await Promise.race([start(), new Promise((_, reject) => setTimeout(() => reject(new Error("The C compiler did not finish loading.")), LOAD_TIMEOUT_MS))]);
      } catch (e) {
        return failResult("Could not load the C compiler: " + ((e && e.message) || e));
      }
      return new Promise((resolve) => {
        const t0 = performance.now();
        const messages = [];
        let timer = null;
        let worker = null;
        const finish = (extra) => {
          clearTimeout(timer);
          if (worker) worker.terminate();
          worker = null;
          stage = "idle";
          // Results of tests that finished stay, whatever stopped the run.
          const res = Object.assign(collect(fn, tests, messages, code.replace(/\n$/, "").split("\n").length), extra || {});
          res.ms = performance.now() - t0;
          logEnd(id, res);
          resolve(res);
        };
        const { source } = cHarnessSource(code, fn, tests);
        dbg.log("run_start", { run: id, mode: "c-worker", timeout_ms: timeoutMs, code });
        stage = "compiling and running C in a worker";
        try {
          workerURL = workerURL || URL.createObjectURL(new Blob([
            cWasi.toString() + "\n" + cTrapMessage.toString() + "\n" + cWorkerMain.toString() +
            "\nself.onmessage = (e) => cWorkerMain(e.data, (m) => postMessage(m), cWasi, cTrapMessage, " + C_RESULT_FD + ")" +
            ".catch((err) => postMessage({ type: \"crash\", error: String((err && err.message) || err) }));\n",
          ], { type: "text/javascript" }));
          worker = new Worker(workerURL);
        } catch (e) {
          return finish({ error: "Could not start the C runner: " + ((e && e.message) || e) });
        }
        timer = setTimeout(() => {
          dbg.log("run_timeout", { run: id, ms: timeoutMs });
          const msg = messages.some((m) => m.type === "compiled")
            ? "TimeoutError: the code ran longer than " + timeoutMs / 1000 + " s (infinite loop?)"
            : "TimeoutError: compiling took longer than " + timeoutMs / 1000 + " s";
          finish({ error: msg, timed_out: true });
        }, timeoutMs);
        worker.onmessage = (e) => {
          const m = e.data;
          if (m.type === "crash") return finish({ error: "Runner error: " + m.error });
          messages.push(m);
          if (m.type === "done" || (m.type === "compiled" && !m.ok)) finish();
        };
        worker.onerror = (e) => { e.preventDefault(); finish({ error: "Runner error: " + (e.message || "the C worker failed") }); };
        worker.postMessage({ ccModule, sysroot, source, testCount: tests.length });
      });
    });
    queue = job.catch(() => {});
    return job;
  }

  return {
    start,
    run,
    collect,
    whenReady() { return start(); },
    get stage() { return stage; },
    get status() { return status; },
    onStatus(fn) { listeners.add(fn); fn(status); return () => listeners.delete(fn); },
  };
})();
