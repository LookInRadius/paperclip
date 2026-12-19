#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$Container = 'paperclip-a19-test-responses',
    [string]$BaseUrl = 'http://127.0.0.1:13419'
)
$ErrorActionPreference = 'Stop'
$work = Join-Path $env:TEMP ('a19-sidecar-check-' + [guid]::NewGuid().ToString('N').Substring(0,8))
$jsPath = Join-Path $work 'check-sidecar.cjs'
try {
    New-Item -ItemType Directory -Force $work | Out-Null
    $js = @'
const http = require('node:http');
const base = new URL(process.env.A19_BASE_URL || 'http://127.0.0.1:13419');
function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({ hostname: base.hostname, port: Number(base.port), path, method, headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
(async () => {
  const models = await request('GET', '/v1/models');
  if (models.status !== 200) throw new Error('MODELS_HTTP_' + models.status + ': ' + models.body.slice(0,300));
  const modelList = JSON.parse(models.body);
  const model = modelList.data && modelList.data.find(x => x.id === 'gpt-5.6-sol');
  if (!model) throw new Error('EXPECTED_MODEL_MISSING');
  console.log('MODELS=PASS');
  const result = await request('POST', '/v1/responses', { model: 'gpt-5.6-sol', input: 'A19-NATIVE-SMOKE-01', stream: false });
  if (result.status !== 200) throw new Error('RESPONSES_HTTP_' + result.status + ': ' + result.body.slice(0,500));
  const response = JSON.parse(result.body);
  const texts = (response.output || []).flatMap(item => item.content || []).filter(part => part.type === 'output_text').map(part => part.text);
  if (!texts.some(text => /^A19-LOCAL-/.test(text))) throw new Error('EXPECTED_FIXTURE_RESPONSE_MISSING: ' + result.body.slice(0,500));
  console.log('RESPONSES=PASS');
  console.log('MODEL=' + model.id);
  console.log('FIXTURE_RESPONSE=' + texts[0]);
  console.log('RESULT=PASS_A19_SIDECAR_FUNCTIONAL');
})().catch(error => { console.error('RESULT=FAIL_A19_SIDECAR_FUNCTIONAL'); console.error(error.message); process.exitCode = 1; });
'@
    [System.IO.File]::WriteAllText($jsPath, $js, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host '=== COPY FUNCTIONAL CHECK ==='
    docker cp $jsPath ($Container + ':/tmp/a19-sidecar-check.cjs')
    if ($LASTEXITCODE -ne 0) { throw 'SIDECAR_SCRIPT_COPY_FAILED' }
    Write-Host "`n=== TEST MODELS AND RESPONSES ==="
    docker exec -e A19_BASE_URL=$BaseUrl $Container node /tmp/a19-sidecar-check.cjs
    if ($LASTEXITCODE -ne 0) { throw 'SIDECAR_FUNCTIONAL_CHECK_FAILED' }
}
finally {
    if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
}
