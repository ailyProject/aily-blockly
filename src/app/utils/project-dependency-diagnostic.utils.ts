/** Keep npm's actionable error while excluding request metadata from the UI and log. */
export function projectDependencyInstallDiagnostic(failure: unknown): string {
  const diagnostic = failure as { message?: unknown; code?: unknown } | undefined;
  const message = typeof failure === 'string' ? failure : diagnostic?.message;
  if (typeof message !== 'string') return '';

  const withoutIpc = message.replace(/^Error invoking remote method '(?:library-dependencies|npm-run)': (?:Error:\s*)?/i, '');
  const lines = withoutIpc.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\0/g, '').split(/\r\n|\n|\r/)
    .map(line => line.replace(/^\s*npm\s+(?:ERR!|error)\s*/i, '').trim())
    .filter(line => line && !/^(?:at\s|[{}\[\],]|(?:request\s+|response\s+|raw\s+)?headers\b)/i.test(line))
    .filter(line => !/^["']?(?:accept(?:-[\w-]+)?|cache-control|connection|content-[\w-]+|host|user-agent|www-authenticate)["']?\s*:/i.test(line))
    .map(line => line
      .replace(/(?:^|\s)["']?(?:proxy-authorization|authorization|cookie|set-cookie|x-[\w-]+|_?authToken|_auth|access_token|refresh_token|password|token|secret|api[_-]?key)["']?\s*[:=].*$/i, '')
      .replace(/\b(?:Bearer|Basic)\s+\S+|\bnpm_[a-z\d]{16,}\b/gi, '[已隐藏]')
      .replace(/https?:\/\/[^\s"'<>]+/gi, value => {
        try { return new URL(value).origin; }
        catch { return '[仓库地址已隐藏]'; }
      }).trim())
    .filter(Boolean);
  const code = diagnostic?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z\d_]{2,49}$/.test(code) && !lines.some(line => line.includes(code))) {
    lines.unshift(code);
  }
  return [...new Set(lines)].join('\n').slice(0, 4096);
}
