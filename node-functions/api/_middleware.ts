import crypto from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import { verifyAuthToken, type AuthPayload } from './_utils'
import { reply } from './_reply'

/** 鉴权方式：admin=己素 SSO 换发的管理员 token；service=服务端 token；onetime=一次性上传 token */
export type AuthKind = 'admin' | 'service' | 'onetime'

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthPayload
    authKind?: AuthKind
  }
}

// EdgeOne KV 绑定（变量名 IMG_RECORDS_KV）：仅边缘函数保证可用，
// node-functions 侧按全局变量读取（见 claimUploadNonce 的降级处理）。
declare global {
  // eslint-disable-next-line no-var
  var IMG_RECORDS_KV:
    | {
        get(key: string): Promise<string | null>
        put(key: string, value: string): Promise<void>
      }
    | undefined
}

const rateLimitMap = new Map<string, { count: number; resetTime: number }>()

/** 获取可信客户端 IP：优先 EdgeOne 注入的 EO-Client-IP */
export function getClientIp(req: Request): string {
  const eoIpRaw = req.headers['eo-client-ip']
  const eoIp = Array.isArray(eoIpRaw) ? eoIpRaw[0] : eoIpRaw
  if (typeof eoIp === 'string' && eoIp.trim()) return eoIp.trim()
  const xffRaw = req.headers['x-forwarded-for']
  const xff = Array.isArray(xffRaw) ? xffRaw.join(',') : xffRaw
  if (typeof xff === 'string' && xff.trim()) {
    const ips = xff.split(',').map((s) => s.trim()).filter(Boolean)
    if (ips.length > 0) return ips[ips.length - 1]
  }
  return req.socket?.remoteAddress || 'unknown'
}

/** 内存速率限制（serverless 下为尽力而为） */
export function rateLimiter(maxRequests = 60, windowMs = 60000) {
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = getClientIp(req)
    const now = Date.now()
    const record = rateLimitMap.get(ip)
    if (!record || now > record.resetTime) {
      rateLimitMap.set(ip, { count: 1, resetTime: now + windowMs })
      if (rateLimitMap.size > 1000) {
        for (const [key, rec] of rateLimitMap) {
          if (now > rec.resetTime) rateLimitMap.delete(key)
        }
      }
      return next()
    }
    if (record.count >= maxRequests) {
      return res.status(429).json(reply(429, '请求过于频繁，请稍后再试', null))
    }
    record.count++
    next()
  }
}

// ============================================================
// 服务端 token（IMGBED_SERVICE_TOKEN）：NotePro 服务端调用图床用
// ============================================================

/** 服务端 token：未配置时返回 ''，调用方一律按不匹配处理 */
export function getServiceToken(): string {
  return (process.env.IMGBED_SERVICE_TOKEN || '').trim()
}

/** constant-time 字符串比较；长度不同直接返回 false */
function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length) return false
  return crypto.timingSafeEqual(ab, bb)
}

/** 是否为服务端 token（未配置密钥时永远 false） */
export function isServiceToken(token: string): boolean {
  const secret = getServiceToken()
  if (!secret || !token) return false
  return timingSafeEqualStr(token, secret)
}

/** 服务端 token 仅放行：POST /api/upload、POST /api/file/delete（req.path 已剥离 /api 前缀） */
function isServiceAllowed(req: Request): boolean {
  if (req.method !== 'POST') return false
  return req.path === '/upload' || req.path === '/file/delete'
}

// ============================================================
// 一次性上传 token：v1.<base64url(JSON payload)>.<base64url(HMAC-SHA256)>
// payload: { exp（unix 秒）, nonce（32 位 hex）, uid, purpose: "upload" }
// HMAC 密钥 = IMGBED_SERVICE_TOKEN，对 base64url payload 段签名
// （与现有 AUTH_SECRET token 同一套“签 payload 段”的约定）
// ============================================================

export interface OneTimeUploadPayload {
  exp: number
  nonce: string
  uid: string | number
  purpose: string
}

const NONCE_KEY_PREFIX = 'upload_nonce_'

