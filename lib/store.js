/**
 * 账号仓库：抖音账号与续火目标的持久化，按 botId 隔离。
 *
 * 落盘结构 `data/accounts/<botId>.json`（文件名经 util.safeFileName 处理）：
 * `{ botId, accounts: [{ id, name, uid, profile, enable, targets[], targetNames[], messageTemplate,
 * note, cookie, storage?, cookieUpdatedAt, cookieExpireAt, sessionRefreshedAt?, sessionSource?,
 * syncedAt?, createdAt, updatedAt, lastRun, lastSuccessAt?, cookieInvalid?, cookieCheck?,
 * friendsCache?, mergeHint? }], schemes: [{ id, name, targets[], messageTemplate, note, source?,
 * createdAt, updatedAt }] }`。
 *
 * - `uid` 是 cookie 里的 uid_tt（旧判重键），`profile` 是从页面读到的抖音身份
 *   （uid / secUid / 抖音号 / 昵称），重新登录时靠后者认出「这是之前那个号」，见 saveLogin
 * - `storage` 是 www.douyin.com 的 localStorage（加密），与 cookie 一起回填进浏览器
 * - `schemes` 是好友配置方案：一份续火好友清单（可带消息模板），能套用到任意账号上。
 *   与账号放同一个文件：机器人隔离、原子写都直接沿用，不必再开一套目录
 *
 * 一台机器人一个文件：隔离由文件边界保证，不依赖代码里的 if 判断。所有读写都先按 botId
 * 定位文件，因此 A 机器人的面板会话读不到 B 的账号；同时避免全部账号挤在一个文件里被
 * 并发写坏。
 *
 * Cookie 在进入本模块时即以 AES-256-GCM 加密（lib/crypto.js，密钥 data/secret.key）。
 * 对外的 list/get 默认剥掉密文，只给 hasCookie 与 cookiePreview（maskSecret 打码）。
 *
 * 对外导出：
 * - `store` 与默认导出：AccountStore 单例，账号增删改查、登录落盘（saveLogin）、账号合并、
 *   凭证回写（syncSession）、好友方案、运行记录与各类缓存
 * - 续火目标工具：normalizeTargets / targetCandidates / targetLabel / targetText
 * - Cookie 工具：parseCookieInput / assertLoginCookie / parseSidGuard / sessionValue
 * - 身份工具：normalizeProfile
 *
 * 依赖 lib/util.js、lib/crypto.js、lib/chatdb.js。lib/spark.js、lib/chat.js、lib/login.js、
 * lib/web.js、guoba.support.js 与 apps/ 下的指令模块都 import 本模块，因此本模块不得反向
 * import 它们。
 *
 * 调用前提：`remove()` 只调用 chatdb.dropAccount() 清聊天记录，不关聊天会话——关会话需要
 * lib/chat.js，而 chat.js 已 import 本模块，反向引用会形成循环依赖。关会话由调用方负责，
 * lib/web.js 的 `DELETE /api/accounts/:id` 会先 chat.closeSession() 再进到这里。
 */
import fs from "node:fs"
import path from "node:path"
import { dataDir, ensureDir, log, safeFileName, toIdList, maskSecret } from "./util.js"
import { encrypt, decrypt, isEncrypted, randomToken } from "./crypto.js"
import * as chatdb from "./chatdb.js"

const accountsDir = ensureDir(dataDir, "accounts")

/** botId 对应的账号文件路径。botId 经 safeFileName 过滤，不能用于跳出 accountsDir */
function fileOf(botId) {
  return path.join(accountsDir, `${safeFileName(botId, "unknown")}.json`)
}

/**
 * 读整个账号文件，顺带对每个账号做旧结构迁移。
 * 文件不存在或 JSON 损坏一律返回空壳 `{ botId, accounts: [] }`——读盘失败不应让续火
 * 与面板整体不可用，损坏原因只记日志。
 */
function readRaw(botId) {
  const file = fileOf(botId)
  if (!fs.existsSync(file)) return { botId: String(botId), accounts: [], schemes: [] }
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"))
    if (!Array.isArray(data.accounts)) data.accounts = []
    for (const acc of data.accounts) migrateAccount(acc)
    // 方案是后加的字段：老文件里没有，补空数组；结构损坏的条目丢掉，不让一条坏方案拖垮整个列表
    data.schemes = Array.isArray(data.schemes) ? data.schemes.filter(s => s && typeof s === "object" && s.id) : []
    for (const scheme of data.schemes) scheme.targets = normalizeTargets(scheme.targets || [])
    return data
  } catch (error) {
    log("error", `账号文件损坏 ${file}：`, error.message)
    return { botId: String(botId), accounts: [], schemes: [] }
  }
}

/** 原子写：先写 .tmp 再 rename，进程在写一半被杀时不会留下截断的账号文件。权限 0600 */
function writeRaw(botId, data) {
  const file = fileOf(botId)
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 })
  fs.renameSync(tmp, file)
}

// ────────────────────────────── 续火目标 ──────────────────────────────

/**
 * 一个续火目标。
 *
 * 好友改名是断火最常见的原因，因此目标不是裸昵称字符串，而是 `{ name, alias[], note }`：
 * - `name`  当前用于搜索的主名称（抖音里的备注名优先于昵称）
 * - `alias` 历史名 / 备用名。搜索按 name → alias 依次尝试，任一命中即算成功；命中别名时
 *           由 promoteAlias 把它提为 name，下次直接用新名搜索
 * - `note`  展示用备注（如「表妹」），不参与搜索
 *
 * @typedef {{name: string, alias: string[], note: string}} SparkTarget
 */

/**
 * 把宽松输入归一化成 SparkTarget 数组。
 *
 * 接受的形式：
 * - `"A、B"` / `["A", "B"]`                       —— 纯名称，旧版配置的形态
 * - `[{ name, alias, note }]`                     —— 面板与锅巴提交的完整结构
 * - `"张三(表妹)"` / `"张三｜表妹"`                 —— 指令里附带备注
 * - `"张三=小三三"`                                 —— 等号后为别名，可写多个
 *
 * @param {string|Array<string|object>} input
 * @returns {SparkTarget[]} 无效项被跳过，同名项合并
 */
export function normalizeTargets(input) {
  const list = Array.isArray(input) ? input : toIdList(input)
  const out = []

  for (const item of list) {
    const target = typeof item === "object" && item ? fromObject(item) : parseTargetText(item)
    if (!target?.name) continue
    // 同名目标只保留一条，别名与备注合并，避免面板重复提交同一个好友
    const exist = out.find(t => t.name === target.name)
    if (exist) {
      exist.alias = dedupe([...exist.alias, ...target.alias].filter(a => a !== exist.name))
      exist.note = exist.note || target.note
    } else {
      out.push(target)
    }
  }
  return out
}

/** 对象形式的目标。兼容 friend / aliases / remark 这几个旧字段名，note 截断到 40 字 */
function fromObject(item) {
  const name = String(item.name ?? item.friend ?? "").trim()
  if (!name) return null
  return {
    name,
    alias: dedupe(toIdList(item.alias ?? item.aliases ?? []).filter(a => a && a !== name)),
    note: String(item.note ?? item.remark ?? "").trim().slice(0, 40),
  }
}

/**
 * 解析单条文本目标。
 * 语法：`主名称[=别名1=别名2][(备注)]`，备注也支持全角括号与竖线（｜/|）。
 */
