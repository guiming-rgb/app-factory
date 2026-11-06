/**
 * Supabase 配置（鸿蒙端）
 * 生产工厂注入 URL / anon key，并集中管理匿名 Auth 会话。
 */
export const SUPABASE_URL: string = '__SUPABASE_URL__'
export const SUPABASE_ANON_KEY: string = '__SUPABASE_ANON_KEY__'

export class SupabaseConfig {
  static readonly URL: string = SUPABASE_URL
  static readonly ANON_KEY: string = SUPABASE_ANON_KEY
  private static readonly ACCESS_TOKEN_KEY: string = 'supabase_access_token'
  private static readonly REFRESH_TOKEN_KEY: string = 'supabase_refresh_token'
  private static sessionFlight: Promise<string> | null = null

  static isConfigured(): boolean {
    return this.URL.length > 0 && this.ANON_KEY.length > 0 &&
      !this.URL.startsWith('__') && !this.ANON_KEY.startsWith('__')
  }

  private static saveSession(session: Record<string, Object>): string {
    const accessToken = session['access_token'] != null ? String(session['access_token']) : ''
    const refreshToken = session['refresh_token'] != null ? String(session['refresh_token']) : ''
    if (!accessToken) {
      throw new Error('Supabase Auth 未返回 access_token')
    }
    // AppStorage 随应用进程保存；正式产品可替换为 Preferences/安全存储以跨重启持久化。
    AppStorage.setOrCreate<string>(this.ACCESS_TOKEN_KEY, accessToken)
    if (refreshToken) AppStorage.setOrCreate<string>(this.REFRESH_TOKEN_KEY, refreshToken)
    return accessToken
  }

  private static clearSession(): void {
    AppStorage.delete(this.ACCESS_TOKEN_KEY)
    AppStorage.delete(this.REFRESH_TOKEN_KEY)
  }

  private static async authRequest(
    path: string,
    body: Record<string, Object>
  ): Promise<Record<string, Object>> {
    const resp = await fetch(`${this.URL.replace(/\/$/, '')}/${path}`, {
      method: 'POST',
      headers: {
        'apikey': this.ANON_KEY,
        'Authorization': `Bearer ${this.ANON_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    })
    const payload = await resp.json() as Record<string, Object>
    if (!resp.ok) {
      const detail = payload['msg'] ?? payload['message'] ?? payload['error_description'] ?? ''
      throw new Error(`Supabase Auth HTTP ${resp.status}: ${String(detail)}`)
    }
    return payload
  }

  private static async createAnonymousSession(): Promise<string> {
    try {
      const session = await this.authRequest('auth/v1/signup', {})
      return this.saveSession(session)
    } catch (error) {
      throw new Error(
        `Supabase 匿名登录失败：请在 Dashboard → Authentication → Providers 中开启 Anonymous Sign-Ins。${String(error)}`
      )
    }
  }

  private static async refreshSession(): Promise<string> {
    const refreshToken = AppStorage.get<string>(this.REFRESH_TOKEN_KEY) ?? ''
    if (!refreshToken) return ''
    try {
      const session = await this.authRequest(
        'auth/v1/token?grant_type=refresh_token',
        { refresh_token: refreshToken }
      )
      return this.saveSession(session)
    } catch (_error) {
      this.clearSession()
      return ''
    }
  }

  static async ensureSession(forceRenew: boolean = false): Promise<string> {
    if (!this.isConfigured()) {
      throw new Error('Supabase 未配置：请填写 URL 与 anon key')
    }
    if (!forceRenew) {
      const cached = AppStorage.get<string>(this.ACCESS_TOKEN_KEY) ?? ''
      if (cached) return cached
    }
    if (this.sessionFlight) return this.sessionFlight
    this.sessionFlight = (async (): Promise<string> => {
      const refreshed = await this.refreshSession()
      return refreshed || this.createAnonymousSession()
    })()
    try {
      return await this.sessionFlight
    } finally {
      this.sessionFlight = null
    }
  }

  static async signInWithPassword(email: string, password: string): Promise<void> {
    const session = await this.authRequest(
      'auth/v1/token?grant_type=password',
      { email, password }
    )
    this.saveSession(session)
  }

  static async signUp(email: string, password: string): Promise<void> {
    const session = await this.authRequest('auth/v1/signup', { email, password })
    if (session['access_token'] != null) this.saveSession(session)
  }

  static async request(path: string, options?: {
    method?: string
    body?: Record<string, Object>
    headers?: Record<string, string>
  }): Promise<Object | null> {
    const send = async (token: string): Promise<Response> => {
      return fetch(`${this.URL.replace(/\/$/, '')}/rest/v1/${path}`, {
        method: options?.method ?? 'GET',
        headers: {
          'apikey': this.ANON_KEY,
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=representation',
          ...(options?.headers ?? {})
        },
        body: options?.body ? JSON.stringify(options.body) : undefined
      })
    }
    let token = await this.ensureSession()
    let resp = await send(token)
    if (resp.status === 401) {
      token = await this.ensureSession(true)
      resp = await send(token)
    }
    if (!resp.ok) {
      const detail = await resp.text()
      throw new Error(`Supabase HTTP ${resp.status}: ${detail}`)
    }
    if (resp.status === 204) return null
    try {
      return await resp.json()
    } catch (_error) {
      return null
    }
  }
}
