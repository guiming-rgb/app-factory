import http from '@ohos.net.http'

/**
 * Supabase 配置（鸿蒙端）
 * 生产工厂注入 URL / anon key，并集中管理匿名 Auth 会话。
 */
export class RequestOptions {
  method: string = 'GET'
  body: Record<string, Object> | null = null
  /** http 模块没有 PATCH，改记录走 POST + merge-duplicates */
  upsert: boolean = false
}

class HttpResult {
  status: number = 0
  body: string = ''
}

function httpMethod(name: string): http.RequestMethod {
  if (name === 'POST') return http.RequestMethod.POST
  if (name === 'DELETE') return http.RequestMethod.DELETE
  return http.RequestMethod.GET
}

async function send(url: string, method: string, headers: Record<string, string>, body: string): Promise<HttpResult> {
  const client = http.createHttp()
  try {
    const response = await client.request(url, {
      method: httpMethod(method),
      header: headers,
      extraData: body,
      expectDataType: http.HttpDataType.STRING
    })
    const result = new HttpResult()
    result.status = response.responseCode
    result.body = response.result as string
    return result
  } finally {
    client.destroy()
  }
}

export const SUPABASE_URL: string = '__SUPABASE_URL__'
export const SUPABASE_ANON_KEY: string = '__SUPABASE_ANON_KEY__'

export class SupabaseConfig {
  static readonly URL: string = SUPABASE_URL
  static readonly ANON_KEY: string = SUPABASE_ANON_KEY
  private static readonly ACCESS_TOKEN_KEY: string = 'supabase_access_token'
  private static readonly REFRESH_TOKEN_KEY: string = 'supabase_refresh_token'
  private static readonly USER_ID_KEY: string = 'supabase_user_id'
  private static sessionFlight: Promise<string> | null = null

  static isConfigured(): boolean {
    return SupabaseConfig.URL.length > 0 && SupabaseConfig.ANON_KEY.length > 0 &&
      !SupabaseConfig.URL.startsWith('__') && !SupabaseConfig.ANON_KEY.startsWith('__')
  }

  private static saveSession(session: Record<string, Object>): string {
    const accessToken = session['access_token'] != null ? String(session['access_token']) : ''
    const refreshToken = session['refresh_token'] != null ? String(session['refresh_token']) : ''
    if (!accessToken) {
      throw new Error('Supabase Auth 未返回 access_token')
    }
    // AppStorage 随应用进程保存；正式产品可替换为 Preferences/安全存储以跨重启持久化。
    AppStorage.setOrCreate<string>(SupabaseConfig.ACCESS_TOKEN_KEY, accessToken)
    if (refreshToken) AppStorage.setOrCreate<string>(SupabaseConfig.REFRESH_TOKEN_KEY, refreshToken)
    const user = session['user'] as Record<string, Object> | undefined
    if (user !== undefined && user['id'] != null) {
      AppStorage.setOrCreate<string>(SupabaseConfig.USER_ID_KEY, String(user['id']))
    }
    return accessToken
  }

  static userId(): string {
    return AppStorage.get<string>(SupabaseConfig.USER_ID_KEY) ?? ''
  }

  private static clearSession(): void {
    AppStorage.delete(SupabaseConfig.ACCESS_TOKEN_KEY)
    AppStorage.delete(SupabaseConfig.REFRESH_TOKEN_KEY)
    AppStorage.delete(SupabaseConfig.USER_ID_KEY)
  }

  private static async authRequest(
    path: string,
    body: Record<string, Object>
  ): Promise<Record<string, Object>> {
    const headers: Record<string, string> = {
      'apikey': SupabaseConfig.ANON_KEY,
      'Authorization': `Bearer ${SupabaseConfig.ANON_KEY}`,
      'Content-Type': 'application/json'
    }
    const url = `${SupabaseConfig.URL.replace(/\/$/, '')}/${path}`
    const response = await send(url, 'POST', headers, JSON.stringify(body))
    const payload = JSON.parse(response.body) as Record<string, Object>
    if (response.status < 200 || response.status >= 300) {
      const detail: Object = payload['msg'] ?? payload['message'] ?? payload['error_description'] ?? ''
      throw new Error(`Supabase Auth HTTP ${response.status}: ${String(detail)}`)
    }
    return payload
  }

