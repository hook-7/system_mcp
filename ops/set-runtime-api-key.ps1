param([ValidatePattern('^[A-Za-z_][A-Za-z0-9_]*$')][string]$ApiKeyEnv = 'CONTROL_PLANE_API_KEY')
$ErrorActionPreference = 'Stop'
$secureKey = Read-Host "OpenAI tunnel runtime API key for $ApiKeyEnv" -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
try {
  $plainKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  if ([string]::IsNullOrWhiteSpace($plainKey)) { throw 'The API key cannot be empty.' }
  [Environment]::SetEnvironmentVariable($ApiKeyEnv, $plainKey, 'User')
  Write-Output "$ApiKeyEnv was saved for the current Windows user. Restart the supervisor/scheduled task to load the updated key."
} finally {
  if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
  Remove-Variable plainKey -ErrorAction SilentlyContinue
}
