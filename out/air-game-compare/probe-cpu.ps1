function Snap {
  $p = @(Get-Process chrome -ErrorAction SilentlyContinue)
  $cpu = 0.0
  if ($p.Count -gt 0) { $cpu = ($p | Measure-Object CPU -Sum).Sum }
  return @{ count = $p.Count; cpu = $cpu }
}
$a = Snap
Start-Sleep -Seconds 10
$b = Snap
Write-Output ("chromeCount=" + $b.count + " cpuA=" + [math]::Round($a.cpu, 1) + " cpuB=" + [math]::Round($b.cpu, 1) + " deltaCpu10s=" + [math]::Round(($b.cpu - $a.cpu), 1))
$nodes = @(Get-Process node -ErrorAction SilentlyContinue)
foreach ($n in $nodes) {
  $start = "<null>"
  try { $start = $n.StartTime.ToString("HH:mm:ss") } catch {}
  Write-Output ("NODE pid=" + $n.Id + " start=" + $start + " cpuSec=" + [math]::Round($n.CPU, 1) + " wsMB=" + [math]::Round($n.WorkingSet64 / 1MB, 0))
}
Get-ChildItem "D:/Projects2027/lowpoly-game/.team/slots" -Filter "slot-*" | ForEach-Object {
  Write-Output ("SLOT " + $_.Name + " mtime=" + $_.LastWriteTime.ToString("HH:mm:ss"))
}
