/**
 * 私信聊天的状态与动作。
 *
 * 聊天是面板里唯一有服务端状态的功能：open 之后服务器上挂着一个 Chromium，close 或空闲超时
 * （chat.idleCloseSec）才收。所以这份 state 不只是界面状态，也是「服务端那个会话现在什么样」
 * 的本地副本：切账号、换机器人、退登录、关闭聊天开关时都要显式 leaveChat。
 *
 * 三条沿用旧面板的约定：
 * 1. 只有用户点了某个账号才 open，刷新页面不自动重连（每次 F5 都开一个浏览器代价太大）
 * 2. 任何接口回 409 = 服务端会话已不在：停轮询、退回账号选择、说明原因（chatGone）
 * 3. 轮询用 setTimeout 自续而不是 setInterval：一次轮询要真读页面，慢时几秒，叠起来只会更慢
 */
import { reactive } from "../vendor/vue.esm-browser.prod.js"
import { api } from "./api.js"
import { toast, accountById } from "./store.js"

export const chat = reactive({
  accId: "",
  accName: "",
  peer: "",
  pollMs: 3000,
  timer: null,
  lastId: 0,
  peers: [],
  msgs: [],
  loadingEarlier: false,
  noMore: false,
  db: true,
  /** 正在打开会话（十几秒） */
  opening: false,
  openingName: "",
  /** 退回账号选择时给用户看的原因 */
  notice: "",
  headTip: "",
  refreshing: false,
  sending: false,
  /** 让根组件切到某个视图（账号卡片的「聊天」按钮用） */
  requestView: "",
})

/** 取消息列表里最大的 id，下一次 poll 的 since */
function lastIdOf(list) {
  return list.reduce((max, m) => (m.id > max ? m.id : max), 0)
}

/** 按 id 去重并入，返回新增条数 */
export function mergeMsgs(list) {
  if (!list?.length) return 0
  const known = new Set(chat.msgs.map(m => m.id))
  const add = list.filter(m => m.id && !known.has(m.id))
  if (!add.length) return 0
  chat.msgs = [...chat.msgs, ...add].sort((a, b) => a.id - b.id)
  chat.lastId = lastIdOf(chat.msgs)
  return add.length
}

export function stopPoll() {
  clearTimeout(chat.timer)
  chat.timer = null
}

/** 只清本地状态（服务端已经收过时用：409、账号被删） */
export function resetChat(notice = "") {
  stopPoll()
  Object.assign(chat, {
    accId: "", accName: "", peer: "", peers: [], msgs: [], lastId: 0,
    loadingEarlier: false, noMore: false, notice, headTip: "", opening: false,
  })
}

/** 409 统一处理。返回 true 表示已按会话失效处理完 */
export function chatGone(error) {
  if (error?.status !== 409) return false
  resetChat(`「${chat.accName}」的聊天会话已结束（${error.message}），可以再点一次进入`)
  return true
}

/** 进入某账号的私信：服务器上开浏览器，十几秒属正常 */
export async function enterChat(accId) {
  const acc = accountById(accId)
  if (!acc) return
  if (chat.accId && chat.accId !== accId) await leaveChat({ silent: true })
  if (chat.accId === accId) return
  chat.requestView = "chat"
  chat.opening = true
  chat.openingName = acc.name
  chat.notice = ""
  try {
    const r = await api(`/chat/${accId}/open`, { method: "POST" })
    Object.assign(chat, {
      accId,
      accName: r.session?.account || acc.name,
      pollMs: r.pollMs || 3000,
      peers: r.conversations || [],
      db: r.db !== false,
      peer: "",
      msgs: [],
      lastId: 0,
    })
    // open 返回的是库里那份，真去页面读一遍才有最新预览与新会话
    refreshPeers({ silent: true })
  } catch (error) {
    chat.notice = error.message
  } finally {
    chat.opening = false
  }
}

/** 退出聊天：先请求服务端收浏览器，再清本地 */
export async function leaveChat({ silent = false } = {}) {
  const accId = chat.accId
  if (!accId) return
  stopPoll()
  await api(`/chat/${accId}/close`, { method: "POST" }).catch(() => {})
  resetChat()
  if (!silent) toast("已退出聊天，服务器上的抖音页面已关闭", "ok")
}

