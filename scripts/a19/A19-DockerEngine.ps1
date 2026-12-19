# A19 Docker Engine named-pipe transport helper
# Windows PowerShell 5.1 / .NET Framework. Defines functions only; performs no request
# unless Invoke-A19DockerApi is explicitly called by a caller.
# The caller must pass a relative Docker Engine API path, e.g. /_ping or /containers/json.
# Connect timeout is enforced; NamedPipeClientStream on .NET Framework does not
# support synchronous ReadTimeout/WriteTimeout. Call only bounded, known endpoints.
# No credentials are accepted or emitted. Docker Desktop local named pipe only.

function Read-A19PipeLine {
    param([System.IO.Stream]$Stream)
    $bytes = New-Object System.Collections.Generic.List[byte]
    while ($true) {
        $b = $Stream.ReadByte()
        if ($b -lt 0) { throw 'DOCKER_PIPE_EOF_IN_HEADERS' }
        if ($b -eq 10) { break }
        if ($b -ne 13) { $bytes.Add([byte]$b) }
        if ($bytes.Count -gt 16384) { throw 'DOCKER_HTTP_HEADER_LINE_TOO_LONG' }
    }
    return [Text.Encoding]::ASCII.GetString($bytes.ToArray())
}

function Read-A19PipeBytes {
    param([System.IO.Stream]$Stream,[int]$Count)
    $buffer = New-Object byte[] $Count
    $offset = 0
    while ($offset -lt $Count) {
        $read = $Stream.Read($buffer,$offset,$Count-$offset)
        if ($read -le 0) { throw 'DOCKER_PIPE_EOF_IN_BODY' }
        $offset += $read
    }
    return ,$buffer
}

function Invoke-A19DockerApi {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][ValidateSet('GET','POST','DELETE','PUT')][string]$Method,
        [Parameter(Mandatory=$true)][string]$Path,
        [object]$Body = $null,
        [string]$ContentType = 'application/json',
        [int]$TimeoutMs = 15000
    )
    if ($Path -notmatch '^/[A-Za-z0-9_./?=&%:,+-]*$') { throw 'DOCKER_API_PATH_INVALID' }
    $pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', 'docker_engine', [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::None)
    try {
        $pipe.Connect($TimeoutMs)
        $payload = [byte[]]@()
        if ($null -ne $Body) {
            if ($Body -is [byte[]]) { $payload = $Body }
            elseif ($Body -is [string]) { $payload = [Text.Encoding]::UTF8.GetBytes($Body) }
            else { $payload = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $Body -Depth 100 -Compress)) }
        }
        $headers = @(
            "$Method $Path HTTP/1.1",
            'Host: localhost',
            'Connection: close',
            'Accept: application/json'
        )
        if ($null -ne $Body) {
            $headers += "Content-Type: $ContentType"
            $headers += "Content-Length: $($payload.Length)"
        }
        $head = [Text.Encoding]::ASCII.GetBytes(($headers -join "`r`n") + "`r`n`r`n")
        $pipe.Write($head,0,$head.Length)
        if ($payload.Length -gt 0) { $pipe.Write($payload,0,$payload.Length) }
        $pipe.Flush()

        $statusLine = Read-A19PipeLine -Stream $pipe
        if ($statusLine -notmatch '^HTTP/1\.[01] ([0-9]{3})') { throw 'DOCKER_HTTP_STATUS_LINE_INVALID' }
        $status = [int]$Matches[1]
        $responseHeaders = @{}
        while ($true) {
            $line = Read-A19PipeLine -Stream $pipe
            if ($line.Length -eq 0) { break }
            $colon = $line.IndexOf(':')
            if ($colon -gt 0) {
                $name = $line.Substring(0,$colon).Trim().ToLowerInvariant()
                $value = $line.Substring($colon+1).Trim()
                $responseHeaders[$name] = $value
            }
        }

        $responseBytes = [byte[]]@()
        if ($responseHeaders.ContainsKey('content-length')) {
            $length = [int64]$responseHeaders['content-length']
            if ($length -gt 67108864) { throw 'DOCKER_RESPONSE_TOO_LARGE' }
            if ($length -gt 0) { $responseBytes = Read-A19PipeBytes -Stream $pipe -Count ([int]$length) }
        } elseif ($responseHeaders.ContainsKey('transfer-encoding') -and $responseHeaders['transfer-encoding'] -match 'chunked') {
            $memory = New-Object System.IO.MemoryStream
            try {
                while ($true) {
                    $chunkLine = Read-A19PipeLine -Stream $pipe
                    $hex = ($chunkLine -split ';',2)[0]
                    $chunkSize = [Convert]::ToInt32($hex,16)
                    if ($chunkSize -eq 0) {
                        while ((Read-A19PipeLine -Stream $pipe).Length -gt 0) { }
                        break
                    }
                    if (($memory.Length + $chunkSize) -gt 67108864) { throw 'DOCKER_RESPONSE_TOO_LARGE' }
                    $chunk = Read-A19PipeBytes -Stream $pipe -Count $chunkSize
                    $memory.Write($chunk,0,$chunk.Length)
                    $crlf = Read-A19PipeBytes -Stream $pipe -Count 2
                }
                $responseBytes = $memory.ToArray()
            } finally { $memory.Dispose() }
        }
        $responseText = [Text.Encoding]::UTF8.GetString($responseBytes)
        return [pscustomobject]@{
            StatusCode = $status
            Headers = $responseHeaders
            Body = $responseText
        }
    } finally { $pipe.Dispose() }
}

function ConvertFrom-A19DockerJson {
    param([Parameter(Mandatory=$true)][string]$Json)
    if ([string]::IsNullOrWhiteSpace($Json)) { return $null }
    return (ConvertFrom-Json -InputObject $Json)
}


function Get-A19DockerApiVersion {
    [CmdletBinding()]
    param([int]$TimeoutMs = 15000)
    $ping = Invoke-A19DockerApi -Method GET -Path '/_ping' -TimeoutMs $TimeoutMs
    if ($ping.StatusCode -ne 200 -or $ping.Body.Trim() -ne 'OK') {
        throw 'DOCKER_ENGINE_PING_FAILED'
    }
    $version = $ping.Headers['api-version']
    if ([string]::IsNullOrWhiteSpace($version) -or $version -notmatch '^\d+\.\d+$') {
        throw 'DOCKER_ENGINE_API_VERSION_MISSING'
    }
    return $version
}
