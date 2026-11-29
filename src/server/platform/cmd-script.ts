/**
 * A Windows batch file (CRLF) that runs `body` and exits with its exit code. cmd.exe reads batch lines in the console
 * code page (936, 437, ...), never UTF-8, so non-ASCII text switches the remaining lines to 65001 and back afterwards.
 */
export function cmdScript(body: readonly string[]): string {
  const unicode = body.some((line) => /[^\x00-\x7f]/.test(line));
  return [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    ...(unicode
      ? [
          'set "PUGPORT_CODEPAGE="',
          `for /f "tokens=*" %%a in ('chcp 2^>nul') do for %%b in (%%a) do set "PUGPORT_CODEPAGE=%%~nb"`,
          'chcp 65001 >nul 2>&1',
          ...body,
          'set "PUGPORT_EXIT=%errorlevel%"',
          'if defined PUGPORT_CODEPAGE chcp %PUGPORT_CODEPAGE% >nul 2>&1',
          'exit /b %PUGPORT_EXIT%',
        ]
      : [...body, 'exit /b %errorlevel%']),
    '',
  ].join('\r\n');
}
