import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

// PWA assets are fetched by the browser without cookies (the manifest and its
// icons especially), so they must never be redirected to the login page.
const PUBLIC_ASSETS = new Set([
  '/favicon.ico',
  '/logo.png',
  '/manifest.webmanifest',
  '/sw.js',
  '/offline.html',
  '/apple-icon.png',
  '/badge-96.png',
])

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl

  // API routes check the session themselves, and the assets above are public,
  // so neither needs a user here. Bailing out before auth.getUser() keeps every
  // API call — slip upload, chat polling — from paying for a round trip to
  // Supabase Auth that nothing reads. The matcher below skips these paths too;
  // this guard is what makes that safe.
  if (pathname.startsWith('/api') || pathname.startsWith('/_next') || pathname.startsWith('/icon') || PUBLIC_ASSETS.has(pathname)) {
    return NextResponse.next({ request })
  }

  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() { return request.cookies.getAll() },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  const { data: { user } } = await supabase.auth.getUser()

  const isLoginPage = pathname.startsWith('/login') || pathname.startsWith('/reset-password') || pathname.startsWith('/auth/callback')
  const isAdminPage = pathname.startsWith('/admin')

  // Admin user on non-admin pages → redirect to dashboard
  if (user?.email === process.env.ADMIN_EMAIL && !isAdminPage && !isLoginPage) {
    const url = request.nextUrl.clone()
    url.pathname = '/admin/dashboard'
    return NextResponse.redirect(url)
  }

  // Admin routes — ต้อง login + เป็น admin email
  if (isAdminPage) {
    if (!user || user.email !== process.env.ADMIN_EMAIL) {
      const url = request.nextUrl.clone()
      url.pathname = '/login'
      return NextResponse.redirect(url)
    }
    return supabaseResponse
  }

  if (!user && !isLoginPage) {
    const url = request.nextUrl.clone()
    url.pathname = '/login'
    return NextResponse.redirect(url)
  }

  if (user && isLoginPage) {
    const url = request.nextUrl.clone()
    url.pathname = user.email === process.env.ADMIN_EMAIL ? '/admin/dashboard' : '/'
    return NextResponse.redirect(url)
  }

  return supabaseResponse
}

export const config = {
  // Paths that never need a session are left out entirely, so they do not even
  // start the middleware. /auth/callback must stay in: it finishes a login.
  matcher: [
    '/((?!api/|_next/|icon|favicon.ico|logo.png|manifest.webmanifest|sw.js|offline.html|apple-icon.png|badge-96.png).*)',
  ],
}