/** 验签名 + 验 exp + 验字段；失败返回 null（不抛错） */
export function verifyOneTimeToken(token: string): OneTimeUploadPayload | null {
  const secret = getServiceToken()
  if (!secret) return null
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') return null
  const [, payloadB64, sigB64] = parts
  try {
    const expected = crypto.createHmac('sha256', secret).update(payloadB64).digest()
    const sigBuf = Buffer.from(sigB64, 'base64url')
    if (sigBuf.length !== expected.length || !crypto.timingSafeEqual(sigBuf, expected)) return null
    const data = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as OneTimeUploadPayload
    if (data.purpose !== 'upload') return null
    if (typeof data.exp !== 'number' || data.exp <= Math.floor(Date.now() / 1000)) return null
    if (typeof data.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(data.nonce)) return null
    if (typeof data.uid !== 'string' && typeof data.uid !== 'number') return null
    return data
  } catch {
    return null
  }
}

export type NonceClaimResult = 'ok' | 'reused' | 'unavailable'

/**
 * nonce 防复用：查 IMG_RECORDS_KV 的 upload_nonce_<nonce>。
 * - 已存在 → 'reused'（拒绝）
 * - 不存在 → 写入该 key（值为 exp）→ 'ok'（放行）
 * - KV 未绑定或读写失败 → 'unavailable'（调用方按 401 拒绝，不放行）
 * 注意：查-写非原子，并发同 token 仍有极小窗口重复放行；token 本就是一次一签、低并发，可接受。
 */
export async function claimUploadNonce(nonce: string, exp: number): Promise<NonceClaimResult> {
  const kv = globalThis.IMG_RECORDS_KV
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') return 'unavailable'
  try {
    const key = `${NONCE_KEY_PREFIX}${nonce}`
    const existing = await kv.get(key)
    if (existing !== null && existing !== undefined) return 'reused'
    await kv.put(key, String(exp))
    return 'ok'
  } catch {
    return 'unavailable'
  }
}

/**
 * 身份验证（三路，顺序固定）：
 * 1. 服务端 token（IMGBED_SERVICE_TOKEN，constant-time 比对）→ 仅放行 POST /upload、POST /file/delete
 * 2. 一次性上传 token（v1. 开头）→ 验签 + 验 exp + KV nonce 防复用，仅放行 POST /upload
 * 3. 原有 admin token（己素 SSO 换发）→ 行为完全不变
 */
export async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json(reply(401, '未登录', null))
  }
  const token = authHeader.substring(7)

  // 1) 服务端 token
  if (isServiceToken(token)) {
    if (!isServiceAllowed(req)) {
      return res.status(401).json(reply(401, '服务端 token 无权访问该接口', null))
    }
    req.authKind = 'service'
    return next()
  }

  // 2) 一次性上传 token
  if (token.startsWith('v1.')) {
    if (!(req.method === 'POST' && req.path === '/upload')) {
      return res.status(401).json(reply(401, '一次性 token 仅可用于上传', null))
    }
    const payload = verifyOneTimeToken(token)
    if (!payload) {
      return res.status(401).json(reply(401, '一次性 token 无效或已过期', null))
    }
    const claimed = await claimUploadNonce(payload.nonce, payload.exp)
    if (claimed === 'reused') {
      return res.status(401).json(reply(401, '一次性 token 已使用', null))
    }
    if (claimed === 'unavailable') {
      console.error('[Auth] 一次性 token 校验不可用：IMG_RECORDS_KV 未绑定或读写失败')
      return res.status(401).json(reply(401, '一次性 token 校验暂不可用', null))
    }
    req.authKind = 'onetime'
    req.user = { uid: String(payload.uid), name: '', role: 'onetime', exp: payload.exp * 1000, nonce: payload.nonce }
    return next()
  }

  // 3) 原有 admin token（己素 SSO 换发）：逻辑不动
  const payload = verifyAuthToken(token)
  if (!payload) {
    return res.status(401).json(reply(401, '登录已过期，请重新登录', null))
  }
  req.authKind = 'admin'
  req.user = payload
  next()
}

/** 安全头（仅 /api 响应） */
export function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  next()
}
