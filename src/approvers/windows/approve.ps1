# blindfill's approval prompt on Windows (Windows PowerShell 5.1, which can call Windows Runtime APIs).
#
# Reads one request as JSON on stdin and writes one answer as JSON on stdout. "approve" only comes
# from Windows Hello verifying the person (fingerprint, face or the Windows Hello PIN). There is no
# switch or variable that makes it say yes.

$ErrorActionPreference = 'Stop'
function Send-Answer([string]$decision, $ids, [string]$detail) {
  $o = [ordered]@{ decision = $decision; itemIds = @($ids); detail = $detail }
  [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress))
  exit 0
}
function Get-Clean([string]$s, [int]$max = 120) {
  if (-not $s) { return '' }
  $t = ($s -replace '[\p{Cc}\u202A-\u202E\u2066-\u2069]', ' ').Trim()
  if ($t.Length -gt $max) { $t = $t.Substring(0, $max - 3) + '...' }
  return $t
}

try { $req = [Console]::In.ReadToEnd() | ConvertFrom-Json } catch { Send-Answer 'error' @() 'unreadable request' }

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType = WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Wait-Op($op, [Type]$type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $null = $task.Wait(-1)
  return $task.Result
}

$avail = Wait-Op ([Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])
if ($req.kind -eq 'probe') {
  if ("$avail" -eq 'Available') { Send-Answer 'available' @() '' } else { Send-Answer 'unavailable' @() "Windows Hello is $avail" }
}
if ("$avail" -ne 'Available') { Send-Answer 'unavailable' @() "Windows Hello is $avail" }

$chosen = $null
if ($req.kind -eq 'login') {
  $cands = @($req.candidates)
  if ($cands.Count -eq 0) { Send-Answer 'deny' @() 'nothing to approve' }
  Add-Type -AssemblyName System.Windows.Forms
  $form = New-Object System.Windows.Forms.Form
  $form.Text = 'blindfill'
  $form.Width = 520; $form.Height = 300; $form.TopMost = $true; $form.StartPosition = 'CenterScreen'
  $label = New-Object System.Windows.Forms.Label
  $label.Left = 12; $label.Top = 10; $label.Width = 480; $label.Height = 70
  $why = Get-Clean $req.reason 160
  if (-not $why) { $why = '(none given)' }
  $label.Text = "An agent wants to sign in to $(Get-Clean $req.site 80).`nAgent, by its own description: $(Get-Clean $req.agent 40)`nIts reason: $why`nChoose the login. Windows Hello confirms the choice."
  $list = New-Object System.Windows.Forms.ListBox
  $list.Left = 12; $list.Top = 85; $list.Width = 480; $list.Height = 110
  foreach ($c in $cands) { [void]$list.Items.Add("$(Get-Clean $c.title 50)  -  $(Get-Clean $c.username 60)") }
  $list.SelectedIndex = 0
  $ok = New-Object System.Windows.Forms.Button
  $ok.Text = 'Continue'; $ok.Left = 300; $ok.Top = 210; $ok.DialogResult = 'OK'
  $no = New-Object System.Windows.Forms.Button
  $no.Text = 'Deny'; $no.Left = 400; $no.Top = 210; $no.DialogResult = 'Cancel'
  $form.Controls.AddRange(@($label, $list, $ok, $no))
  $form.AcceptButton = $ok; $form.CancelButton = $no
  if ($form.ShowDialog() -ne 'OK') { Send-Answer 'deny' @() 'denied in the chooser' }
  $chosen = $cands[[Math]::Max(0, $list.SelectedIndex)]
  $message = "Let $(Get-Clean $req.agent 40) sign in to $(Get-Clean $req.site 80) as $(Get-Clean $chosen.username 60) ($(Get-Clean $chosen.title 50))"
} elseif ($req.kind -eq 'pair') {
  $message = "Pair a browser extension that shows the code $(Get-Clean $req.code 12)"
} else {
  Send-Answer 'deny' @() 'unknown request kind'
}

$result = Wait-Op ([Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync($message)) ([Windows.Security.Credentials.UI.UserConsentVerificationResult])
if ("$result" -eq 'Verified') {
  if ($chosen) { Send-Answer 'approve' @($chosen.id) 'approved with Windows Hello' } else { Send-Answer 'approve' @() 'approved with Windows Hello' }
}
Send-Answer 'deny' @() "Windows Hello: $result"