  private static async createAnonymousSession(): Promise<string> {
    try {
      const empty: Record<string, Object> = {}
      const session = await SupabaseConfig.authRequest('auth/v1/signup', empty)
      return SupabaseConfig.saveSession(session)
    } catch (error) {
      throw new Error(
        `Supabase 匿名登录失败：请在 Dashboard → Authentication → Providers 中开启 Anonymous Sign-Ins。${String(error)}`
      )
    }
  }

  private static refreshBody(refreshToken: string): Record<string, Object> {
    const body: Record<string, Object> = { 'refresh_token': refreshToken }
    return body
  }

  private static async refreshSession(): Promise<string> {
    const refreshToken = AppStorage.get<string>(SupabaseConfig.REFRESH_TOKEN_KEY) ?? ''
    if (!refreshToken) return ''
    try {
      const session = await SupabaseConfig.authRequest(
        'auth/v1/token?grant_type=refresh_token',
        SupabaseConfig.refreshBody(refreshToken)
      )
      return SupabaseConfig.saveSession(session)
    } catch (_error) {
      SupabaseConfig.clearSession()
      return ''
    }
  }

  static async ensureSession(forceRenew: boolean = false): Promise<string> {
    if (!SupabaseConfig.isConfigured()) {
      throw new Error('Supabase 未配置：请填写 URL 与 anon key')
    }
    if (!forceRenew) {
      const cached = AppStorage.get<string>(SupabaseConfig.ACCESS_TOKEN_KEY) ?? ''
      if (cached) return cached
    }
    if (SupabaseConfig.sessionFlight) return SupabaseConfig.sessionFlight
    SupabaseConfig.sessionFlight = (async (): Promise<string> => {
      const refreshed = await SupabaseConfig.refreshSession()
      return refreshed || SupabaseConfig.createAnonymousSession()
    })()
    try {
      return await SupabaseConfig.sessionFlight
    } finally {
      SupabaseConfig.sessionFlight = null
    }
  }

  static async signInWithPassword(email: string, password: string): Promise<void> {
    const body: Record<string, Object> = { 'email': email, 'password': password }
    const session = await SupabaseConfig.authRequest('auth/v1/token?grant_type=password', body)
    SupabaseConfig.saveSession(session)
  }

  static async signUp(email: string, password: string): Promise<void> {
    const body: Record<string, Object> = { 'email': email, 'password': password }
    const session = await SupabaseConfig.authRequest('auth/v1/signup', body)
    if (session['access_token'] != null) SupabaseConfig.saveSession(session)
  }

  private static async rest(path: string, options: RequestOptions, token: string): Promise<HttpResult> {
    const headers: Record<string, string> = {
      'apikey': SupabaseConfig.ANON_KEY,
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Prefer': options.upsert ? 'resolution=merge-duplicates,return=representation' : 'return=representation'
    }
    const url = `${SupabaseConfig.URL.replace(/\/$/, '')}/rest/v1/${path}`
    const body = options.body === null ? '' : JSON.stringify(options.body)
    return send(url, options.method, headers, body)
  }

  static async request(path: string, options?: RequestOptions): Promise<Object | null> {
    const resolved = options ?? new RequestOptions()
    let token = await SupabaseConfig.ensureSession()
    let response = await SupabaseConfig.rest(path, resolved, token)
    if (response.status === 401) {
      token = await SupabaseConfig.ensureSession(true)
      response = await SupabaseConfig.rest(path, resolved, token)
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Supabase HTTP ${response.status}: ${response.body}`)
    }
    return response.body.length > 0 ? JSON.parse(response.body) as Object : null
  }
}
