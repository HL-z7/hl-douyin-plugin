/**
 * 接口调用与通用小工具。所有组件都从这里取，不各自 fetch。
 *
 * 接口约定见 lib/web.js 文件头：401 未登录、403 封禁或越权、404 会话不存在、
 * 409 聊天会话已不在（前端应退回账号列表）、429 限流、400 本次操作失败、500 故障。
 */

/** 挂载路径，取自当前 URL 的第一段，对应配置项 `web.base`（默认 /douyin） */
export const BASE = "/" + (location.pathname.split("/").filter(Boolean)[0] || "douyin")

/**
 * 统一的接口调用，路径相对 `${BASE}/api`。
 * @param {string} path 形如 `/accounts`
 * @param {{method?: string, body?: object}} [opts]
 * @returns {Promise<object>} 已解析的 JSON；响应体不是 JSON 时返回空对象
 * @throws {Error & {status: number}} 非 2xx 时抛出，status 挂 HTTP 状态码
 */
export async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(BASE + "/api" + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  })
  let data = {}
  try {
    data = await res.json()
  } catch {}
  if (!res.ok) {
    const error = new Error(data.error || `请求失败(${res.status})`)
    error.status = res.status
    throw error
  }
  return data
}

/** 昵称首字作头像。emoji 要按码点取，用 [0] 会截出半个代理对 */
export function initial(name) {
  return [...String(name || "?")][0] || "?"
}

const pad = n => String(n).padStart(2, "0")

/** 「今天 14:05」/「昨天 22:31」/「9-1 08:12」，跨年带年份。0 返回「—」 */
export function clockText(ts) {
  const t = Number(ts)
  if (!t) return "—"
  const d = new Date(t)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const day = new Date()
  const same = (a, b) => a.toDateString() === b.toDateString()
  if (same(d, day)) return `今天 ${hm}`
  day.setDate(day.getDate() - 1)
  if (same(d, day)) return `昨天 ${hm}`
  if (d.getFullYear() !== new Date().getFullYear()) return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
  return `${d.getMonth() + 1}-${d.getDate()} ${hm}`
}

/** 「3 天后」「5 小时前」这类相对时间 */
export function relText(ts) {
  const t = Number(ts)
  if (!t) return "—"
  const diff = t - Date.now()
  const abs = Math.abs(diff)
  const unit =
    abs >= 86400000 ? `${Math.floor(abs / 86400000)} 天`
    : abs >= 3600000 ? `${Math.floor(abs / 3600000)} 小时`
    : abs >= 60000 ? `${Math.floor(abs / 60000)} 分钟`
    : "不到 1 分钟"
  return diff >= 0 ? `${unit}后` : `${unit}前`
}

/** `M月D日` 短日期 */
export function dateText(ts) {
  const t = Number(ts)
  if (!t) return "—"
  const d = new Date(t)
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

/** 展示用：`张三（表妹）` 或 `张三 / 旧名`，与 lib/store.js 的 targetLabel 同一写法 */
export function targetLabel(t) {
  if (!t?.name) return ""
  if (t.note) return `${t.name}（${t.note}）`
  if (t.alias?.length) return `${t.name} / ${t.alias.join(" / ")}`
  return t.name
}

/** 编辑用一行：`主名=别名(备注)`，与 lib/store.js 的 targetText 互逆 */
export function targetLine(t) {
  if (!t?.name) return ""
  const names = [t.name, ...(t.alias || [])].join("=")
  return t.note ? `${names}(${t.note})` : names
}

/**
 * 账号被占用的原因。后端的文案是拼在「该账号」后面用的（如「的聊天窗口正开着」），单独显示时去掉开头的「的」
 */
export function busyText(acc) {
  return String(acc?.runningWhy || "运行中").replace(/^的/, "")
}

/**
 * 账号凭证的健康度，账号卡片的色条与文案都从这里取。
 * @returns {{level: "ok"|"warn"|"err"|"none", text: string, detail: string}}
 */
export function credentialState(acc) {
  if (!acc?.hasCookie) return { level: "none", text: "未登录", detail: "还没有登录凭证" }
  if (acc.cookieInvalid) return { level: "err", text: "凭证失效", detail: "需要重新登录（好友配置会保留）" }
  const exp = Number(acc.cookieExpireAt) || 0
  if (exp && exp < Date.now()) return { level: "err", text: "已过期", detail: `凭证 ${dateText(exp)} 已到期` }
  if (exp && exp - Date.now() < 3 * 86400000) return { level: "warn", text: "快到期", detail: `${relText(exp)}到期，建议刷新` }
  const checked = acc.cookieCheck?.ok ? `，${relText(acc.cookieCheck.at)}验证有效` : ""
  return { level: "ok", text: "正常", detail: exp ? `最晚 ${dateText(exp)} 到期${checked}` : `凭证已保存${checked}` }
}
