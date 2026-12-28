$p = @(Get-Process chrome -ErrorAction SilentlyContinue)
Write-Output ("GP_COUNT=" + $p.Count)
foreach ($x in $p) {
  $path = "<null>"
  try { if ($x.Path) { $path = $x.Path } } catch { $path = "<err>" }
  $start = "<null>"
  try { if ($x.StartTime) { $start = $x.StartTime.ToString("o") } } catch { $start = "<err>" }
  Write-Output ("ID=" + $x.Id + " NAME=" + $x.ProcessName + " PATH=" + $path + " START=" + $start + " TITLE=" + $x.MainWindowTitle)
}
$cim = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'chrome*' })
Write-Output ("CIM_CHROME_LIKE_COUNT=" + $cim.Count)
foreach ($c in $cim) {
  $cmd = ""
  if ($c.CommandLine) { $cmd = $c.CommandLine.Substring(0, [Math]::Min(220, $c.CommandLine.Length)) }
  Write-Output ("CIM: NAME=" + $c.Name + " PID=" + $c.ProcessId + " CMD=" + $cmd)
}
