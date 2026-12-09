'use strict';
/**
 * OS Print Spooler integration (Windows PowerShell PrintManagement / WMI /
 * PrintService Event Log, plus CUPS lpstat/cancel on macOS/Linux).
 * Zero external dependencies.
 */
const { execFile } = require('child_process');
const { sleep } = require('./browser');

function runExec(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || err.message || String(err)).trim()));
        return;
      }
      resolve(String(stdout || '').trim());
    });
  });
}

function psSingleQuote(s) {
  return "'" + String(s ?? '').replace(/'/g, "''") + "'";
}

function parseJsonArray(text) {
  const t = String(text || '').trim();
  if (!t) return [];
  const parsed = JSON.parse(t);
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** List installed local printers. */
async function listPrinters() {
  if (process.platform === 'win32') {
    const script =
      'Get-Printer | Select-Object Name, @{N="Status";E={[string]$_.PrinterStatus}}, JobCount | ConvertTo-Json -Compress';
    try {
      const out = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
      return parseJsonArray(out).map((p) => ({
        name: String(p.Name || ''),
        status: String(p.Status || 'Unknown'),
        jobCount: Number(p.JobCount) || 0,
      }));
    } catch {
      return [];
    }
  }
  try {
    const out = await runExec('lpstat', ['-p']);
    return out
      .split(/\r?\n/)
      .map((l) => l.match(/^printer\s+(\S+)\s+(.*)$/))
      .filter(Boolean)
      .map((m) => ({ name: m[1], status: m[2].trim(), jobCount: 0 }));
  } catch {
    return [];
  }
}

/** Query active jobs currently in the OS print spooler. */
async function listPrintJobs(printerName = '') {
  const target = String(printerName || '').trim();
  if (process.platform === 'win32') {
    const filter = target
      ? `$printers = Get-Printer | Where-Object { $_.Name -like ${psSingleQuote('*' + target + '*')} }`
      : '$printers = Get-Printer';
    const script = `
$ErrorActionPreference = 'SilentlyContinue'
${filter}
$jobs = @()
foreach ($p in $printers) {
  $pj = Get-PrintJob -PrinterName $p.Name
  foreach ($j in $pj) {
    $jobs += [PSCustomObject]@{
      id = [int]$j.Id
      printer = [string]$p.Name
      document = [string]$j.DocumentName
      status = [string]$j.JobStatus
      pages = [int]$j.TotalPages
      size = [long]$j.Size
      submittedAt = if ($j.SubmittedTime) { [DateTimeOffset]::new($j.SubmittedTime).ToUnixTimeMilliseconds() } else { 0 }
    }
  }
}
if ($jobs.Count -eq 0) { '[]' } else { $jobs | ConvertTo-Json -Compress }
`;
    const out = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    return parseJsonArray(out);
  }

  // macOS / Linux (CUPS)
  try {
    const args = target ? ['-o', target] : ['-o'];
    const out = await runExec('lpstat', args);
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split(/\s+/);
        const jobToken = parts[0] || '';
        const dash = jobToken.lastIndexOf('-');
        return {
          id: dash >= 0 ? Number(jobToken.slice(dash + 1)) || jobToken : jobToken,
          printer: dash >= 0 ? jobToken.slice(0, dash) : target,
          document: line,
          status: 'Queued',
          pages: 0,
          size: Number(parts[2]) || 0,
          submittedAt: Date.now(),
        };
      });
  } catch {
    return [];
  }
}

/**
 * Check Windows PrintService Operational event log for jobs that printed so
 * fast (e.g. thermal label printers) that they already exited the spool queue.
 */
