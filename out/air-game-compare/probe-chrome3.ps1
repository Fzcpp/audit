$seen = @{}
$deadline = (Get-Date).AddSeconds(20)
while ((Get-Date) -lt $deadline) {
  $p = @(Get-Process chrome -ErrorAction SilentlyContinue)
  foreach ($x in $p) {
    $key = [string]$x.Id + ":" + [string]$x.StartTime
    if (-not $seen.ContainsKey($key)) {
      $path = "<null>"
      try { if ($x.Path) { $path = $x.Path } } catch { $path = "<err>" }
      $start = "<null>"
      try { if ($x.StartTime) { $start = $x.StartTime.ToString("o") } } catch { $start = "<err>" }
      $seen[$key] = $true
      Write-Output ("SEEN ID=" + $x.Id + " NAME=" + $x.ProcessName + " PATH=" + $path + " START=" + $start + " TITLE=" + $x.MainWindowTitle)
    }
  }
  Start-Sleep -Milliseconds 100
}
Write-Output ("SEEN_TOTAL=" + $seen.Count)
