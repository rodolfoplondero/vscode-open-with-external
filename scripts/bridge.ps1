# Windows PowerShell 5.1. All user-controlled input is JSON on stdin.
param([switch]$Worker)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding

function Invoke-BridgeRequest($request) {
    if ($request.action -notin @('list', 'open', 'native')) { throw 'Invalid action.' }
    $filePath = [string]$request.filePath
    if ($filePath -match '^(\\\\|//)') { throw 'Network (UNC) paths are not supported.' }
    if (-not [System.IO.File]::Exists($filePath)) { throw 'File does not exist or is not accessible.' }
    switch ($request.action) {
        'list' {
            $items = @([ExternalOpen.Associations]::List($filePath) | ForEach-Object {
                @{ id = $_.Id; name = $_.Name; recommended = $_.Recommended }
            })
            # -InputObject keeps empty and single-item arrays as JSON arrays.
            return (ConvertTo-Json -InputObject $items -Compress -Depth 4)
        }
        'open' {
            [ExternalOpen.Associations]::Open($filePath, [string]$request.handlerId)
            return '{}'
        }
        'native' {
            [ExternalOpen.Associations]::Native($filePath)
            return '{}'
        }
    }
}

try {
    Add-Type -LiteralPath (Join-Path $PSScriptRoot 'Associations.cs')
    if ($Worker) {
        while ($null -ne ($line = [Console]::In.ReadLine())) {
            if ([string]::IsNullOrWhiteSpace($line)) { continue }
            try {
                $request = $line | ConvertFrom-Json
                $data = Invoke-BridgeRequest $request
                # Embed $data directly as JSON so empty/single-item arrays stay arrays.
                [Console]::Out.WriteLine(('{"ok":true,"data":' + $data + '}'))
            } catch {
                $err = ConvertTo-Json -InputObject @{ ok = $false; error = $_.Exception.Message } -Compress -Depth 2
                [Console]::Out.WriteLine($err)
            }
            [Console]::Out.Flush()
        }
        exit 0
    }
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $data = Invoke-BridgeRequest $request
    [Console]::Out.Write($data)
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
