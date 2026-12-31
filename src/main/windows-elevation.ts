import { spawn } from 'node:child_process';
import path from 'node:path';
import type { ElevationState } from '../shared/user-requests.js';
import { childEnv } from './exec.js';

// Windows receives the PowerShell script as one encoded argument. Native UAC
// owns the approval and the launcher never waits on the elevated command itself.
export const WINDOWS_ELEVATION_LAUNCHER = String.raw`
$ErrorActionPreference = 'Stop'
try {
  [Console]::InputEncoding = [System.Text.Encoding]::UTF8
  $inputSpec = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $arguments = '-NoProfile -EncodedCommand ' + $inputSpec.script
  $programFiles = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)
  $powerShell = Join-Path $programFiles 'PowerShell\7\pwsh.exe'
  if (!(Test-Path -LiteralPath $powerShell -PathType Leaf)) { $powerShell = Join-Path $PSHOME 'powershell.exe' }
  $null = Start-Process -FilePath $powerShell -ArgumentList $arguments -WorkingDirectory $inputSpec.folder -Verb RunAs -PassThru
  exit 0
} catch {
  $cause = $_.Exception
  while ($null -ne $cause) {
    if ($cause -is [System.ComponentModel.Win32Exception] -and $cause.NativeErrorCode -eq 1223) { exit 2 }
    $cause = $cause.InnerException
  }
  exit 3
}
`;

export function launchWindowsElevation(command: string, folder: string): Promise<Exclude<ElevationState, 'requested'>> {
  const windows = process.env.SystemRoot;
  if (process.platform !== 'win32' || !windows) return Promise.resolve('failed');
  const program = path.win32.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(WINDOWS_ELEVATION_LAUNCHER, 'utf16le').toString('base64');
  return new Promise(resolve => {
    const launcher = spawn(program, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      cwd: folder, windowsHide: true, env: childEnv(), stdio: ['pipe', 'ignore', 'ignore']
    });
    const timer = setTimeout(() => { resolve('unconfirmed'); launcher.kill(); }, 120_000);
    launcher.once('error', () => { clearTimeout(timer); resolve('failed'); });
    launcher.once('close', code => {
      clearTimeout(timer);
      resolve(code === 0 ? 'started' : code === 2 ? 'declined' : code === 3 ? 'failed' : 'unconfirmed');
    });
    launcher.stdin.on('error', () => { /* the launcher exit status supplies the outcome */ });
    launcher.stdin.end(JSON.stringify({ folder, script: Buffer.from(command, 'utf16le').toString('base64') }));
  });
}
