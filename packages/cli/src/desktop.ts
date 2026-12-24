import { spawn } from 'node:child_process';

/** Shows a notification of the operating system. Best effort: machines without one stay silent. */
export function desktopNotify(title: string, body: string, platform = process.platform): void {
  // The texts come from teammates, so they are passed as arguments or variables, never as script.
  const [command, args]: [string, string[]] =
    platform === 'darwin'
      ? [
          'osascript',
          ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body],
        ]
      : platform === 'win32'
        ? [
            'powershell',
            [
              '-NoProfile',
              '-Command',
              'Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $n = New-Object System.Windows.Forms.NotifyIcon; ' +
                '$n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; ' +
                '$n.ShowBalloonTip(8000, $env:SYNAPSE_TITLE, $env:SYNAPSE_BODY, "Info"); Start-Sleep 9; $n.Dispose()',
            ],
          ]
        : ['notify-send', ['--', title, body]];
  const child = spawn(command, args, {
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
    env: { ...process.env, SYNAPSE_TITLE: title, SYNAPSE_BODY: body },
  });
  child.on('error', () => undefined);
  child.unref();
}
