// ai: plan generation, repair and tutoring through sample

const ai = (() => {
  let sample = null;
  let limits = null;

  // The parts of the prompts that differ by language. The snippets go into JSON strings in the
  // prompt, so they are template literals with the JSON escapes written out (\\n, \\").
  const TEXT = {
    python: {
      course: "Python",
      fence: "python",
      pageTool: "len()",
      example: `words = ['hi', 'hello']\\nprint(len(words))  # 2`,
      fnName: "snake_case_name",
      starter: `def snake_case_name(a, b):\\n    \\"\\"\\"One-line docstring.\\"\\"\\"\\n    pass\\n`,
      solution: `def snake_case_name(a, b):\\n    return a + b\\n`,
      test: `"args_py": "(2, 3)", "expected_py": "5"`,
      runtime: "The learner's code runs in Pyodide in the browser with only the Python standard library. No third-party package can be installed.",
      unsupported: `Then decide whether the topic is about a package outside the standard library (for example numpy, pandas, requests, flask, django, matplotlib or pygame). If it is, do not write a plan. Reply with only this JSON object:
{"unsupported_package": "the package name", "suggestion": "a related topic that needs only the standard library"}
A general topic such as "data analysis" or "web scraping basics" is fine: write it with the standard library (csv, statistics, json, re, html.parser and so on).`,
      exercise: `- Every exercise asks the learner to write ONE function, named in "function_name". No classes, no input(), no printing required, no files or network. Standard library only: never import a third-party package.
- "starter_code" is the def line with its parameters, a one-line docstring, and \`pass\`.`,
      literals: `- "args_py" is a Python tuple literal of the positional arguments, for example "(2, 3)", or "([1, 2, 3],)" for one argument. "expected_py" is a Python literal of the return value. Use only literals: numbers, strings, booleans, None, lists, tuples, dicts, sets.
- Avoid float results unless the task says to round with round(x, 2). Avoid results with undefined order: ask for sorted lists instead.`,
      exampleRule: "prints its results, with the printed output in a comment after each print",
      idiom: "more idiomatic Python",
    },
    javascript: {
      course: "JavaScript",
      fence: "js",
      pageTool: ".map()",
      example: `const words = ['hi', 'hello'];\\nconsole.log(words.length);  // 2`,
      fnName: "camelCaseName",
      starter: `function camelCaseName(a, b) {\\n  // One-line description of what it returns.\\n}\\n`,
      solution: `function camelCaseName(a, b) {\\n  return a + b;\\n}\\n`,
      test: `"args_js": "[2, 3]", "expected_js": "5"`,
      runtime: "The learner's code runs in a Web Worker in the browser: plain modern JavaScript only. There is no DOM, no Node.js API (fs, http, process, require) and no npm package.",
      unsupported: `Then decide whether the topic is about a library, framework or API outside the core language (for example React, Vue, jQuery, Express, lodash, Node.js modules such as fs or http, the DOM, or fetch). If it is, do not write a plan. Reply with only this JSON object:
{"unsupported_package": "the library or API name", "suggestion": "a related topic that needs only core JavaScript"}
A general topic such as "data processing" or "text parsing" is fine: write it with core JavaScript (arrays, objects, strings, Map, Set, JSON, RegExp, Math and so on).`,
      exercise: `- Every exercise asks the learner to write ONE function, declared with \`function\` and named in "function_name" in camelCase. No classes, no prompt() or alert(), no console output required, no DOM, files, network, timers, or async code. Core JavaScript only: never import or require a module.
- "starter_code" is the function declaration with its parameters, a one-line comment that says what it returns, and an otherwise empty body.`,
      literals: `- "args_js" is a JavaScript array literal of the arguments, for example "[2, 3]", or "[[1, 2, 3]]" for one array argument. "expected_js" is a JavaScript literal of the return value. Use only literals: numbers, strings, booleans, null, arrays and plain objects. Never undefined, NaN, functions, Map, Set or Date. Results are compared with deep equality; object key order does not matter.
- Avoid float results unless the task says to round, for example to 2 decimals with Math.round(x * 100) / 100. Avoid results with undefined order: ask for sorted arrays instead.`,
      exampleRule: "logs its results with console.log, with the logged output in a comment after each call",
      idiom: "more idiomatic modern JavaScript",
    },
    // C tests are pasted into a generated harness as fn(args_c) and compared by return type
    // (see cHarnessSource), which is why the return types and literals are so restricted.
    c: {
      course: "C",
      fence: "c",
      pageTool: "strlen()",
      example: `char name[] = \\"Ada\\";\\nprintf(\\"%zu\\\\n\\", strlen(name));  // 3`,
      fnName: "snake_case_name",
      starter: `#include <stdbool.h>\\n#include <stdio.h>\\n\\nint snake_case_name(int a, int b) {\\n    // One-line description of what it returns.\\n    return 0;\\n}\\n`,
      solution: `#include <stdbool.h>\\n#include <stdio.h>\\n\\nint snake_case_name(int a, int b) {\\n    return a + b;\\n}\\n`,
      test: `"args_c": "2, 3", "expected_c": "5"`,
      runtime: "The learner's code is compiled in the browser by a small C11 compiler that targets WebAssembly. int and long are 32 bits; long long is 64 bits. Only these standard headers exist: stdio.h, stdlib.h, string.h, ctype.h, math.h, stdbool.h, stdint.h, inttypes.h, limits.h, float.h, stddef.h, stdarg.h, assert.h, errno.h, time.h. Its library lacks these standard functions, so never use them: fmax, fmin, trunc, hypot, cbrt, exp2, lround, llround, the float versions such as sqrtf or powf, abort, div, strcasecmp, strncasecmp, isblank and clock. There are no POSIX or operating-system APIs, no threads, no files, no network, and stdin is empty.",
      unsupported: `Then decide whether the topic is about a library, API or language outside standard C (for example C++, ncurses, SDL, OpenGL, GTK, libcurl, pthreads, sockets, fork or other POSIX system calls, or the Windows API). If it is, do not write a plan. Reply with only this JSON object:
{"unsupported_package": "the library or API name", "suggestion": "a related topic that needs only standard C"}
A general topic such as "text parsing" or "memory management" is fine: write it with standard C (arrays, pointers, structs, malloc and free, string.h, ctype.h, math.h and so on).`,
      exercise: `- Every exercise asks the learner to write ONE function, named in "function_name" in snake_case. It returns one of these types: int, long long, unsigned int, double, bool, char, or a string (char * or const char *). Never void, a struct, or a pointer to anything other than char: a task that changes an array or a struct returns something the tests can check instead, such as a count, a sum or one element.
- No main(), no scanf() or other input, no printing required, no files. Only the standard headers listed above.
- A function that returns a new string returns memory from malloc (the learner need not free it in the tests) or a static buffer.
- If a parameter is a struct, "starter_code" defines the struct type above the function, and "reference_solution" defines it the same way.
- "reference_solution" starts with the same #include lines as "starter_code", so a learner who copies it into the editor can still printf.
- "starter_code" is the #include lines the task needs (stdbool.h for bool, string.h, stdlib.h and so on) plus always #include <stdio.h> so the learner can printf while debugging, then the function with its parameters, a one-line comment that says what it returns, and a placeholder return of the right type (0, false, '\\\\0' or NULL), so it compiles as it is.`,
      literals: `- "args_c" is the argument list exactly as it goes between the parentheses of the call, for example "2, 3" or "\\"hello\\"", and "" when the function takes no arguments. An array argument is a compound literal followed by its length, for example "(int[]){3, 1, 2}, 3". A string the function writes into must be a writable array, for example "(char[]){\\"hello\\"}". A struct argument is a compound literal, for example "(struct point){1, 2}" or "&(struct point){1, 2}".
- "expected_c" is a C constant of the return value: an integer, true or false, a character literal such as 'a', a string literal such as "abc", or NULL. Never a variable, a function call or an array. Strings are compared with strcmp; doubles with a 1e-9 tolerance.
- Avoid double results unless the task says how to round them. Avoid results that depend on undefined behavior, uninitialized memory or the size of a pointer.`,
      exampleRule: "prints its results with printf, with the printed output in a comment after each call",
      idiom: "clearer, safer C (const for read-only pointers, bounds checks, freeing what is allocated)",
    },
  };
  const textOf = (lang) => TEXT[lang.id];

  const planShape = (t) => `{
"topic": "string",
"level": "beginner | intermediate | advanced",
"summary": "1-2 sentences on what the learner practices",
"lessons": [
  {
    "id": "l1",
    "title": "short title",
    "pages": [
      {
        "title": "the one tool this page teaches, for example ${t.pageTool}",
        "body_md": "1 to 3 sentences of Markdown on what the tool does",
        "examples": [
          { "code": "${t.example}", "note": "one sentence on what to notice" }
        ]
      }
    ]
  }
],
"exercises": [
  {
    "id": "ex1",
    "lesson_id": "l1",
    "title": "short title",
    "concept": "the one concept this exercise practices",
    "prompt_md": "the task in Markdown",
    "hint_md": "a first hint in Markdown, shown only when the learner asks",
    "function_name": "${t.fnName}",
    "starter_code": "${t.starter}",
    "reference_solution": "${t.solution}",
    "tests": [
      { ${t.test}, "hidden": false }
    ]
  }
]
}`;

  const RULES = (t, level) => `Rules:
${t.exercise}
- "reference_solution" is a complete, correct implementation of the same function.
- 3 to 6 tests per exercise: at least 2 with "hidden": false and at least 1 with "hidden": true. The app shows the visible tests below the task as its examples, so the first visible test is a typical case, not an edge case.
${t.literals}
- "prompt_md" explains the task in 2 to 5 sentences of Markdown. It names the function and its parameters and says what it returns. Do not include example calls or "for example": the visible tests already show them. It describes only the behavior: never name the function, method, pattern or expression that solves it, and never show part of the solution.
- "hint_md" is 1 or 2 sentences that point toward the right tool or idea from the exercise's lesson, without code.
- Write for a ${level} learner.`;

  const LESSON_RULES = (t, count) => `Lesson rules:
- Write ${Math.ceil(count / 2)} lessons. The learner reads a lesson on its own screen, then solves its exercises without the lesson in view.
- A lesson has 2 to 4 pages, shown one at a time. Each page teaches exactly ONE function, method or piece of syntax, named in its "title".
- Every tool an exercise needs has its own page, in the exercise's lesson or an earlier one. Never mention a tool in passing, for example in a list of "useful pieces", without giving it a page.
- "body_md" is 1 to 3 sentences on what the tool does and when to use it.
- 1 or 2 examples per page. Each "code" is a short snippet of at most 6 lines that ${t.exampleRule}. Each "note" says in one sentence what to notice.
- Examples solve DIFFERENT problems than the exercises, so the learner must adapt them, not copy them. Never use an exercise's function name or any line of its solution.
- Order "exercises" lesson by lesson. Each exercise's "lesson_id" is the lesson it practices. Give each lesson 1 or 2 exercises, easiest first.`;

  // Broad areas for a picked topic. The app shuffles them so Claude does not land on the same favorite every time.
  const AREAS = {
    python: ["strings", "lists", "dictionaries", "sets", "tuples and unpacking", "loops", "conditionals", "functions", "recursion", "comprehensions", "sorting", "searching", "string formatting", "regular expressions", "dates and times", "math and number puzzles", "itertools", "collections", "error handling", "generators", "text parsing", "csv and json data", "simple algorithms", "grids and 2D lists", "classes used by a function", "bit manipulation", "statistics", "matrices"],
    javascript: ["strings", "arrays", "objects", "Map and Set", "loops", "conditionals", "functions", "closures", "recursion", "array methods", "sorting", "searching", "template literals", "regular expressions", "dates", "math and number puzzles", "destructuring", "spread and rest", "error handling", "generators", "text parsing", "JSON data", "simple algorithms", "grids and 2D arrays", "higher-order functions", "bit manipulation", "statistics", "matrices"],
    c: ["strings and char arrays", "arrays", "pointers", "pointer arithmetic", "loops", "conditionals", "functions", "recursion", "structs", "malloc and free", "string.h functions", "ctype.h character tests", "sorting", "searching", "bit manipulation", "integer types and overflow", "math and number puzzles", "2D arrays", "snprintf formatting", "simple algorithms", "text parsing", "enums and switch", "const and pointers", "statistics", "matrices", "linked lists"],
  };

  // When topic is null, Claude picks one the learner has not practiced, avoiding the topics in `practiced`.
  function topicSection(lang, topic, practiced) {
    if (topic) return `Topic: ${topic}`;
    const areas = AREAS[lang.id].slice().sort(() => Math.random() - 0.5).slice(0, 8);
    return `Topic: pick one yourself. The learner asked you to choose a topic for them.
Choose a specific, well-scoped topic that suits the level below. It must teach something the learner has not practiced yet, so it must not repeat or largely overlap any of these earlier topics:
${practiced.length ? practiced.map((p) => "- " + p).join("\n") : "- (none yet)"}
Look for it in these areas, in this order, and take the first area that still has something new: ${areas.join(", ")}.
Put the chosen topic, as a short title, in "topic".`;
  }

  function planPrompt(lang, topic, level, count, practiced) {
    const t = textOf(lang);
    return `You write short ${t.course} practice courses for an in-browser coding tutor.

${topicSection(lang, topic, practiced || [])}
Learner level: ${level}
Number of exercises: ${count}

${t.runtime}

First decide whether the topic names something a programming course can teach. A short broad topic such as "loops" or "strings" is fine: pick a sensible scope. If the input is a greeting, small talk, a question unrelated to programming, gibberish, or too vague to choose a subject (for example "hello", "how are you doing" or "stuff"), do not write a plan. Reply with only this JSON object:
{"not_a_topic": true}

${t.unsupported}

Otherwise write a short course about the topic: lessons, each followed by its exercises, exactly ${count} exercises in total, ordered from easiest to hardest. Each exercise practices one concept. Use ids "l1", "l2" for lessons and "ex1", "ex2" for exercises.

Reply with only one JSON object of this shape:
${planShape(t)}

${LESSON_RULES(t, count)}

${RULES(t, level)}`;
  }

  function repairPrompt(lang, ex, problem, level) {
    const t = textOf(lang);
    return `This exercise for a ${t.course} practice course failed an automatic check.

Problem: ${problem}

Exercise JSON:
${JSON.stringify(ex, null, 2)}

Fix the exercise so that its "reference_solution" passes every test and all rules hold. Fix whichever part is wrong: the tests, the solution, or the task text. Keep the same "id", "lesson_id" and topic.

${RULES(t, level)}

Reply with only the corrected exercise as one JSON object with the same fields as above.`;
  }

  function summarizeRun(lang, run, exercise) {
    if (!run) return "Not run yet.";
    const parts = [];
    if (run.error) parts.push("Error:\n" + run.error);
    const visible = (run.results || []).filter((r) => !r.hidden);
    const failed = visible.filter((r) => r.status !== "pass");
    const hiddenFailed = (run.results || []).filter((r) => r.hidden && r.status !== "pass").length;
    if (run.results && run.results.length) {
      parts.push(`${(run.results || []).filter((r) => r.status === "pass").length} of ${run.results.length} tests passed.`);
    }
    for (const r of failed) {
      const call = lang.call(exercise.function_name, r.args);
      if (r.status === "fail") parts.push(`${call} returned ${r.actual}, expected ${r.expected}`);
      else parts.push(`${call} raised:\n${r.message}`);
    }
    if (hiddenFailed) parts.push(`${hiddenFailed} hidden test(s) failed (inputs not shown).`);
    if (run.stdout) parts.push("Printed output:\n" + run.stdout.slice(0, 1500));
    return parts.join("\n\n") || "All tests passed.";
  }

  function helpPrompt({ lang, exercise, lesson, code, run, level, question, shownHint }) {
    const t = textOf(lang);
    return `You are a patient ${t.course} tutor inside a practice app. The learner is working on one exercise and asked for help.

How to answer:
- This is hint level ${level} of 3. Level 1: a conceptual nudge, no code. Level 2: point at the specific line or mistake in their code, without giving fixed code. Level 3: a small code fragment of at most 3 lines that shows the idea, not the whole function.
- Never write the complete solution, unless the learner's question explicitly asks for the full solution.
- If their code raised an error, first explain the error message in plain words.
- If their code already looks correct, say so and suggest what to check.
- Keep it under 120 words. Use Markdown and put code in backticks.

Exercise: ${exercise.title}
Concept: ${exercise.concept}
Task:
${exercise.prompt_md}
${lesson ? `
The learner read this lesson before the exercise. Point back to it when it helps:
${lesson.title}
${lessonPages(lesson).flatMap((p) => p.examples.map((e) => e.code)).join("\n\n")}
` : ""}${shownHint ? `
The learner already read this hint, so go further than it:
${exercise.hint_md}
` : ""}
Learner's code:
\`\`\`${t.fence}
${code}
\`\`\`

Last run:
${summarizeRun(lang, run, exercise)}

Learner's question: ${question ? question : "(none) Give the next hint."}`;
  }

  function reviewPrompt({ lang, exercise, code, level }) {
    const t = textOf(lang);
    return `You review code in a ${t.course} practice app. The learner's code below already passes every test. Help them write it better next time.

How to answer:
- Start with one sentence on what their code does well.
- Then give at most 2 concrete improvements, most valuable first: ${t.idiom}, clearer names, simpler logic, an edge case the tests miss, or efficiency.
- The learner is ${level}. Do not push advanced features on a beginner unless they make the code much simpler.
- If a change helps, show the improved function in one \`\`\`${t.fence} block.
- If their code is already clean and idiomatic, say so in one or two sentences. Do not invent problems.
- Keep it under 150 words. Use Markdown and put code in backticks.

Exercise: ${exercise.title}
Concept: ${exercise.concept}
Task:
${exercise.prompt_md}

Learner's passing code:
\`\`\`${t.fence}
${code}
\`\`\`

One correct solution, for your comparison only (theirs may be just as good):
\`\`\`${t.fence}
${exercise.reference_solution}
\`\`\``;
  }

  async function checkSize(prompt) {
    try { limits = limits || (await sample.limits()); } catch (e) { limits = { maxPromptBytes: Infinity }; }
    const bytes = new TextEncoder().encode(prompt).length;
    if (bytes > limits.maxPromptBytes) throw { code: "prompt_too_large", message: "This request is too long to send to Claude. Shorten your code or question." };
  }

  return {
    init(s) { sample = s; },
    get available() { return !!sample; },
    /** topic: the learner's topic, or null to let Claude pick one not in practiced (a list of earlier topics). */
    async generatePlan(lang, topic, level, count, opts, practiced) {
      const prompt = planPrompt(lang, topic, level, count, practiced);
      await checkSize(prompt);
      // A cached reply would hand back the same picked topic on a retry.
      return sample.json(prompt, Object.assign({ modelTier: "complex" }, topic ? {} : { cache: false }, opts));
    },
    async repairExercise(lang, ex, problem, level, opts) {
      const prompt = repairPrompt(lang, ex, problem, level);
      await checkSize(prompt);
      return sample.json(prompt, Object.assign({ modelTier: "default" }, opts));
    },
    async help(args, opts) {
      const prompt = helpPrompt(args);
      await checkSize(prompt);
      return sample(prompt, Object.assign({ modelTier: "default", cache: false }, opts));
    },
    async review(args, opts) {
      const prompt = reviewPrompt(args);
      await checkSize(prompt);
      return sample(prompt, Object.assign({ modelTier: "default" }, opts));
    },
  };
})();

function aiErrorMessage(e) {
  const code = e && e.code;
  dbg.log("ai_error", { code: code || null, message: (e && e.message) || String(e) });
  if (code === "not_granted") return "Claude access was declined for this page. Reload the page to allow it.";
  if (code === "rate_limited" || code === "queue_overflow") return "Slow down, try again in a minute.";
  if (code === "invalid_json") return "Claude's reply was not usable plan data. Try again.";
  if (code === "prompt_too_large") return e.message;
  if (code === "cancelled") return "Cancelled.";
  if (code === "refused") return "Claude declined this request. Try a different topic.";
  if (code === "session_expired") return "Your claude.ai session expired. Reload the page.";
  return "Claude could not answer: " + ((e && e.message) || String(e));
}
