import { NextResponse } from 'next/server';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS, PUT, POST',
  'Access-Control-Allow-Headers': 'Range, Content-Type, Authorization',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type',
};

function needsAdminAuth(pathname) {
  return (
    pathname === '/admin' ||
    pathname.startsWith('/admin/') ||
    pathname.startsWith('/api/admin/')
  );
}

function denyAuth(message = 'Authentication required') {
  return new NextResponse(message, {
    status: 401,
    headers: {
      'WWW-Authenticate': 'Basic realm="xtream-admin", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
}

export function middleware(request) {
  const { pathname } = request.nextUrl;

  if (needsAdminAuth(pathname)) {
    const expectedPass = process.env.ADMIN_PASSWORD;
    if (!expectedPass) {
      return new NextResponse(
        'Admin panel is disabled. Set the ADMIN_PASSWORD env var and restart.',
        { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
      );
    }
    const expectedUser = process.env.ADMIN_USERNAME || 'admin';
    const header = request.headers.get('authorization') || '';
    if (!header.toLowerCase().startsWith('basic ')) return denyAuth();
    let user = '';
    let pass = '';
    try {
      const decoded = atob(header.slice(6).trim());
      const sep = decoded.indexOf(':');
      if (sep === -1) return denyAuth();
      user = decoded.slice(0, sep);
      pass = decoded.slice(sep + 1);
    } catch {
      return denyAuth('Bad Authorization header');
    }
    if (user !== expectedUser || pass !== expectedPass) return denyAuth('Forbidden');
  }

  if (request.method === 'OPTIONS') {
    return new NextResponse(null, { status: 204, headers: CORS });
  }
  const res = NextResponse.next();
  for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
  return res;
}

export const config = {
  matcher: ['/((?!_next/|favicon.ico).*)'],
};