async function listRecentPrintedEvents(printerName = '', sinceMs = 0) {
  if (process.platform !== 'win32') return [];
  const startIso = new Date(Math.max(0, sinceMs)).toISOString();
  const target = String(printerName || '').trim().toLowerCase();
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$since = [DateTime]::Parse(${psSingleQuote(startIso)})
$evts = Get-WinEvent -FilterHashtable @{ LogName='Microsoft-Windows-PrintService/Operational'; Id=@(307,800,805); StartTime=$since } -MaxEvents 15
$out = @()
foreach ($e in $evts) {
  $out += [PSCustomObject]@{
    id = [int]$e.RecordId
    eventId = [int]$e.Id
    message = [string]$e.Message
    timeMs = [DateTimeOffset]::new($e.TimeCreated).ToUnixTimeMilliseconds()
  }
}
if ($out.Count -eq 0) { '[]' } else { $out | ConvertTo-Json -Compress }
`;
  try {
    const out = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 6000);
    const events = parseJsonArray(out);
    return events
      .filter((e) => {
        const msg = String(e.message || '').toLowerCase();
        if (target && !msg.includes(target)) return false;
        return true;
      })
      .map((e) => ({
        id: e.id,
        printer: printerName || 'PrintService',
        document: String(e.message || '').replace(/\s+/g, ' ').slice(0, 140),
        status: e.eventId === 307 ? 'Printed (Event 307)' : 'Spooled (Event ' + e.eventId + ')',
        pages: 0,
        size: 0,
        submittedAt: Number(e.timeMs) || Date.now(),
        fromEventLog: true,
      }));
  } catch {
    return [];
  }
}

/** Remove / cancel a specific print job from the OS print spooler. */
async function removePrintJob(printerName, jobId) {
  if (process.platform === 'win32') {
    const script = `Remove-PrintJob -PrinterName ${psSingleQuote(printerName)} -ID ${Number(jobId)}`;
    await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    return true;
  }
  await runExec('cancel', [String(jobId)]);
  return true;
}

function matchesJob(job, { printerName, docContains, minSubmittedMs }) {
  if (printerName) {
    const wantP = printerName.toLowerCase();
    const gotP = String(job.printer || '').toLowerCase();
    if (gotP && !gotP.includes(wantP) && !wantP.includes(gotP)) return false;
  }
  if (docContains) {
    const wantD = docContains.toLowerCase();
    const gotD = String(job.document || '').toLowerCase();
    if (!gotD.includes(wantD)) return false;
  }
  if (minSubmittedMs && job.submittedAt && job.submittedAt < minSubmittedMs) {
    return false;
  }
  return true;
}

/**
 * Monitor / verify OS Print Spooler for a print job.
 * Supports dependency injection (`_deps`) for deterministic unit tests.
 */
async function checkSpooler({
  printerName = '',
  action = 'waitForJob',
  docContains = '',
  lookbackSec = 15,
  timeoutMs = 20000,
  signal = null,
  onLog = () => {},
  _deps = null,
} = {}) {
  const deps = Object.assign({
    listPrinters,
    listPrintJobs,
    listRecentPrintedEvents,
    removePrintJob,
  }, _deps || {});

  const printer = String(printerName || '').trim();
  const doc = String(docContains || '').trim();
  const act = String(action || 'waitForJob');
  const start = Date.now();
  const minSubmittedMs = start - Math.max(0, Number(lookbackSec) || 0) * 1000;

  if (act === 'checkStatus') {
    const printers = await deps.listPrinters();
    const match = printer
      ? printers.find((p) => p.name.toLowerCase().includes(printer.toLowerCase()))
      : printers[0];
    if (printer && !match) {
      throw new Error('Printer "' + printer + '" not found. Installed: ' + printers.map((p) => p.name).join(', '));
    }
    const jobs = await deps.listPrintJobs(match ? match.name : printer);
    return {
      action: act,
      printer: match ? match.name : (printer || 'any'),
      status: match ? match.status : 'Unknown',
      jobCount: jobs.length,
      jobs,
    };
  }

  if (act === 'assertEmpty') {
    while (true) {
      if (signal && signal.aborted) throw new Error('Run aborted');
      const jobs = await deps.listPrintJobs(printer);
      const matching = doc ? jobs.filter((j) => matchesJob(j, { printerName: printer, docContains: doc })) : jobs;
      if (matching.length === 0) {
        return { action: act, printer: printer || 'any', jobCount: 0 };
      }
      if (Date.now() - start >= timeoutMs) {
        throw new Error('Print spooler for "' + (printer || 'any') + '" still has ' + matching.length + ' job(s) after ' + timeoutMs + ' ms');
      }
      await sleep(400, signal);
    }
  }

  // waitForJob / waitAndClear
  let pollCount = 0;
  while (true) {
    if (signal && signal.aborted) throw new Error('Run aborted');
    pollCount++;

    let jobs = [];
    try {
      jobs = await deps.listPrintJobs(printer);
    } catch (e) {
      if (pollCount === 1) onLog('Spooler queue query warning: ' + e.message);
    }

    let found = jobs.find((j) => matchesJob(j, { printerName: printer, docContains: doc, minSubmittedMs }));

    // Also check PrintService Operational Event Log (catches fast thermal prints that already left queue)
    if (!found && act === 'waitForJob') {
      const evts = await deps.listRecentPrintedEvents(printer, minSubmittedMs);
      found = evts.find((e) => matchesJob(e, { printerName: printer, docContains: doc, minSubmittedMs }));
    }

    if (found) {
      let cleared = false;
      if (act === 'waitAndClear' && !found.fromEventLog && found.printer && found.id !== undefined) {
        try {
          await deps.removePrintJob(found.printer, found.id);
          cleared = true;
        } catch (e) {
          onLog('Could not remove test print job #' + found.id + ': ' + e.message);
        }
      }
      return {
        action: act,
        job: found,
        cleared,
      };
    }

    if (Date.now() - start >= timeoutMs) {
      throw new Error(
        'No print job detected in spooler' +
        (printer ? ' for "' + printer + '"' : '') +
        (doc ? ' matching "' + doc + '"' : '') +
        ' within ' + timeoutMs + ' ms'
      );
    }
    await sleep(400, signal);
  }
}

module.exports = {
  listPrinters,
  listPrintJobs,
  listRecentPrintedEvents,
  removePrintJob,
  checkSpooler,
  matchesJob,
};
