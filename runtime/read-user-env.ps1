$ErrorActionPreference = 'Stop'
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
  # Windows PowerShell 5.1 returns JSON arrays as one pipeline object. Do not
  # wrap that pipeline in @(), which would turn each dictionary key into an array.
  $names = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
  $values = @{}
  foreach ($name in $names) {
    if ($name -isnot [string] -or $name -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') { throw 'INVALID_ENVIRONMENT_NAME' }
    $value = [Environment]::GetEnvironmentVariable($name, 'User')
    if (-not [string]::IsNullOrWhiteSpace($value)) { $values[$name] = $value }
  }
  # Private pipe to the parent; never sent to service logs or the terminal.
  [Console]::Write(($values | ConvertTo-Json -Compress))
} catch {
  # Diagnostic metadata only; never print the exception message or a key value.
  [Console]::Write((@{ error = 'USER_ENVIRONMENT_READ_FAILED'; type = $_.Exception.GetType().FullName;
    line = $_.InvocationInfo.ScriptLineNumber } | ConvertTo-Json -Compress))
  exit 1
}
