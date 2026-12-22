function stripAnsi(text) {
  return String(text ?? "").replace(/\u001b\[[0-9;]*m/g, "");
}

function emptyResults(parser = "unknown") {
  return {
    supported: false,
    parser,
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    todo: 0,
    cancelled: 0,
    tests: [],
  };
}

export function parseTapOutput(stdout) {
  const lines = stripAnsi(stdout).replace(/\r\n?/g, "\n").split("\n");
  const hasTapSignal = lines.some(
    (line) =>
      /^TAP version \d+/i.test(line.trim()) ||
      /^1\.\.\d+\s*$/.test(line.trim()) ||
      /^# tests \d+\s*$/.test(line.trim()),
  );
  if (!hasTapSignal) return emptyResults("unknown");

  const tests = [];
  const stack = [];
  const summary = {};
  for (const line of lines) {
    const subtestMatch = line.match(/^(\s*)# Subtest:\s*(.*)$/);
    if (subtestMatch) {
      const indent = subtestMatch[1].length;
      const name = subtestMatch[2].trim();
      while (stack.length > 0 && stack.at(-1).indent >= indent) stack.pop();
      if (name) stack.push({ indent, name });
      continue;
    }

    const resultMatch = line.match(/^(\s*)(not ok|ok)\s+(\d+)\s*(?:-\s*)?(.*)$/);
    if (resultMatch) {
      const indent = resultMatch[1].length;
      const passed = resultMatch[2] === "ok";
      let name = resultMatch[4].trim();
      let directive = null;
      if (/\s+#\s*SKIP(?:\s+.*)?$/i.test(name)) {
        directive = "skip";
        name = name.replace(/\s+#\s*SKIP(?:\s+.*)?$/i, "").trim();
      } else if (/\s+#\s*TODO(?:\s+.*)?$/i.test(name)) {
        directive = "todo";
        name = name.replace(/\s+#\s*TODO(?:\s+.*)?$/i, "").trim();
      }
      if (!name) name = `test ${resultMatch[3]}`;

      const ancestors = stack.filter((entry) => entry.indent <= indent).map((entry) => entry.name);
      const fullName =
        ancestors.length > 0 && ancestors.at(-1) === name
          ? ancestors.join(" > ")
          : [...ancestors, name].join(" > ");
      const status = directive === "skip" ? "skip" : directive === "todo" ? "todo" : passed ? "pass" : "fail";
      tests.push({
        name: fullName,
        status,
        ...(directive ? { directive } : {}),
      });
      continue;
    }

    const summaryMatch = line.match(/^#\s+(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/);
    if (summaryMatch) {
      summary[summaryMatch[1]] = Number(summaryMatch[2]);
    }
  }

  const hasSummary = Object.keys(summary).length > 0;
  if (!hasSummary && tests.length === 0) return emptyResults("unknown");

  const count = (status) => tests.filter((entry) => entry.status === status).length;
  const result = {
    supported: true,
    parser: "tap",
    total: summary.tests ?? tests.length,
    passed: summary.pass ?? count("pass"),
    failed: summary.fail ?? count("fail"),
    skipped: summary.skipped ?? count("skip"),
    todo: summary.todo ?? count("todo"),
    cancelled: summary.cancelled ?? 0,
    tests,
  };
  return result;
}

export function parseNodeSpecOutput(stdout) {
  const lines = stripAnsi(stdout).replace(/\r\n?/g, "\n").split("\n");
  const summary = {};
  const tests = [];
  const stack = [];
  let sawSummary = false;

  for (const line of lines) {
    if (sawSummary) {
      const summaryMatch = line.match(
        /^\s*ℹ\s+(tests|suites|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/,
      );
      if (summaryMatch) summary[summaryMatch[1]] = Number(summaryMatch[2]);
      continue;
    }

    const summaryStart = line.match(
      /^\s*ℹ\s+(tests|suites|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/,
    );
    if (summaryStart) {
      sawSummary = true;
      summary[summaryStart[1]] = Number(summaryStart[2]);
      continue;
    }

    const headingMatch = line.match(/^(\s*)▶\s+(.*\S)\s*$/);
    if (headingMatch) {
      const indent = headingMatch[1].length;
      const name = headingMatch[2].trim();
      while (stack.length > 0 && stack.at(-1).indent >= indent) stack.pop();
      stack.push({ indent, name });
      continue;
    }

    const resultMatch = line.match(/^(\s*)([✔✖﹣-])\s+(.+?)\s*$/);
    if (!resultMatch) continue;
    const indent = resultMatch[1].length;
    const symbol = resultMatch[2];
    let rest = resultMatch[3].trim();
    let directive = null;
    const directiveMatch = rest.match(/\s+#\s*(SKIP|TODO)\b.*$/i);
    if (directiveMatch) {
      directive = directiveMatch[1].toLowerCase();
      rest = rest.slice(0, directiveMatch.index).trim();
    }
    rest = rest.replace(/\s+\([^)]*(?:ms|s)\)\s*$/i, "").trim();
    if (!rest) continue;

    const ancestors = stack
      .filter((entry) => entry.indent <= indent)
      .map((entry) => entry.name);
    const fullName =
      ancestors.length > 0 && ancestors.at(-1) === rest
        ? ancestors.join(" > ")
        : [...ancestors, rest].join(" > ");
    const status =
      directive === "skip"
        ? "skip"
        : directive === "todo"
          ? "todo"
          : symbol === "✔"
            ? "pass"
            : symbol === "✖"
              ? "fail"
              : "skip";
    tests.push({
      name: fullName,
      status,
      ...(directive ? { directive } : {}),
    });
  }

  if (!sawSummary || summary.tests === undefined) return emptyResults("unknown");

  const count = (status) => tests.filter((entry) => entry.status === status).length;
  return {
    supported: true,
    parser: "node-spec",
    total: summary.tests,
    passed: summary.pass ?? count("pass"),
    failed: summary.fail ?? count("fail"),
    skipped: summary.skipped ?? count("skip"),
    todo: summary.todo ?? count("todo"),
    cancelled: summary.cancelled ?? 0,
    tests,
  };
}

export function parseTestResults(stdout, { runner = null } = {}) {
  const tap = parseTapOutput(stdout);
  if (tap.supported) return tap;
  const spec = parseNodeSpecOutput(stdout);
  if (spec.supported) return spec;
  return {
    ...emptyResults("unknown"),
    ...(runner ? { runner } : {}),
  };
}