function parseTargetText(text) {
  let raw = String(text ?? "").trim()
  if (!raw) return null

  let note = ""
  // 备注只认结尾处的 (xxx) / （xxx） / ｜xxx / |xxx，长度上限 40
  const bracket = raw.match(/[（(]([^（()）]{1,40})[)）]\s*$/)
  if (bracket) {
    note = bracket[1].trim()
    raw = raw.slice(0, bracket.index).trim()
  } else {
    const bar = raw.match(/[｜|]([^｜|]{1,40})$/)
    if (bar) {
      note = bar[1].trim()
      raw = raw.slice(0, bar.index).trim()
    }
  }

  // 剩余部分按 = 切分，第一段是主名称，其余为别名
  const parts = raw.split(/\s*=\s*/).map(s => s.trim()).filter(Boolean)
  const name = parts.shift() || ""
  if (!name) return null
  return { name, alias: dedupe(parts.filter(a => a !== name)), note }
}

/** 去空白、去空值、按首次出现顺序去重 */
function dedupe(list) {
  const out = []
  for (const item of list) {
    const value = String(item ?? "").trim()
    if (value && !out.includes(value)) out.push(value)
  }
  return out
}

/**
 * 目标的全部候选名，按搜索尝试顺序排列：主名称在前，别名在后。
 * @param {SparkTarget} target
 * @returns {string[]}
 */
export function targetCandidates(target) {
  return dedupe([target?.name, ...(target?.alias || [])])
}

/**
 * 展示用的一行文本：`张三（表妹）` 或 `张三 / 旧名`。
 * 用的是全角括号与斜杠，parseTargetText 解析不回来，编辑场景请用 targetText。
 * @param {SparkTarget} target
 * @returns {string} 无 name 时返回空串
 */
export function targetLabel(target) {
  if (!target?.name) return ""
  const parts = [target.name]
  if (target.note) parts.push(`（${target.note}）`)
  else if (target.alias?.length) parts.push(` / ${target.alias.join(" / ")}`)
  return parts.join("")
}

/**
 * 可编辑的一行文本：`主名=别名1=别名2(备注)`。
 *
 * 与 parseTargetText 严格互逆：锅巴与面板把目标渲染成文本给用户改，改完原样交回
 * normalizeTargets 即可解析回同一结构。targetLabel 的输出不具备这个性质，两者不可混用。
 *
 * @param {SparkTarget} target
 * @returns {string} 无 name 时返回空串
 */
export function targetText(target) {
  if (!target?.name) return ""
  const names = [target.name, ...(target.alias || [])].join("=")
  return target.note ? `${names}(${target.note})` : names
}

/**
 * 旧结构就地迁移：`targetNames: ["张三"]` → `targets: [{name:"张三",alias:[],note:""}]`。
 *
 * 迁移发生在每次 readRaw 读盘时，升级插件后无需手动操作。`targetNames` 字段保留并始终与
 * targets 的主名同步，旧版 Web 前端（web/app.js 在 targets 缺失时读 targetNames）仍可工作。
 *
 * `uid` 补空串：这个字段是后来加的（upsert 的判重键，见 cookieUid），老账号文件里没有。
 * 不补的话它是 undefined，而 `find(a => a.uid === uid)` 在 uid 也取不到时会拿
 * `undefined === ""` 比较 —— 虽然当前调用方保证了 uid 非空才查，但留个 undefined 在结构里
 * 迟早会被别处的 `!acc.uid` 之类误判。老账号的真实 uid 在下一次 upsert 带 cookie 时补上。
 */
function migrateAccount(acc) {
  if (!acc || typeof acc !== "object") return acc
  if (typeof acc.uid !== "string") acc.uid = ""
  acc.profile = normalizeProfile(acc.profile)
  if (!Array.isArray(acc.targets)) acc.targets = normalizeTargets(acc.targetNames || [])
  else acc.targets = normalizeTargets(acc.targets)
  acc.targetNames = acc.targets.map(t => t.name)
  return acc
}

// ────────────────────────────── Cookie 解析 ──────────────────────────────

/**
 * 把宽松输入统一成 puppeteer cookie 数组。
 *
 * 支持三种粘贴形式：
 * 1. 浏览器 `document.cookie` 字符串 —— `a=1; b=2`
 * 2. EditThisCookie / Cookie-Editor 导出的 JSON 数组
 * 3. `{ cookies: [...] }` 包一层的对象
 *
 * @param {string|Array|object} input
 * @returns {Array<object>} 归一化后的 cookie 数组
 * @throws {Error} 输入为空、JSON 数组里没有带 name 的条目、或文本里解析不出任何键值对
 */
export function parseCookieInput(input) {
  const text = typeof input === "string" ? input.trim() : input
  if (!text) throw new Error("Cookie 内容为空")

  let value = text
  if (typeof text === "string" && (text.startsWith("[") || text.startsWith("{"))) {
    try {
      value = JSON.parse(text)
    } catch {
      // 不是合法 JSON 时退回按 document.cookie 字符串处理
      value = text
    }
  }

  if (value && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.cookies))
    value = value.cookies

  if (Array.isArray(value)) {
    const out = []
    for (const item of value) {
      if (!item?.name) continue
      out.push(normalizeCookie(item))
    }
    if (!out.length) throw new Error("Cookie 数组中没有可用条目")
    return out
  }

  // 文本分支：按 ; 切分，只取第一个 = 之前为 name，域名与路径按抖音默认值补齐
  const out = []
  for (const pair of String(value).split(";")) {
    const idx = pair.indexOf("=")
    if (idx <= 0) continue
    const name = pair.slice(0, idx).trim()
    const val = pair.slice(idx + 1).trim()
    if (!name) continue
    out.push(normalizeCookie({ name, value: val, domain: ".douyin.com", path: "/" }))
  }
  if (!out.length) throw new Error("未能从文本中解析出 Cookie，请确认格式为 name=value; name2=value2")
  return out
}

/**
 * 单条 cookie 归一化。
 * 浏览器导出的 sameSite 是 no_restriction 这类内部值，须转成 puppeteer 接受的
 * None/Lax/Strict；过期时间兼容 expirationDate（扩展导出）与 expires，session cookie 记 -1。
 */
function normalizeCookie(cookie) {
  const sameSiteRaw = String(cookie.sameSite ?? "").toLowerCase()
  let sameSite = "Lax"
  if (sameSiteRaw === "no_restriction" || sameSiteRaw === "none") sameSite = "None"
  else if (sameSiteRaw === "strict") sameSite = "Strict"

  const expires = cookie.session
    ? -1
    : Number.isFinite(Number(cookie.expirationDate))
      ? Math.floor(Number(cookie.expirationDate))
      : Number.isFinite(Number(cookie.expires))
        ? Math.floor(Number(cookie.expires))
        : -1

  return {
    name: String(cookie.name),
    value: String(cookie.value ?? ""),
    domain: String(cookie.domain || ".douyin.com"),
    path: String(cookie.path || "/"),
    expires,
    httpOnly: cookie.httpOnly === true,
    // SameSite=None 的 cookie 浏览器强制要求 secure，否则 page.setCookie 会静默丢弃它
    secure: sameSite === "None" ? true : cookie.secure === true,
    sameSite,
  }
}

/**
 * 校验是否包含登录态字段，缺失即拒收，避免等到续火时才发现只粘了一半。
 * @param {Array<{name: string}>} cookies
 * @returns {true}
 * @throws {Error} sessionid / sessionid_ss / passport_csrf_token 三者全部缺失时抛出
 */
export function assertLoginCookie(cookies) {
  const names = new Set(cookies.map(c => c.name))
  if (!names.has("sessionid") && !names.has("sessionid_ss") && !names.has("passport_csrf_token"))
    throw new Error("Cookie 中缺少 sessionid 等登录字段，可能只复制了一部分")
  return true
}

