/**
 * 全局状态。小应用不引 Pinia：一个 reactive 对象 + 几个动作函数就够，组件按需 import。
 *
 * 只放「多个视图都要读」的东西：登录态、当前机器人、账号列表、方案列表、配置、toast、
 * 确认框。各视图自己的表单状态留在组件里。
 */
import { reactive } from "../vendor/vue.esm-browser.prod.js"
import { api } from "./api.js"

export const state = reactive({
  /** boot → login → bots → main */
  stage: "boot",
  userId: "",
  bots: [],
  botId: "",
  accounts: [],
  schemes: [],
  scheduler: null,
  config: null,
  placeholders: [],
  /** 账号列表是否在加载 */
  loading: false,
  toasts: [],
  /** 确认框：{ title, text, okText, danger, resolve } */
  confirm: null,
})

let toastSeq = 0

/**
 * 右下角提示。同时最多留 3 条，新的在下面。
 * @param {string} text
 * @param {"info"|"ok"|"err"} [kind="info"]
 * @param {number} [ms=3200]
 */
export function toast(text, kind = "info", ms = 3200) {
  const id = ++toastSeq
  state.toasts.push({ id, text: String(text || ""), kind })
  if (state.toasts.length > 3) state.toasts.shift()
  setTimeout(() => {
    const i = state.toasts.findIndex(t => t.id === id)
    if (i >= 0) state.toasts.splice(i, 1)
  }, ms)
}

/**
 * 应用内确认框，替代 window.confirm（后者在部分手机浏览器内嵌页里被屏蔽）。
 * @returns {Promise<boolean>}
 */
export function confirmBox({ title = "确认操作", text = "", okText = "确定", danger = false } = {}) {
  return new Promise(resolve => {
    state.confirm = { title, text, okText, danger, resolve }
  })
}

export function closeConfirm(result) {
  const c = state.confirm
  state.confirm = null
  c?.resolve(result)
}

/** 拉账号列表（顺带定时任务状态，账号卡片要显示下次续火时间） */
export async function loadAccounts() {
  state.loading = true
  try {
    const r = await api("/accounts")
    state.accounts = r.accounts || []
    state.scheduler = r.scheduler || null
  } catch (error) {
    toast(error.message, "err")
  } finally {
    state.loading = false
  }
}

export async function loadSchemes() {
  try {
    state.schemes = (await api("/schemes")).schemes || []
  } catch (error) {
    toast(error.message, "err")
  }
}

export async function loadConfig() {
  try {
    const r = await api("/config")
    state.config = r.config || {}
    state.placeholders = r.placeholders || []
  } catch (error) {
    toast(error.message, "err")
  }
}

/** 用新返回的账号对象替换列表里那一条，省一次整表刷新 */
export function patchAccount(account) {
  if (!account?.id) return
  const i = state.accounts.findIndex(a => a.id === account.id)
  if (i >= 0) state.accounts[i] = { ...state.accounts[i], ...account }
  else state.accounts.push(account)
}

export function accountById(id) {
  return state.accounts.find(a => a.id === id) || null
}
