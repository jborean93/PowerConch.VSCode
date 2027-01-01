"Running PowerConch demo - RPID [$([Runspace]::DefaultRunspace.Id)] - PID [$pid]"
$test = 123
$a = ''

1 | ForEach-Object -Parallel {
    $line = "Running in parallel [$_] - RPID [$([Runspace]::DefaultRunspace.Id)] - PID [$pid]"
    $line
}

Start-Job {
    $line = "Running in job - RPID [$([Runspace]::DefaultRunspace.Id)] - PID [$pid]"
    $line
} | Receive-Job -Wait -AutoRemoveJob

pwsh {
    $line = "Running in pwsh minishell - RPID [$([Runspace]::DefaultRunspace.Id)] - PID [$pid]"
    $line
}
