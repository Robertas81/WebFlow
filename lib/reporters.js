'use strict';
/**
 * CI/CD test reporters (JUnit XML & structured JSON) — zero dependencies.
 */

function xmlEsc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Convert an array of run summaries into standard JUnit XML compatible with
 * GitHub Actions, GitLab CI, Jenkins, Azure DevOps, etc.
 */
function toJUnitXml(runs, suiteName = 'WebFlow') {
  const totalTests = runs.reduce((acc, r) => acc + (r.steps ? r.steps.length : 1), 0);
  const totalFailures = runs.reduce((acc, r) => acc + (r.failed || (r.status === 'failed' ? 1 : 0)), 0);
  const totalSkipped = runs.reduce((acc, r) => acc + (r.skipped || 0), 0);
  const totalTime = runs.reduce((acc, r) => acc + ((r.durationMs || 0) / 1000), 0);

  const lines = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    `<testsuites name="${xmlEsc(suiteName)}" tests="${totalTests}" failures="${totalFailures}" skipped="${totalSkipped}" time="${totalTime.toFixed(3)}">`
  );

  for (const run of runs) {
    const steps = Array.isArray(run.steps) && run.steps.length
      ? run.steps
      : [{ nodeId: 'run', title: run.name || 'run', status: run.status, durationMs: run.durationMs || 0, error: run.error || '' }];
    const sFail = steps.filter((s) => s.status === 'failed').length;
    const sSkip = steps.filter((s) => s.status === 'skipped').length;
    const sTime = ((run.durationMs || 0) / 1000).toFixed(3);
    const label = run.datasetLabel ? `${run.name} [${run.datasetLabel}]` : (run.name || 'blueprint');

    lines.push(
      `  <testsuite name="${xmlEsc(label)}" tests="${steps.length}" failures="${sFail}" skipped="${sSkip}" time="${sTime}">`
    );

    for (const step of steps) {
      const tSec = ((step.durationMs || 0) / 1000).toFixed(3);
      const cls = xmlEsc(label);
      const name = xmlEsc((step.nodeId ? step.nodeId + ': ' : '') + (step.title || step.type || 'step'));
      if (step.status === 'passed') {
        lines.push(`    <testcase classname="${cls}" name="${name}" time="${tSec}"/>`);
      } else if (step.status === 'skipped') {
        lines.push(`    <testcase classname="${cls}" name="${name}" time="${tSec}">`);
        lines.push(`      <skipped message="${xmlEsc(step.bypassed ? 'Bypassed' : 'Skipped')}"/>`);
        lines.push('    </testcase>');
      } else {
        const details = [];
        if (step.error) details.push(step.error);
        if (step.screenshot) details.push('Screenshot: ' + step.screenshot);
        if (step.consoleErrors && step.consoleErrors.length) {
          details.push('Console errors:\n' + step.consoleErrors.map((e) => '  - ' + e.text).join('\n'));
        }
        if (step.networkErrors && step.networkErrors.length) {
          details.push('Network errors:\n' + step.networkErrors.map((e) => '  - ' + (e.status ? 'HTTP ' + e.status + ' ' + e.url : e.error)).join('\n'));
        }
        lines.push(`    <testcase classname="${cls}" name="${name}" time="${tSec}">`);
        lines.push(`      <failure message="${xmlEsc(step.error || 'Step failed')}">${xmlEsc(details.join('\n\n'))}</failure>`);
        lines.push('    </testcase>');
      }
    }
    lines.push('  </testsuite>');
  }

  lines.push('</testsuites>');
  return lines.join('\n') + '\n';
}

module.exports = { toJUnitXml, xmlEsc };
