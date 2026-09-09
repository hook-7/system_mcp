process.env.VALIDATION_EXISTING = '1';
process.env.VALIDATION_PORT = process.env.WINDOWS_COMPUTER_HTTP_PORT || '8765';
await import('./validate-live.mjs');
