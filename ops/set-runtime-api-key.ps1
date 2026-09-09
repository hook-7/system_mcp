$ErrorActionPreference = 'Stop'
$secureKey = Read-Host 'OpenAI tunnel runtime API key' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
try {
  $plainKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  if ([string]::IsNullOrWhiteSpace($plainKey)) { throw 'The API key cannot be empty.' }
  [Environment]::SetEnvironmentVariable('CONTROL_PLANE_API_KEY', $plainKey, 'User')
  Write-Output 'CONTROL_PLANE_API_KEY was saved for the current Windows user. Sign out/in or restart the scheduled task to refresh inherited environment variables.'
} finally {
  if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
  Remove-Variable plainKey -ErrorAction SilentlyContinue
}
