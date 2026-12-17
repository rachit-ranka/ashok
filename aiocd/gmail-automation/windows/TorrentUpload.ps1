<#
  Torrent portal -> AIOCD automation uploader (runs on a Windows machine in India).

  Torrent's portal (tplapp.com) refuses requests from outside India, so Google Apps Script can't
  download the invoice CSVs itself. This script does the downloading and hands each new CSV to the
  Apps Script web app, which fixes it, writes the AIOCD CSV, emails it and logs it (Torrent.gs).

  Files, all in the same folder as this script:
    torrent-config.json   settings (copy torrent-config.example.json and fill it in)
    torrent-sent.txt      invoice numbers already handed over (created by the script)
    torrent-upload.log    what each run did (created by the script)

  Usage (PowerShell 5.1 or later, built into Windows):
    powershell -NoProfile -ExecutionPolicy Bypass -File TorrentUpload.ps1 -Test   # check portal + web app, upload nothing
    powershell -NoProfile -ExecutionPolicy Bypass -File TorrentUpload.ps1         # upload new invoices
  Task Scheduler runs the second form every hour (see MANUAL.md -> "Torrent").
#>
param([switch]$Test)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$here      = Split-Path -Parent $MyInvocation.MyCommand.Path
$cfgFile   = Join-Path $here 'torrent-config.json'
$stateFile = Join-Path $here 'torrent-sent.txt'
$logFile   = Join-Path $here 'torrent-upload.log'
$culture   = [Globalization.CultureInfo]::InvariantCulture

function Log([string]$msg) {
  $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  ' + $msg
  Write-Host $line
  Add-Content -Path $logFile -Value $line -Encoding UTF8
}

# Statuses after which an invoice is never sent again (anything else is retried next run).
$final = @('OK', 'REVIEW', 'NO ITEMS', 'ALREADY', 'GAVE UP')

function Get-PortalInvoices($cfg, [datetime]$since) {
  $origin = ([uri]$cfg.portalUrl).GetLeftPart([UriPartial]::Authority)
  $maxPages = if ($cfg.maxPages) { [int]$cfg.maxPages } else { 3 }
  $all = @()
  for ($page = 1; $page -le $maxPages; $page++) {
    $url = $cfg.portalUrl
    if ($page -gt 1) { $url += "&page=$page" }
    # The portal's list page is slow: 1-2 minutes is normal.
    $html = (Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 600).Content
    $rows = @()
    foreach ($tr in [regex]::Matches($html, '<tr class="grid(?:Alt)?Row">[\s\S]*?</tr>')) {
      $tds = @([regex]::Matches($tr.Value, '<td[^>]*>([\s\S]*?)</td>') | ForEach-Object { ($_.Groups[1].Value -replace '<[^>]+>', '').Trim() })
      $a = [regex]::Match($tr.Value, 'href="([^"]*/Invdata/Download\?[^"]*)"')
      if ($tds.Count -lt 4 -or -not $a.Success) { continue }
      $day = [datetime]::MinValue
      if (-not [datetime]::TryParseExact($tds[2], 'dd-MM-yyyy', $culture, [Globalization.DateTimeStyles]::None, [ref]$day)) { continue }
      $rows += [pscustomobject]@{ Date = $tds[2]; Day = $day; InvNo = $tds[3]; Href = $origin + ($a.Groups[1].Value -replace '&amp;', '&') }
    }
    if ($page -eq 1 -and $rows.Count -eq 0) { throw 'The portal page shows no invoices. Is portalUrl still the "All Invoice" link?' }
    $recent = @($rows | Where-Object { $_.Day -ge $since })
    $all += $recent
    $hasNext = $html -match '&(amp;)?page=\d+">&gt;</a>'
    # The portal lists newest first: stop once a page reaches invoices older than "since".
    if (-not $hasNext -or $recent.Count -lt $rows.Count) { break }
  }
  return @($all | Sort-Object Day, InvNo)
}

function Send-Invoice($cfg, $inv) {
  $resp = Invoke-WebRequest -Uri $inv.Href -UseBasicParsing -TimeoutSec 300
  $csv = if ($resp.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($resp.Content) } else { [string]$resp.Content }
  $fileName = $inv.InvNo + '.csv'
  $cd = [string]$resp.Headers['Content-Disposition']
  if ($cd -match 'filename="?([^";]+)') { $fileName = $Matches[1] }
  $body = @{ token = $cfg.uploadToken; invNo = $inv.InvNo; date = $inv.Date; fileName = $fileName; csv = $csv } | ConvertTo-Json -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($body)
  for ($try = 1; $try -le 3; $try++) {
    $res = Invoke-RestMethod -Uri $cfg.webAppUrl -Method Post -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 300
    if ($null -eq $res -or $null -eq $res.PSObject.Properties['ok']) {
      throw 'The web app did not answer with JSON. Check webAppUrl, and that the deployment has access "Anyone".'
    }
    if ($res.status -ne 'BUSY') { return $res }
    Start-Sleep -Seconds 90   # the 5-minute Gmail run holds a lock for a few minutes at most
  }
  return $res
}

try {
  if (-not (Test-Path $cfgFile)) { throw "Missing $cfgFile. Copy torrent-config.example.json to torrent-config.json and fill it in." }
  $cfg = Get-Content $cfgFile -Raw | ConvertFrom-Json
  foreach ($k in 'portalUrl', 'webAppUrl', 'uploadToken', 'since') {
    if (-not $cfg.$k -or $cfg.$k -match 'PASTE-') { throw "Fill in ""$k"" in torrent-config.json." }
  }
  $since = [datetime]::ParseExact($cfg.since, 'yyyy-MM-dd', $culture)

  $sent = @{}
  if (Test-Path $stateFile) { Get-Content $stateFile | ForEach-Object { if ($_.Trim()) { $sent[$_.Trim()] = $true } } }

  if ($Test) {
    $ping = Invoke-RestMethod -Uri ($cfg.webAppUrl + '?token=' + [uri]::EscapeDataString($cfg.uploadToken)) -TimeoutSec 120
    if ($ping.ok) { Log 'Web app: OK (URL and token accepted)' } else { Log ('Web app: REFUSED: ' + $ping.error) }
  }

  $list = Get-PortalInvoices $cfg $since
  $new = @($list | Where-Object { -not $sent.ContainsKey($_.InvNo) })
  Log ("Portal: {0} invoice(s) since {1}, {2} not sent yet." -f $list.Count, $cfg.since, $new.Count)

  if ($Test) {
    foreach ($inv in $list) { Log ('  {0}  {1}  {2}' -f $inv.Date, $inv.InvNo, $(if ($sent.ContainsKey($inv.InvNo)) { 'sent' } else { 'new' })) }
    Log 'Test only: nothing was uploaded.'
    exit 0
  }

  $failed = 0
  foreach ($inv in $new) {
    try {
      $res = Send-Invoice $cfg $inv
      if ($final -contains $res.status) {
        Add-Content -Path $stateFile -Value $inv.InvNo -Encoding UTF8
        Log ('{0} ({1}): {2}' -f $inv.InvNo, $inv.Date, $res.status)
      } else {
        $failed++
        Log ('{0} ({1}): {2} {3} (will retry next run)' -f $inv.InvNo, $inv.Date, $res.status, $res.error)
      }
    } catch {
      $failed++
      Log ('{0} ({1}): FAILED: {2} (will retry next run)' -f $inv.InvNo, $inv.Date, $_.Exception.Message)
    }
  }
  if ($failed) { exit 1 } else { exit 0 }
} catch {
  Log ('ERROR: ' + $_.Exception.Message)
  exit 1
}