/**
 * 从一份 cookie 里取抖音账号的稳定身份，供 upsert 判重。
 *
 * `uid_tt` 是抖音给账号的固定标识：改昵称、重新扫码登录都不变，因此它是判「这两次登录是不是
 * 同一个号」唯一可靠的依据。退路 `uid_tt_ss` 是同值的 ss 变体（另一个域下）。
 *
 * 不用 sessionid：那是会话凭证，每次登录都换新值，拿它判重等于永不命中。
 *
 * @param {Array<{name: string, value: string}>|null} cookies
 * @returns {string} 取不到时返回空串，调用方据此退回按名字判重
 */
function cookieUid(cookies) {
  if (!Array.isArray(cookies)) return ""
  const hit = cookies.find(c => c.name === "uid_tt") || cookies.find(c => c.name === "uid_tt_ss")
  return String(hit?.value || "").trim()
}

/**
 * 解析 `sid_guard`：抖音服务端记的会话期限，比 cookie 自身的 expires 更接近真相。
 *
 * 值形如 `<sessionid>|<上次续期的秒级时间戳>|<有效秒数>|<到期日期串>`（落盘时常是 URL 编码过的）。
 * 「上次续期时间」是判断刷新到底有没有生效的唯一读数：抖音真的续了会话，这个时间戳会往前走；
 * 只是把同一份 Cookie 原样导出一遍，它纹丝不动。
 *
 * @param {Array<{name: string, value: string}>|null} cookies
 * @returns {{refreshedAt: number, expireAt: number}|null} 毫秒；没有 sid_guard 或格式不对时 null
 */
export function parseSidGuard(cookies) {
  const raw = (cookies || []).find(c => c.name === "sid_guard")?.value
  if (!raw) return null
  let text = String(raw)
  try {
    text = decodeURIComponent(text)
  } catch {}
  const [, ts, maxAge] = text.split("|")
  const at = Number(ts)
  const age = Number(maxAge)
  if (!Number.isFinite(at) || at <= 0) return null
  return { refreshedAt: at * 1000, expireAt: Number.isFinite(age) && age > 0 ? (at + age) * 1000 : 0 }
}

/**
 * 登录态的到期时间，单位毫秒，落在账号的 cookieExpireAt 字段供面板展示。
 *
 * 取值顺序：sid_guard 里服务端给的期限 → sessionid 自身的 expires → 登录态 cookie 里最早的
 * expires。原先只有第三条，而那批 cookie 里混着 passport_csrf_token 这类与会话期限无关的项，
 * 面板上那个「X 号过期」于是既不是服务端真实期限、也不随刷新变化。
 *
 * 这个时间只是「最晚到这天」：在别处登录被顶掉、抖音风控作废会话都会让它提前失效，
 * 面板上与「上次验证有效」并排展示，不单独当结论用。
 */
function cookieExpireAt(cookies) {
  const guard = parseSidGuard(cookies)
  if (guard?.expireAt) return guard.expireAt
  const sid = cookies.find(c => c.name === "sessionid") || cookies.find(c => c.name === "sessionid_ss")
  if (Number(sid?.expires) > 0) return Number(sid.expires) * 1000
  const times = cookies
    .filter(c => /^sessionid|^passport|^sid_/.test(c.name))
    .map(c => Number(c.expires))
    .filter(t => Number.isFinite(t) && t > 0)
  if (!times.length) return 0
  return Math.min(...times) * 1000
}

/** 当前会话凭证的值，判断「刷新/同步后会话有没有换」用 */
export function sessionValue(cookies) {
  const hit = (cookies || []).find(c => c.name === "sessionid") || (cookies || []).find(c => c.name === "sessionid_ss")
  return String(hit?.value || "")
}

// ────────────────────────────── 账号身份 ──────────────────────────────

/**
 * 抖音账号身份，登录成功后从 `/user/self` 页面读出（见 lib/login.js 的 readProfile）。
 *
 * - `uid`     数字 uid，账号终身不变，最可靠
 * - `secUid`  `MS4wLjABAAAA…`，同样终身不变，主页链接里用的就是它
 * - `uniqueId` 抖音号，用户可以改但很少改
 * - `nickname` 昵称，只用于展示与「可能是同一个号」的提示，绝不用来自动认号（会撞名、会改）
 *
 * @typedef {{uid: string, secUid: string, uniqueId: string, nickname: string, at: number}} DouyinProfile
 */

/** 把任意输入归一成 DouyinProfile，缺的字段补空串 */
export function normalizeProfile(input) {
  const p = input && typeof input === "object" ? input : {}
  const str = (v, max = 80) => String(v ?? "").trim().slice(0, max)
  return {
    uid: str(p.uid, 32),
    secUid: str(p.secUid, 120),
    uniqueId: str(p.uniqueId, 40),
    nickname: str(p.nickname, 40),
    at: Number(p.at) || 0,
  }
}

/**
 * 按字段合并身份：新读数里非空的字段覆盖旧值，空的保留旧值。
 *
 * 不能整份替换：readProfile 三路取数，接口拦截那路偶尔拿不到（页面慢、改版），只读到 DOM 上的
 * 昵称与抖音号。整份替换会把之前记下的 uid / secUid 抹掉，认号与「扫错号拒绝覆盖」的保护随之
 * 失效。调用方都已排除过 uid / secUid 冲突，所以合并不会把两个号的身份拼在一起。
 */
function mergeProfile(prev, next, now = Date.now()) {
  const a = normalizeProfile(prev)
  const b = normalizeProfile(next)
  const out = { ...a }
  for (const key of ["uid", "secUid", "uniqueId", "nickname"]) if (b[key]) out[key] = b[key]
  if (hasIdentity(b) || b.nickname) out.at = now
  return out
}

/** 这份身份能不能用来认号：有 uid / secUid / 抖音号任一即可 */
function hasIdentity(profile) {
  return Boolean(profile?.uid || profile?.secUid || profile?.uniqueId)
}

/**
 * 两份身份是否明确指向不同的号。只比 uid / secUid，且双方都有同一个字段时才比较：
 * 老账号只记了抖音号、新登录读到了 uid，这种情况不算冲突。
 *
 * 抖音号不参与冲突判定：用户可以改抖音号，拿它判冲突会把「改了抖音号的同一个人」挡在
 * 重新登录与合并之外。它只作为 findByIdentity 里的正向匹配线索。
 */
function profilesConflict(a, b) {
  for (const key of ["uid", "secUid"]) if (a?.[key] && b?.[key]) return a[key] !== b[key]
  return false
}

/**
 * 按身份找已有账号：uid → secUid → 抖音号 → cookie 里的 uid_tt，依次尝试。
 *
 * uid_tt 放最后：它取自 cookie，老账号文件里多半没记，且是否在每次登录间保持不变没有官方
 * 说法；页面读出来的 uid / secUid 才是账号本身的标识。
 *
 * @param {object} data readRaw 的结果
 * @param {{profile?: object, uid?: string}} who
 * @param {string} [exceptId] 排除的账号 id（刚建的那条自己）
 * @returns {object|null}
 */
function findByIdentity(data, { profile, uid } = {}, exceptId = "") {
  const list = data.accounts.filter(a => a.id !== exceptId)
  for (const key of ["uid", "secUid", "uniqueId"]) {
    const value = profile?.[key]
    if (!value) continue
    const hit = list.find(a => a.profile?.[key] === value)
    if (hit) return hit
  }
  if (uid) return list.find(a => a.uid === uid) || null
  return null
}

/**
 * 新账号「可能其实是哪个老账号重新登录」的候选，供面板与回复里提示合并。
 *
 * 认不出来才走到这里，所以只能给线索不能下结论：昵称相同的排最前，其次是凭证已失效、
 * 还没记过身份的老账号（升级前登录的号都是这样，正是用户说的「每次登录都当成新号」）。
 */
