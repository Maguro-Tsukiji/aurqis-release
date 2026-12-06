# Owner-run connection helper. Do not run through an assistant output-capturing tool.
# Only the owner copies this into the verified notification Worker's OAuth consent form.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$file = Join-Path $env:LOCALAPPDATA 'aurqis2\adapters\dot-notifications\worker-credentials.dpapi.json'
$saved = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
$secure = $saved.DOT_MCP_TOKEN | ConvertTo-SecureString
$value = [System.Net.NetworkCredential]::new('', $secure).Password
$form = New-Object Windows.Forms.Form
$form.Text = 'AURQIS2 Dot MCP connection'
$form.Width = 560; $form.Height = 190
$label = New-Object Windows.Forms.Label
$notifyTarget = if ([string]::IsNullOrWhiteSpace($env:AURQIS2_DOT_NOTIFY_URL)) { 'your configured notification Worker (AURQIS2_DOT_NOTIFY_URL)' } else { $env:AURQIS2_DOT_NOTIFY_URL }
$label.Text = "Paste only into the OAuth approval page on $notifyTarget. Never paste in chat. Clear the clipboard afterwards."
$label.SetBounds(15, 15, 510, 40)
$box = New-Object Windows.Forms.TextBox
$box.SetBounds(15, 60, 510, 25)
$box.ReadOnly = $true; $box.UseSystemPasswordChar = $true; $box.Text = $value
$copy = New-Object Windows.Forms.Button
$copy.Text = 'Copy MCP key'; $copy.SetBounds(15, 100, 150, 30)
$copy.Add_Click({ [Windows.Forms.Clipboard]::SetText($box.Text); $copy.Text = 'Copied' })
$form.Controls.AddRange(@($label, $box, $copy))
[void]$form.ShowDialog()
$box.Text = ''; $value = $null; $secure = $null
$form.Dispose()
