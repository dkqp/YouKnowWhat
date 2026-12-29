const publicPages = new Set(['/', '/sources', '/privacy', '/terms', '/data-deletion', '/style.css', '/demo.js', '/api/info']);
const publicAdminPages = new Set(['/admin/login', '/operator', '/operator.css', '/operator.js']);

export function publicIngress(appRequest, adminEnabled) {
  return (req, res) => {
    const path = req.url?.split('?', 1)[0];
    const read = req.method === 'GET' && publicPages.has(path);
    const webhook = path === '/webhooks/instagram' && ['GET', 'POST'].includes(req.method);
    const demo = req.method === 'POST' && path === '/api/demo';
    if (read || webhook || demo) return appRequest(req, res, 'public-site');
    if (adminEnabled && (publicAdminPages.has(path) || path?.startsWith('/ops/'))) {
      return appRequest(req, res, 'public-admin');
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Not found');
  };
}