function mergeCandidates(data, acc) {
  const nick = acc.profile?.nickname
  const out = []
  for (const other of data.accounts) {
    if (other.id === acc.id) continue
    // 两边身份明确冲突 = 确定是两个号，不提示
    if (hasIdentity(other.profile) && hasIdentity(acc.profile) && profilesConflict(other.profile, acc.profile)) continue
    let score = 0
    if (nick && (other.profile?.nickname === nick || other.name === nick)) score += 3
    if (other.cookieInvalid || !other.cookie) score += 2
    // 没记过身份的老账号排除不了：升级前登录的号全是这样，正是「重新登录变成新号」的那批
    if (!hasIdentity(other.profile)) score += 2
    if (score >= 2) out.push({ id: other.id, score })
  }
  /*
   * 有强线索（昵称相同，或「凭证已失效 + 没记过身份」—— 正是过期后重新扫码的那个旧号）时只报
   * 这些；没有才把所有没记过身份的老账号都列出来。否则老账号多的人每次登录都看到一长串候选。
   */
  const strong = out.filter(c => c.score >= 4)
  return (strong.length ? strong : out).sort((a, b) => b.score - a.score).slice(0, 5).map(c => c.id)
}

/**
 * localStorage 快照的上限：单项 16KB、总量 128KB。
 *
 * 账号文件每次读写都是整份 JSON.parse / stringify（面板每次刷新都要读），快照太大会拖慢所有
 * 接口。真正跟会话有关的是安全 SDK 与 ticket guard 那几项，都只有几百字节；推荐流、IM 之类的
 * 大缓存丢了无所谓，页面会自己重建。
 */
const STORAGE_ITEM_MAX = 16 * 1024
const STORAGE_TOTAL_MAX = 128 * 1024
/** 与登录态 / 设备身份相关的键，裁剪时优先保留 */
const STORAGE_PRIORITY = /security|sdk|ticket|guard|xmst|mstoken|passport|login|token|device|uid/i

/** 把 localStorage 快照裁到上限内：会话相关的键先放，非字符串值丢弃 */
function trimStorage(storage) {
  if (!storage || typeof storage !== "object") return null
  const entries = Object.entries(storage).filter(([, v]) => typeof v === "string" && v.length <= STORAGE_ITEM_MAX)
  entries.sort(([a], [b]) => Number(STORAGE_PRIORITY.test(b)) - Number(STORAGE_PRIORITY.test(a)))
  const out = {}
  let total = 0
  for (const [key, value] of entries) {
    if (total + key.length + value.length > STORAGE_TOTAL_MAX) continue
    total += key.length + value.length
    out[key] = value
  }
  return Object.keys(out).length ? out : null
}

/**
 * 把一份新凭证写进账号（登录、合并、使用后回写共用）。
 *
 * 只动凭证相关字段，名称、好友、模板、运行记录一概不碰。friendsCache 只在换了号时清。
 */
function applyCredential(acc, { cookies, storage, profile, uid }, now) {
  const prevUid = String(acc.uid || "")
  acc.cookie = encrypt(JSON.stringify(cookies))
  if (storage !== undefined) acc.storage = storage ? encrypt(JSON.stringify(storage)) : ""
  acc.cookieUpdatedAt = now
  acc.cookieExpireAt = cookieExpireAt(cookies)
  acc.sessionRefreshedAt = parseSidGuard(cookies)?.refreshedAt || 0
  acc.syncedAt = now
  acc.cookieInvalid = false
  acc.cookieCheck = null
  acc.mergeHint = null
  if (uid) acc.uid = uid
  if (profile) acc.profile = mergeProfile(acc.profile, profile, now)
  /*
   * 会话列表缓存作废，但只在换了号的时候。uid 与上次相同说明登录的还是同一个抖音号，好友名单
   * 不会因为换了一份 sessionid 就变化；取不到 uid 或 uid 变了则一律清掉 —— 展示上一个号的
   * 好友名单会让用户点错人。
   */
  if (!uid || prevUid !== uid) delete acc.friendsCache
}

// ────────────────────────────── 仓库 ──────────────────────────────

/** 每台机器人最多存多少个好友方案。方案只是好友清单，几十个已远超实际所需 */
const SCHEME_LIMIT = 50

/** 一条空账号记录。upsert 与 saveLogin 新建账号时共用，字段齐全以免前端判空 */
function newAccount(name, now) {
  return {
    id: randomToken(8),
    name,
    uid: "",
    profile: normalizeProfile(null),
    enable: true,
    targets: [],
    targetNames: [],
    messageTemplate: "",
    note: "",
    cookie: "",
    storage: "",
    cookieUpdatedAt: 0,
    cookieExpireAt: 0,
    sessionRefreshedAt: 0,
    syncedAt: 0,
    createdAt: now,
    lastRun: null,
  }
}

/** 方案的对外视图：附上好友数与可编辑文本，前端不必再算 */
function presentScheme(scheme) {
  const targets = normalizeTargets(scheme.targets || [])
  return {
    id: scheme.id,
    name: scheme.name || "",
    targets,
    count: targets.length,
    messageTemplate: scheme.messageTemplate || "",
    note: scheme.note || "",
    source: scheme.source || "",
    createdAt: scheme.createdAt || 0,
    updatedAt: scheme.updatedAt || 0,
  }
}

class AccountStore {
  /**
   * 列出某台机器人下的全部账号。
   * @param {string|number} botId
   * @param {object} [opts]
   * @param {boolean} [opts.withCookie] 是否带上 Cookie 密文；默认 false，面板与指令都走默认值
   * @returns {Array<object>} 已剥掉密文的账号列表，botId 无文件时为空数组
   */
  list(botId, { withCookie = false } = {}) {
    const data = readRaw(botId)
    return data.accounts.map(acc => this.#present(acc, withCookie))
  }

  /**
   * 按 id 取单个账号。跨 botId 取不到——查找只在该 botId 的文件内进行。
   * @returns {object|null} 不存在时返回 null
   */
  get(botId, accountId, { withCookie = false } = {}) {
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.id === accountId)
    return acc ? this.#present(acc, withCookie) : null
  }

