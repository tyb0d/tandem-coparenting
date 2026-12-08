// The host this request was addressed to. Forwarded headers are only believed
// when the operator says a proxy sets them; otherwise anyone could forge them.
export function requestHost(req, app) {
  const fwd = app.trustProxy ? String(req.headers['x-forwarded-host'] ?? '').split(',')[0].trim() : '';
  return fwd || req.headers.host;
}

// Base URL for links. Prefer the configured public address.
export function baseUrl(req, app) {
  if (app.appUrl) return app.appUrl;
  const fwdProto = app.trustProxy ? String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() : '';
  return `${fwdProto || (app.secureCookies ? 'https' : 'http')}://${requestHost(req, app)}`;
}

// The visitor's address, for rate limits. Behind a proxy the socket address is
// the proxy's, shared by everyone, so use the last X-Forwarded-For entry: the
// one our proxy added. Earlier entries come from the client and can be forged.
export function clientIp(req, app) {
  if (app.trustProxy) {
    const hops = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (hops.length) return hops[hops.length - 1];
  }
  return req.socket.remoteAddress ?? 'unknown';
}
