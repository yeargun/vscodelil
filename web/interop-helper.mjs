// Plain JavaScript ES Module coexisting with LilScript-compiled workbench.web.js.
// Exports a pure-JS TypeScript/JavaScript analyzer & HTML report renderer used by
// interop-demo.html to demonstrate bidirectional JS ESM <-> LilScript interop.

export const HELPER_META = Object.freeze({
  name: "interop-helper.mjs",
  runtime: "plain-javascript-esm",
  version: "1.0.0",
});

/**
 * Pure JavaScript static analyzer over a source file.
 * Returns { filePath, metrics, findings } where each finding uses 0-based VS Code Range coordinates.
 */
export function analyzeTypeScript(filePath, source) {
  const lines = String(source ?? "").split(/\r?\n/);
  const findings = [];
  let functionCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isComment = line.trim().startsWith("//");
    const todoIdx = line.search(/\b(TODO|FIXME)\b/);
    if (todoIdx >= 0) {
      findings.push({
        severity: 1, // DiagnosticSeverity.Warning
        code: "JS001",
        source: "js-interop-helper",
        message: "Unresolved " + line.slice(todoIdx).trim(),
        range: {
          start: { line: i, character: todoIdx },
          end: { line: i, character: line.length },
        },
      });
    }
    if (isComment) continue;
    if (/\bfunction\s+\w+/.test(line) || /=>\s*\{/.test(line)) {
      functionCount++;
    }
    const varIdx = line.search(/\bvar\s+/);
    if (varIdx >= 0) {
      findings.push({
        severity: 0, // DiagnosticSeverity.Error
        code: "JS002",
        source: "js-interop-helper",
        message: "Avoid 'var'; prefer 'const' or 'let' (flagged by plain JS ESM analyzer)",
        range: {
          start: { line: i, character: varIdx },
          end: { line: i, character: varIdx + 3 },
        },
      });
    }
    const logIdx = line.indexOf("console.log(");
    if (logIdx >= 0) {
      findings.push({
        severity: 2, // DiagnosticSeverity.Information
        code: "JS003",
        source: "js-interop-helper",
        message: "Debug console.log statement detected",
        range: {
          start: { line: i, character: logIdx },
          end: { line: i, character: logIdx + 11 },
        },
      });
    }
  }

  return {
    filePath,
    metrics: {
      lines: lines.length,
      functions: functionCount,
      errors: findings.filter((f) => f.severity === 0).length,
      warnings: findings.filter((f) => f.severity === 1).length,
      infos: findings.filter((f) => f.severity === 2).length,
      total: findings.length,
    },
    findings,
  };
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Formats an analysis report into HTML for a LilScript-hosted VS Code Webview panel.
 */
export function formatSummaryHtml(analysis) {
  const { filePath, metrics, findings } = analysis;
  const rows = findings
    .map((f) => {
      const sevLabel = f.severity === 0 ? "Error" : f.severity === 1 ? "Warning" : "Info";
      return `<tr><td>${sevLabel}</td><td><code>${escapeHtml(f.code)}</code></td><td>Ln ${f.range.start.line + 1}</td><td>${escapeHtml(f.message)}</td></tr>`;
    })
    .join("");

  return `<div class="interop-report" data-helper="${escapeHtml(HELPER_META.name)}">
    <h2 style="margin-top:0">JS ESM &harr; LilScript Analyzer Report</h2>
    <p>Analyzed <code>${escapeHtml(filePath)}</code> using <strong>${escapeHtml(HELPER_META.name)}</strong> (${escapeHtml(HELPER_META.runtime)}) inside LilScript Web Workbench.</p>
    <p data-testid="report-metrics">Lines: <strong>${metrics.lines}</strong> &bull; Functions: <strong>${metrics.functions}</strong> &bull; Findings: <strong>${metrics.total}</strong> (${metrics.errors} errors, ${metrics.warnings} warnings, ${metrics.infos} info)</p>
    <table style="width:100%;border-collapse:collapse;font-size:13px">
      <thead><tr><th align="left">Severity</th><th align="left">Code</th><th align="left">Location</th><th align="left">Message</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}