  /**
   * 按名称精确查找。指令侧用户输入的是账号名而不是 id。
   * @returns {object|null} 名称为空或无匹配时返回 null
   */
  findByName(botId, name) {
    const key = String(name ?? "").trim()
    if (!key) return null
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.name === key)
    return acc ? this.#present(acc, false) : null
  }

  /**
   * 解密后的 cookie 数组，供 browser.js 注入页面。
   * @returns {Array<object>|null} 无 Cookie、解密失败或内容不是数组时返回 null（视为凭证失效）
   */
  cookies(botId, accountId) {
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.id === accountId)
    if (!acc?.cookie) return null
    try {
      const raw = isEncrypted(acc.cookie) ? decrypt(acc.cookie) : acc.cookie
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : null
    } catch (error) {
      log("error", `账号 ${acc.name} 的 Cookie 解密失败：`, error.message)
      return null
    }
  }

  /**
   * 新增或更新账号，锅巴、面板、扫码/手动登录共用。
   *
   * 定位规则三级，依次尝试：
   * 1. `input.id` —— 面板与锅巴改已有账号时都带 id，最准（`strictId` 时找不到即报错）
   * 2. 身份 —— `input.profile` 的 uid / secUid / 抖音号，再退到 cookie 里的 `uid_tt`
   * 3. `name` —— 手动粘贴 Cookie 且以上都取不到时的退路
   *
   * 扫码登录不走这里，走 saveLogin：那边还要处理「指定旧账号重新登录」与合并提示。
   *
   * 第 2 级是现场加的：原本只有 1、3 两级，而扫码登录不带 id、账号名来自 readNickname
   * （读不到时退到 `抖音账号${随机四位}`），于是同一个号第二次登录只要昵称读数不同就插一条
   * 新记录 —— 用户看到账号列表里同一个号出现两次。
   *
   * uid 命中而名字不同时以新名字为准：用户在抖音改了昵称，列表应当跟着更新。
   * 只有出现在 input 里的字段被覆盖，未出现的保持原值。
   * `input.cookie` 接受原始粘贴文本或 cookie 数组，落盘前加密。
   *
   * @param {string|number} botId
   * @param {object} input 可含 id?、name、enable?、targets? 或 targetNames?、
   *   messageTemplate?、note?、cookie?
   * @returns {object} 剥掉密文的账号
   * @throws {Error} name 为空；或 cookie 解析失败 / 缺少登录字段（由 parseCookieInput 与
   *   assertLoginCookie 抛出）
   */
  upsert(botId, input) {
    const data = readRaw(botId)
    const name = String(input.name ?? "").trim()
    if (!name) throw new Error("账号名称不能为空")

    // cookie 提前解析：判重要用其中的 uid_tt，落盘也用同一份，不重复解析
    let cookies = null
    if (input.cookie) {
      cookies = Array.isArray(input.cookie) ? input.cookie.map(normalizeCookie) : parseCookieInput(input.cookie)
      assertLoginCookie(cookies)
    }
    const uid = cookieUid(cookies)

    let acc = null
    if (input.id) {
      acc = data.accounts.find(a => a.id === input.id)
      // 带了 id 却找不到：账号已被删（锅巴/面板开着旧页面）。不能退到按名字找，那会改到别人
      if (!acc && input.strictId) throw new Error("账号不存在")
    }
    if (!acc && (uid || input.profile)) acc = findByIdentity(data, { profile: normalizeProfile(input.profile), uid })
    if (!acc) acc = data.accounts.find(a => a.name === name)
    const now = Date.now()

    if (!acc) {
      acc = newAccount(name, now)
      data.accounts.push(acc)
    }

    acc.name = name
    if (input.enable !== undefined) acc.enable = input.enable !== false
    if (input.messageTemplate !== undefined) acc.messageTemplate = String(input.messageTemplate ?? "")
    if (input.note !== undefined) acc.note = String(input.note ?? "").slice(0, 60)

    // targets 优先；只给 targetNames 时按纯名称处理（兼容旧前端与手写 yaml）
    if (input.targets !== undefined) acc.targets = normalizeTargets(input.targets)
    else if (input.targetNames !== undefined) acc.targets = normalizeTargets(input.targetNames)
    acc.targetNames = acc.targets.map(t => t.name)

    // cookies 在函数开头已解析并校验过（判重要用其中的 uid_tt），这里只负责落盘。
    // uid 只在取到时写（applyCredential 内）：手动粘贴的残缺 Cookie 不该把已记下的 uid 抹掉。
    // 手动粘贴的 Cookie 不带 localStorage，storage 传 undefined 表示保留原有那份
    if (cookies) {
      const storage = input.storage === undefined ? undefined : trimStorage(input.storage)
      applyCredential(acc, { cookies, storage, profile: input.profile, uid }, now)
      acc.sessionSource = String(input.sessionSource || "manual")
    }

    acc.updatedAt = now
    writeRaw(botId, data)
    return this.#present(acc, false)
  }

  /**
   * 解密后的 localStorage 快照，供 browser.js 在开页面前回填。
   *
   * 抖音网页端除 Cookie 外还把设备与安全 SDK 的状态（`security-sdk/*`、`bd-ticket-guard-*`
   * 一类）放在 localStorage 里。只带 Cookie、不带这份状态打开页面，服务端看到的是「同一个会话
   * 换了台从没见过的设备」，这正是会话提前失效、刷新换不回新期限的主要嫌疑。
   *
   * @returns {Record<string, string>|null} 没存过或解不开时 null
   */
  storage(botId, accountId) {
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.id === accountId)
    if (!acc?.storage) return null
    try {
      const parsed = JSON.parse(isEncrypted(acc.storage) ? decrypt(acc.storage) : acc.storage)
      return parsed && typeof parsed === "object" ? parsed : null
    } catch {
      return null
    }
  }

  /**
   * 扫码登录成功后的落盘入口，决定「这是哪个账号」。
   *
   * 定位顺序（第一条命中即停）：
   * 1. `targetId` —— 面板上点了某个旧账号的「重新登录」，或指令 `#抖音登录 旧账号名`
   * 2. 身份 —— 页面读到的 uid / secUid / 抖音号，再退到 cookie 的 uid_tt（findByIdentity）
   * 3. `name` —— 用户在指令里给了名字，且同名账号没有别的身份
   * 4. 都不中才新建，并算出 mergeHint：面板上会提示「这可能是 xxx，一键合并」
   *
   * 认回旧账号时只换凭证：账号名、续火好友、模板、启用状态、运行记录全部原样保留。
   * targetId 与读到的身份明确冲突（扫的是另一个号）时拒绝写入，不让好友配置串到别的号上。
   *
   * @param {string|number} botId
   * @param {object} input
   * @param {Array} input.cookies 已导出的 douyin.com cookie
   * @param {object} [input.storage] localStorage 快照
   * @param {object} [input.profile] readProfile 的结果
   * @param {string} [input.targetId] 指定要更新的旧账号
   * @param {string} [input.name] 用户指定的账号名
   * @returns {{account: object, matched: "target"|"identity"|"name"|"new", candidates: object[]}}
   * @throws {Error} targetId 不存在，或与扫到的号身份冲突
   */
  saveLogin(botId, { cookies, storage, profile, targetId = "", name = "" }) {
    const data = readRaw(botId)
    const list = Array.isArray(cookies) ? cookies.map(normalizeCookie) : parseCookieInput(cookies)
    assertLoginCookie(list)
    const uid = cookieUid(list)
    const who = normalizeProfile(profile)
    const now = Date.now()

    let acc = null
    let matched = "new"
    if (targetId) {
      acc = data.accounts.find(a => a.id === targetId)
      if (!acc) throw new Error("要重新登录的账号已不存在")
      if (hasIdentity(acc.profile) && hasIdentity(who) && profilesConflict(acc.profile, who))
        throw new Error(
          `扫码登录的是「${who.nickname || who.uniqueId || "另一个号"}」，不是账号「${acc.name}」原来那个抖音号，已拒绝覆盖。` +
            "如果确实要换号，请先删掉旧账号或新建一个"
        )
      matched = "target"
    }
    if (!acc) {
      acc = findByIdentity(data, { profile: who, uid })
      if (acc) matched = "identity"
    }
    const wanted = String(name || "").trim()
    if (!acc && wanted) {
      const same = data.accounts.find(a => a.name === wanted)
      if (same && !(hasIdentity(same.profile) && hasIdentity(who) && profilesConflict(same.profile, who))) {
        acc = same
        matched = "name"
      }
    }

    if (!acc) {
      let fresh = wanted || who.nickname || `抖音账号${String(now).slice(-4)}`
      // 新号撞上已有账号名（另一个号恰好同名）时加后缀，免得指令按名字找账号时找错
      for (let i = 2; data.accounts.some(a => a.name === fresh); i++) fresh = `${wanted || who.nickname || "抖音账号"}${i}`
      acc = newAccount(fresh, now)
      data.accounts.push(acc)
    }

    applyCredential(acc, { cookies: list, storage: trimStorage(storage), profile: who, uid }, now)
    acc.sessionSource = "qrcode"
    acc.updatedAt = now
    const candidates = matched === "new" ? mergeCandidates(data, acc) : []
    acc.mergeHint = candidates.length ? { at: now, ids: candidates } : null
    writeRaw(botId, data)
    return {
      account: this.#present(acc, false),
      matched,
      candidates: candidates.map(id => this.#present(data.accounts.find(a => a.id === id), false)),
    }
  }

  /**
   * 把 `fromId` 的登录凭证与身份并进 `intoId`，然后删掉 `fromId`。
   *
   * 用于「旧号 ck 过期 → 重新扫码 → 列表里多了个『抖音账号1234』」：旧账号保留它的名字、
   * 续火好友、模板与运行记录，只换上新号的凭证；新建出来的那条连同它的聊天记录一起删掉。
   *
   * @returns {object} 合并后的账号（intoId 那条）
   * @throws {Error} 任一账号不存在、两者相同、新号没有凭证、或两者身份明确冲突
   */
  mergeAccounts(botId, intoId, fromId) {
    if (!intoId || !fromId || intoId === fromId) throw new Error("请选择两个不同的账号")
    const data = readRaw(botId)
    const into = data.accounts.find(a => a.id === intoId)
    const from = data.accounts.find(a => a.id === fromId)
    if (!into || !from) throw new Error("账号不存在")
    if (!from.cookie) throw new Error(`「${from.name}」没有登录凭证，没什么可合并的`)
    if (hasIdentity(into.profile) && hasIdentity(from.profile) && profilesConflict(into.profile, from.profile))
      throw new Error(`「${from.name}」和「${into.name}」是两个不同的抖音号，不能合并`)

    const now = Date.now()
    into.cookie = from.cookie
    into.storage = from.storage || ""
    into.uid = from.uid || into.uid
    into.profile = mergeProfile(into.profile, from.profile, from.profile?.at || now)
    for (const key of ["cookieUpdatedAt", "cookieExpireAt", "sessionRefreshedAt", "syncedAt", "sessionSource"])
      into[key] = from[key] ?? into[key]
    into.cookieInvalid = false
    into.cookieCheck = from.cookieCheck || null
    into.mergeHint = null
    // 好友名单缓存跟着号走：新那条刚登录、名单更新；没拉过就保留旧的
    if (from.friendsCache) into.friendsCache = from.friendsCache
    into.updatedAt = now
    data.accounts = data.accounts.filter(a => a.id !== fromId)
    for (const acc of data.accounts)
      if (acc.mergeHint?.ids) acc.mergeHint.ids = acc.mergeHint.ids.filter(id => id !== fromId && id !== intoId)
    writeRaw(botId, data)
    chatdb.dropAccount(botId, fromId)
    return this.#present(into, false)
  }

  /** 关掉「可能是同一个号」的提示（用户确认这确实是个新号） */
  dismissMergeHint(botId, accountId) {
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.id === accountId)
    if (!acc) return false
    acc.mergeHint = null
    writeRaw(botId, data)
    return true
  }

  /**
   * 把一次浏览器会话结束时的凭证回写进账号（续火、聊天、拉好友、检查、刷新共用）。
   *
   * 抖音会在访问过程中轮换 Cookie（sid_guard 续期、ttwid / msToken 换新），这些新值只活在那个
   * 浏览器上下文里。原先每次用完就随上下文一起丢掉，下次又拿最早那份去访问 —— 服务端看到的是
   * 一个「早被换掉的旧凭证」反复出现，这是 Cookie 未到标注期限就失效的直接诱因之一。
   *
   * 不写的情况：jar 里已没有 sessionid（被登出），或 uid_tt 变了（不是同一个号）。
   *
   * @param {Array} cookies 上下文里导出的 douyin.com cookie
   * @param {object|null} [storage] localStorage 快照，null 表示这次没读到、保留原有的
   * @param {string} [source] 回写来源，展示用（spark / chat / check / refresh / friends）
   * @returns {{saved: boolean, extended: boolean, rotated: boolean, refreshedAt: number, expireAt: number}|null}
   *   账号不存在或凭证不可用时 null；rotated=抖音换了新 sessionid
   */
  syncSession(botId, accountId, cookies, storage = null, source = "", { baseSid } = {}) {
    if (!Array.isArray(cookies) || !cookies.length) return null
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.id === accountId)
    if (!acc?.cookie) return null
    let old = null
    try {
      old = JSON.parse(isEncrypted(acc.cookie) ? decrypt(acc.cookie) : acc.cookie)
    } catch {}
    const list = cookies.map(normalizeCookie)
    const prevSid = sessionValue(old)
    const nextSid = sessionValue(list)
    /*
     * 写回的前提只有两条：jar 里还有像样的 sessionid（被登出时抖音会把它清掉），且还是同一个号。
     *
     * 不要求 sessionid 不变：抖音续期时可能直接换一个新 sessionid，旧的随即作废 —— 那时拒绝
     * 写回，等于把续上的会话扔掉、留着一个已作废的，正是「没到期就失效」的那种失败。调用方
     * 已确认过这次访问处于登录态（closeAccountPage 的 loggedIn）。
     */
    const prevUid = cookieUid(old)
    const nextUid = cookieUid(list)
    const sameAccount = !prevUid || !nextUid || prevUid === nextUid
    /*
     * 乐观并发：页面开着的这段时间里，账号的凭证若已被换掉（面板重新登录、导入 Cookie、合并），
     * 存着的就不再是开页时那份 —— 这时把页面里的旧会话写回去，会把刚扫码拿到的新凭证盖掉。
     */
    const replaced = baseSid !== undefined && prevSid && prevSid !== baseSid && prevSid !== nextSid
    if (nextSid.length < 10 || !sameAccount || replaced)
      return { saved: false, extended: false, rotated: false, refreshedAt: 0, expireAt: acc.cookieExpireAt || 0 }

    const prevGuard = parseSidGuard(old)
    const now = Date.now()
    acc.cookie = encrypt(JSON.stringify(list))
    const kept = trimStorage(storage)
    if (kept) acc.storage = encrypt(JSON.stringify(kept))
    acc.cookieExpireAt = cookieExpireAt(list)
    acc.sessionRefreshedAt = parseSidGuard(list)?.refreshedAt || acc.sessionRefreshedAt || 0
    acc.syncedAt = now
    if (source) acc.syncSource = source
    // 调用方确认过这次访问处于登录态（与 checkAccount 同一判据），之前的失效标记作废
    acc.cookieInvalid = false
    const uid = cookieUid(list)
    if (uid) acc.uid = uid
    writeRaw(botId, data)
    const rotated = Boolean(prevSid && prevSid !== nextSid)
    return {
      saved: true,
      // 换了新 sessionid 也算续上了：那就是一份新会话
      extended: rotated || Boolean(acc.sessionRefreshedAt && acc.sessionRefreshedAt > (prevGuard?.refreshedAt || 0)),
      rotated,
      refreshedAt: acc.sessionRefreshedAt,
      expireAt: acc.cookieExpireAt,
    }
  }

  /** 补写身份（检查 / 刷新时顺带读到的），不动凭证 */
  recordProfile(botId, accountId, profile) {
    const who = normalizeProfile(profile)
    if (!hasIdentity(who) && !who.nickname) return false
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.id === accountId)
    if (!acc) return false
    if (hasIdentity(acc.profile) && hasIdentity(who) && profilesConflict(acc.profile, who)) return false
    acc.profile = mergeProfile(acc.profile, who)
    writeRaw(botId, data)
    return true
  }

  // ────────────────────────────── 好友方案 ──────────────────────────────

  /**
   * 好友配置方案：一份可复用的续火好友清单（可带消息模板）。
   *
   * 用途有二：一是给新号快速套上旧号的那套好友（「换号了、好友还是那些人」）；二是删账号
   * 之前自动留一份备份（remove 的 keepScheme），删错了能套回来。
   *
   * @returns {Array<object>} 按更新时间倒序
   */
  listSchemes(botId) {
    return readRaw(botId)
      .schemes.map(presentScheme)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  }

  /**
   * 新建或更新方案。带 id 即更新，不带即新建；同名方案按名字覆盖（避免点两次保存出两份）。
   * @param {object} input { id?, name, targets, messageTemplate?, note?, source? }
   * @returns {object} 方案
   * @throws {Error} 名称为空、好友为空、方案数超过上限
   */
  saveScheme(botId, input) {
    const data = readRaw(botId)
    const name = String(input?.name ?? "").trim().slice(0, 40)
    if (!name) throw new Error("方案名称不能为空")
    const targets = normalizeTargets(input?.targets ?? [])
    if (!targets.length) throw new Error("方案里至少要有一个好友")
    const now = Date.now()
    let scheme = (input?.id && data.schemes.find(s => s.id === input.id)) || data.schemes.find(s => s.name === name)
    if (!scheme) {
      if (data.schemes.length >= SCHEME_LIMIT) throw new Error(`方案最多 ${SCHEME_LIMIT} 个，先删掉不用的`)
      scheme = { id: randomToken(6), createdAt: now }
      data.schemes.push(scheme)
    }
    scheme.name = name
    scheme.targets = targets
    scheme.messageTemplate = String(input?.messageTemplate ?? scheme.messageTemplate ?? "")
    scheme.note = String(input?.note ?? scheme.note ?? "").slice(0, 60)
    if (input?.source) scheme.source = String(input.source).slice(0, 60)
    scheme.updatedAt = now
    writeRaw(botId, data)
    return presentScheme(scheme)
  }

  /** 从账号现有配置生成一份方案（「存为方案」按钮） */
  schemeFromAccount(botId, accountId, name = "") {
    const acc = this.get(botId, accountId)
    if (!acc) throw new Error("账号不存在")
    if (!acc.targets?.length) throw new Error(`账号「${acc.name}」还没有配置续火好友`)
    return this.saveScheme(botId, {
      name: String(name || "").trim() || `${acc.name} 的好友`,
      targets: acc.targets,
      messageTemplate: acc.messageTemplate || "",
      source: acc.name,
    })
  }

  /** @returns {boolean} 不存在时 false */
  removeScheme(botId, schemeId) {
    const data = readRaw(botId)
    const before = data.schemes.length
    data.schemes = data.schemes.filter(s => s.id !== schemeId)
    if (data.schemes.length === before) return false
    writeRaw(botId, data)
    return true
  }

  /**
   * 把方案套到账号上。
   * @param {"replace"|"merge"} [mode="replace"] replace=整份替换；merge=并进现有好友（同名合并别名）
   * @param {boolean} [withTemplate=false] 是否连消息模板一起套用（方案模板为空时不覆盖）
   * @returns {object} 更新后的账号
   */
  applyScheme(botId, accountId, schemeId, { mode = "replace", withTemplate = false } = {}) {
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.id === accountId)
    const scheme = data.schemes.find(s => s.id === schemeId)
    if (!acc) throw new Error("账号不存在")
    if (!scheme) throw new Error("方案不存在")
    acc.targets = mode === "merge" ? normalizeTargets([...acc.targets, ...scheme.targets]) : normalizeTargets(scheme.targets)
    acc.targetNames = acc.targets.map(t => t.name)
    if (withTemplate && scheme.messageTemplate) acc.messageTemplate = scheme.messageTemplate
    acc.updatedAt = Date.now()
    writeRaw(botId, data)
    return this.#present(acc, false)
  }

  /**
   * 把一个账号的好友配置（及可选的模板）复制到另一个账号。
   * 面板「从其他账号复制」用；与方案共用 normalizeTargets，不另写合并规则。
   */
  copyTargets(botId, fromId, toId, { mode = "replace", withTemplate = false } = {}) {
    const data = readRaw(botId)
    const from = data.accounts.find(a => a.id === fromId)
    const to = data.accounts.find(a => a.id === toId)
    if (!from || !to) throw new Error("账号不存在")
    if (fromId === toId) throw new Error("不能复制到自己")
    to.targets = mode === "merge" ? normalizeTargets([...to.targets, ...from.targets]) : normalizeTargets(from.targets)
    to.targetNames = to.targets.map(t => t.name)
    if (withTemplate) to.messageTemplate = from.messageTemplate || ""
    to.updatedAt = Date.now()
    writeRaw(botId, data)
    return this.#present(to, false)
  }

  /**
   * 删除账号，并连带删除它在 chat.db 里的聊天记录。
   *
   * @returns {boolean} 该 botId 下没有这个 id 时返回 false，不写盘
   */
  remove(botId, accountId, { keepScheme = true } = {}) {
    const data = readRaw(botId)
    const victim = data.accounts.find(a => a.id === accountId)
    if (!victim) return false
    data.accounts = data.accounts.filter(a => a.id !== accountId)
    /*
     * 删账号前把它的好友配置留成一份方案。
     *
     * 用户反馈的痛点正是「好友配置一丢就要重配一遍」：过期账号被当成垃圾删掉，下次扫码登录
     * 进来的新记录什么都没有。留一份方案的代价只是几百字节，删错了能在面板上一键套回。
     * 同名方案直接覆盖，反复删同一个账号名不会堆出一串备份。
     */
    if (keepScheme && victim.targets?.length && data.schemes.length < SCHEME_LIMIT) {
      const name = `${victim.name}（删除前备份）`.slice(0, 40)
      const now = Date.now()
      let scheme = data.schemes.find(s => s.name === name)
      if (!scheme) {
        scheme = { id: randomToken(6), createdAt: now }
        data.schemes.push(scheme)
      }
      Object.assign(scheme, {
        name,
        targets: normalizeTargets(victim.targets),
        messageTemplate: victim.messageTemplate || "",
        note: "",
        source: victim.name,
        updatedAt: now,
      })
    }
    // 别的账号「可能是它」的合并提示随之作废
    for (const acc of data.accounts)
      if (acc.mergeHint?.ids?.includes(accountId)) {
        acc.mergeHint.ids = acc.mergeHint.ids.filter(id => id !== accountId)
        if (!acc.mergeHint.ids.length) acc.mergeHint = null
      }
    writeRaw(botId, data)
    /*
     * chatdb.dropAccount 放在这里而不是三个调用点（apps/login.js、guoba.support.js、
     * lib/web.js）各写一遍：「账号删除后其聊天记录不应保留」是删除动作本身的数据生命周期
     * 约束，分散到调用点会在新增第四个入口时被漏掉，后果是 Cookie 已删而私聊内容仍留在
     * chat.db 里。
     *
     * 这里只清库，不关聊天会话：关会话需要 lib/chat.js，而 chat.js 已 import 本模块，
     * 反向引用会形成循环依赖。会话由调用方先关（见 lib/web.js 的删账号路由）。
     */
    chatdb.dropAccount(botId, accountId)
    return true
  }

  /**
   * 增删续火目标或改备注，指令与面板共用。
   *
   * @param {"add"|"remove"|"note"} action add=新增（同名则合并别名与备注）；
   *   remove=按主名或别名匹配后移除；note=按主名或别名定位后改备注（截断到 40 字）
   * @param {object} payload { name, alias?, note? }
   * @returns {object} 剥掉密文的账号
   * @throws {Error} 账号不存在、name 为空、好友名称无效、目标不在列表中、action 未知
   */
  editTarget(botId, accountId, action, payload) {
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.id === accountId)
    if (!acc) throw new Error("账号不存在")
    migrateAccount(acc)

    const name = String(payload?.name ?? "").trim()
    if (!name) throw new Error("请提供好友名称")

    if (action === "add") {
      const target = normalizeTargets([payload])[0]
      if (!target) throw new Error("好友名称无效")
      const exist = acc.targets.find(t => t.name === target.name)
      if (exist) {
        exist.alias = dedupe([...exist.alias, ...target.alias].filter(a => a !== exist.name))
        if (target.note) exist.note = target.note
      } else {
        acc.targets.push(target)
      }
    } else if (action === "remove") {
      // 主名与别名都算命中，用户记得哪个名字都能删掉
      const before = acc.targets.length
      acc.targets = acc.targets.filter(t => t.name !== name && !t.alias.includes(name))
      if (acc.targets.length === before) throw new Error(`「${name}」不在续火列表中`)
    } else if (action === "note") {
      const target = acc.targets.find(t => t.name === name || t.alias.includes(name))
      if (!target) throw new Error(`「${name}」不在续火列表中`)
      target.note = String(payload?.note ?? "").trim().slice(0, 40)
    } else {
      throw new Error(`未知操作：${action}`)
    }

    acc.targetNames = acc.targets.map(t => t.name)
    acc.updatedAt = Date.now()
    writeRaw(botId, data)
    return this.#present(acc, false)
  }

  /**
   * 好友改名后的自愈：把命中的别名提为主名称，原主名称降为别名。
   * 由 lib/spark.js 在「主名称搜不到、别名搜到了」时调用。
   *
   * @returns {boolean} 参数无效、两名相同、账号不存在或找不到 oldName 对应目标时返回 false
   */
  promoteAlias(botId, accountId, oldName, hitName) {
    if (!oldName || !hitName || oldName === hitName) return false
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.id === accountId)
    if (!acc) return false
    migrateAccount(acc)

    const target = acc.targets.find(t => t.name === oldName)
    if (!target) return false
    target.alias = dedupe([oldName, ...target.alias].filter(a => a !== hitName))
    target.name = hitName
    acc.targetNames = acc.targets.map(t => t.name)
    acc.updatedAt = Date.now()
    writeRaw(botId, data)
    log("mark", `账号「${acc.name}」的好友「${oldName}」已改名为「${hitName}」，续火目标自动更新`)
    return true
  }

  /**
   * 续火结束后回写结果。状态面板、推送与「今天是否已续火」的判定都读这里。
   * @returns {object|null} 写入的 lastRun；账号不存在时返回 null
   */
  recordRun(botId, accountId, result) {
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.id === accountId)
    if (!acc) return null
    acc.lastRun = {
      at: Date.now(),
      ok: result?.ok !== false,
      sent: result?.sent || [],
      missing: result?.missing || [],
      error: result?.error ? String(result.error) : "",
      durationMs: Number(result?.durationMs) || 0,
    }
    // lastSuccessAt 只在成功那次更新：spark.doneToday 读它，失败的一天下次定时仍要重试
    if (acc.lastRun.ok) acc.lastSuccessAt = acc.lastRun.at
    if (result?.cookieInvalid) acc.cookieInvalid = true
    writeRaw(botId, data)
    return acc.lastRun
  }

  /**
   * 标记凭证失效，面板与状态图据此红显提示重新登录。
   * @returns {boolean} 账号不存在时返回 false
   */
  markCookieInvalid(botId, accountId, invalid = true) {
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.id === accountId)
    if (!acc) return false
    acc.cookieInvalid = invalid === true
    writeRaw(botId, data)
    return true
  }

  /**
   * 记录一次 Cookie 有效性检查结果，同时同步 cookieInvalid。
   * 检查一次要真开浏览器访问抖音，缓存结论可避免面板连点几下发出多轮请求。
   *
   * @returns {object|null} 写入的 `{at, ok, message}`；账号不存在时返回 null
   */
  recordCookieCheck(botId, accountId, ok, message = "") {
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.id === accountId)
    if (!acc) return null
    acc.cookieCheck = { at: Date.now(), ok: ok === true, message: String(message || "") }
    acc.cookieInvalid = ok !== true
    writeRaw(botId, data)
    return acc.cookieCheck
  }

  /**
   * 未过期的检查结论。
   * @param {number} ttlMs 有效期，来自 `spark.cookieCheckTTL`（分钟）换算
   * @returns {object|null} ttlMs 非正数、无记录或已过期时返回 null
   */
  cachedCookieCheck(botId, accountId, ttlMs) {
    if (!(ttlMs > 0)) return null
    const acc = this.get(botId, accountId)
    const check = acc?.cookieCheck
    if (!check?.at) return null
    return Date.now() - check.at <= ttlMs ? check : null
  }

  /**
   * 记录一次会话（好友）列表拉取结果。
   *
   * 与 cookieCheck 共用「写 `{at, ...}` + 按 TTL 判过期」的形状，不另起一套缓存机制：两者
   * 诉求相同（真实操作代价高、结论在一段时间内可复用）。存在账号 json 里的另一个好处是
   * 好友名单跟随账号生命周期，账号删除时缓存自动消失，无需额外清理。
   *
   * @returns {object|null} 写入的 `{at, names}`；账号不存在时返回 null
   */
  recordFriends(botId, accountId, names) {
    const data = readRaw(botId)
    const acc = data.accounts.find(a => a.id === accountId)
    if (!acc) return null
    acc.friendsCache = { at: Date.now(), names: (names || []).map(String) }
    writeRaw(botId, data)
    return acc.friendsCache
  }

  /**
   * 未过期的会话列表缓存。
   * @param {number} ttlMs 有效期，来自 `spark.friendsCacheTTL`（分钟）换算
   * @returns {object|null} ttlMs 非正数、无记录、names 不是数组或已过期时返回 null
   */
  cachedFriends(botId, accountId, ttlMs) {
    if (!(ttlMs > 0)) return null
    // 这里直读 raw 而不是 this.get()：#present 会摘掉 friendsCache（那批昵称不该随每次
    // /api/accounts 下发给前端），走 get() 就读不到 names
    const data = readRaw(botId)
    const cache = data.accounts.find(a => a.id === accountId)?.friendsCache
    if (!cache?.at || !Array.isArray(cache.names)) return null
    return Date.now() - cache.at <= ttlMs ? cache : null
  }

  /**
   * 所有存在账号文件的机器人 ID（accountsDir 下的 .json 去掉后缀）。
   * 定时任务与状态面板靠它遍历。
   * @returns {string[]} 目录不存在时为空数组
   */
  allBots() {
    if (!fs.existsSync(accountsDir)) return []
    return fs
      .readdirSync(accountsDir)
      .filter(f => f.endsWith(".json"))
      .map(f => f.slice(0, -5))
  }

  /**
   * 对外展示的账号视图：剥掉密文，补上 hasCookie 与 cookiePreview（maskSecret 打码）。
   * withCookie 为 true 时才把密文放回 out.cookie。
   */
  #present(acc, withCookie) {
    const out = { ...migrateAccount(acc) }
    delete out.cookie
    // localStorage 快照与 Cookie 同级敏感（安全 SDK 的私钥就在里面），只报有没有
    delete out.storage
    out.hasStorage = Boolean(acc.storage)
    out.mergeHint = acc.mergeHint?.ids?.length ? acc.mergeHint : null
    /*
     * 会话列表缓存不外发，只给 friendsCached = {at, count}。
     *
     * names 最多 200 个好友昵称，而 /api/accounts 是面板每次刷新都调的接口：整份名单塞进
     * 每次响应既是无谓流量，也等于把用户的抖音好友列表反复推到公网。需要名单时走
     * /api/accounts/:id/friends 单独取。
     */
    delete out.friendsCache
    out.friendsCached = acc.friendsCache?.at
      ? { at: acc.friendsCache.at, count: acc.friendsCache.names?.length || 0 }
      : null
    out.hasCookie = Boolean(acc.cookie)
    out.cookiePreview = acc.cookie ? maskSecret(acc.cookie, 6, 4) : ""
    if (withCookie) out.cookie = acc.cookie
    return out
  }
}

export const store = new AccountStore()
export default store
