$procs = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'")
Write-Output ("CHROME_COUNT=" + $procs.Count)
foreach ($p in $procs) {
  $cmd = ""
  if ($p.CommandLine) { $cmd = $p.CommandLine.Substring(0, [Math]::Min(240, $p.CommandLine.Length)) }
  Write-Output ("PID=" + $p.ProcessId + " PPID=" + $p.ParentProcessId + " START=" + $p.CreationDate + " CMD=" + $cmd)
}
