const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execute = promisify(execFile);

function createDesktopStartup(root, game, run = execute) {
  const task = 'Melvor2 Calculator - ' + createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 16);
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  const startup = "Start-Process -FilePath " + quote(process.execPath) + " -WorkingDirectory " + quote(root) +
    " -ArgumentList " + quote('"' + path.join(root, 'start.cjs') + '" "' + game + '" --background --no-open') +
    ' -WindowStyle Hidden -Wait';
  const encoded = Buffer.from(startup, 'utf16le').toString('base64');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$name = $env:MELVOR_STARTUP_TASK',
    '$existing = Get-ScheduledTask -TaskName $name -TaskPath "\\" -ErrorAction SilentlyContinue',
    "if ($env:MELVOR_STARTUP_MODE -eq 'enable') {",
    '  $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name',
    '  $args = "-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand " + $env:MELVOR_STARTUP_PROGRAM',
    '  $action = New-ScheduledTaskAction -Execute $env:MELVOR_STARTUP_POWERSHELL -Argument $args',
    '  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user',
    '  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited',
    '  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew',
    '  Register-ScheduledTask -TaskName $name -TaskPath "\\" -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null',
    "  'enabled'",
    "} elseif ($env:MELVOR_STARTUP_MODE -eq 'disable') {",
    '  if ($existing) { Unregister-ScheduledTask -InputObject $existing -Confirm:$false }',
    "  'disabled'",
    '} elseif ($existing -and $existing.State -ne "Disabled") {',
    "  'enabled'",
    "} else { 'disabled' }"
  ].join('\n');
  return async mode => {
    if (!['status', 'enable', 'disable'].includes(mode) || process.platform !== 'win32') return 'unavailable';
    try {
      const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        timeout: 15000, windowsHide: true,
        env: { ...process.env, MELVOR_STARTUP_TASK: task, MELVOR_STARTUP_MODE: mode,
          MELVOR_STARTUP_PROGRAM: encoded, MELVOR_STARTUP_POWERSHELL: powershell }
      });
      const result = stdout.trim();
      return ['enabled', 'disabled'].includes(result) ? result : 'unavailable';
    } catch { return 'unavailable'; }
  };
}

async function acquireDesktopRun(root) {
  const file = path.join(root, 'calculator-running.json');
  // A copied lock can point at a live process still serving the previous directory.
  const realRoot = fs.realpathSync(root);
  const rootId = createHash('sha256').update(process.platform === 'win32' ? realRoot.toLowerCase() : realRoot).digest('hex');
  const report = url => fs.writeFileSync(file, JSON.stringify({ pid: process.pid, url, rootId }));
  for (let attempts = 0; attempts < 32; attempts++) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, rootId }), { flag: 'wx' });
      const release = () => {
        try {
          if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid) fs.unlinkSync(file);
        } catch { /* Closed or no longer owned. */ }
      };
      process.once('exit', release);
      return { report, release };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    let raw, existing;
    try { raw = fs.readFileSync(file, 'utf8'); existing = JSON.parse(raw); } catch { /* Startup may be writing the record. */ }
    if (Number.isSafeInteger(existing?.pid) && existing.pid > 0 && existing.pid <= 0x7fffffff) {
      let alive = false;
      try {
        process.kill(existing.pid, 0);
        alive = true;
      } catch (error) {
        if (error.code === 'ESRCH') {
          try { if (fs.readFileSync(file, 'utf8') === raw) fs.unlinkSync(file); } catch { /* Another launch retried first. */ }
          continue;
        }
      }
      if (alive && /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+\/$/.test(existing.url ?? '')) {
        let moved = existing.rootId && existing.rootId !== rootId;
        if (!existing.rootId) {
          // Legacy records have no directory identifier. Check only the local landing page.
          try {
            const page = await fetch(existing.url, { redirect: 'error', signal: AbortSignal.timeout(2500) });
            moved = page.status === 422 || page.status === 503;
            await page.body?.cancel();
          } catch { /* A transient timeout must not start a second queue. */ }
        }
        if (moved) throw Error('检测到旧目录的计算器仍在运行。请先退出旧计算器及其后台助手，再从新目录启动。 / Close the calculator and its helper in the old folder, then start from the new folder.');
        return { existing: existing.url };
      }
    } else if (raw !== undefined) {
      // A crash during the initial write can leave an empty or truncated record.
      // Never remove a fresh record while another process is publishing its URL.
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > 30000 && fs.readFileSync(file, 'utf8') === raw) {
          fs.unlinkSync(file);
          continue;
        }
      } catch { /* Another launcher may have reclaimed it. */ }
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('工具正在启动或后台助手尚未就绪，请稍后重试。 / Calculator startup is still pending. Please try again shortly.');
}

module.exports = { createDesktopStartup, acquireDesktopRun };