function markRead(peer) {
  const hit = chat.peers.find(p => p.peer === peer)
  if (hit) hit.unread = 0
}

export async function refreshPeers({ silent = false } = {}) {
  if (!chat.accId) return
  chat.refreshing = true
  try {
    const { conversations } = await api(`/chat/${chat.accId}/conversations?refresh=1`)
    chat.peers = conversations || []
    markRead(chat.peer)
    if (!silent) toast(`会话列表已更新，共 ${chat.peers.length} 个`, "ok")
  } catch (error) {
    if (!chatGone(error) && !silent) toast(error.message, "err")
  } finally {
    chat.refreshing = false
  }
}

/** 切到某个会话。切之前先停轮询：旧 peer 的 poll 回来会把别人的消息并进来 */
export async function openPeer(peer) {
  if (!chat.accId || chat.peer === peer) return
  stopPoll()
  chat.headTip = "正在打开…"
  try {
    const r = await api(`/chat/${chat.accId}/peer`, { method: "POST", body: { peer } })
    chat.peer = r.peer || peer
    chat.msgs = r.messages || []
    chat.lastId = lastIdOf(chat.msgs)
    chat.noMore = false
    chat.headTip = ""
    markRead(chat.peer)
    startPoll()
    return true
  } catch (error) {
    if (chatGone(error)) return false
    chat.headTip = ""
    toast(error.message, "err")
    return false
  }
}

/**
 * 轮询新消息。document.hidden 时跳过本轮但继续排下一轮；单次失败不停，只有 409 才停。
 * @param {() => void} [onNew] 有新消息时的回调（视图用它滚到底）
 */
export function startPoll(onNew) {
  stopPoll()
  if (onNew) startPoll.onNew = onNew
  const tick = async () => {
    if (!chat.accId || !chat.peer) return
    if (document.hidden) return (chat.timer = setTimeout(tick, chat.pollMs))
    try {
      const r = await api(`/chat/${chat.accId}/poll?peer=${encodeURIComponent(chat.peer)}&since=${chat.lastId}`)
      if (mergeMsgs(r.messages)) {
        const hit = chat.peers.find(p => p.peer === chat.peer)
        const last = chat.msgs[chat.msgs.length - 1]
        if (hit && last) {
          hit.preview = last.text
          hit.stamp = last.stamp || hit.stamp
        }
        startPoll.onNew?.()
      }
      if (chat.headTip.startsWith("收消息失败")) chat.headTip = ""
    } catch (error) {
      if (chatGone(error)) return
      chat.headTip = `收消息失败：${error.message}`
    }
    chat.timer = setTimeout(tick, chat.pollMs)
  }
  chat.timer = setTimeout(tick, chat.pollMs)
}

/** 发一条。发送期间禁用输入：这条请求要在页面上真打字再点发送，重复提交会发两条 */
export async function sendChat(text) {
  if (!text.trim() || !chat.peer || chat.sending) return false
  chat.sending = true
  try {
    const r = await api(`/chat/${chat.accId}/send`, { method: "POST", body: { peer: chat.peer, text } })
    mergeMsgs(r.messages)
    return true
  } catch (error) {
    if (!chatGone(error)) toast(error.message, "err")
    return false
  } finally {
    chat.sending = false
  }
}

/** 往上翻一页历史（纯查库）。两个闸门防止惯性滚动发出十几个相同请求 */
export async function loadEarlier() {
  const { accId, peer, msgs, loadingEarlier, noMore } = chat
  if (loadingEarlier || noMore || !accId || !peer || !msgs.length) return 0
  chat.loadingEarlier = true
  try {
    const r = await api(`/chat/${accId}/earlier?peer=${encodeURIComponent(peer)}&before=${msgs[0].id}`)
    const known = new Set(chat.msgs.map(m => m.id))
    const add = (r.messages || []).filter(m => !known.has(m.id))
    if (add.length) chat.msgs = [...add, ...chat.msgs].sort((a, b) => a.id - b.id)
    else chat.noMore = true
    return add.length
  } catch (error) {
    if (!chatGone(error)) toast(error.message, "err")
    return 0
  } finally {
    chat.loadingEarlier = false
  }
}
