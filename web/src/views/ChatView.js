/**
 * 私信聊天视图。两态：选账号（chat.accId 为空）与聊天室（左会话列表 / 右气泡流）。
 * 状态与动作都在 chatState.js，这里只管渲染与滚动。
 *
 * 滚动规则沿用旧面板：默认贴底，用户自己往上翻时不动；翻历史时按新增高度补偿 scrollTop，
 * 视觉上停在原处。窄屏下会话列表与消息区二选一显示（选了会话就进消息区，左上角返回）。
 */
import { ref, computed, nextTick, watch, onMounted } from "../../vendor/vue.esm-browser.prod.js"
import { initial, clockText, busyText } from "../api.js"
import { state } from "../store.js"
import { chat, enterChat, leaveChat, refreshPeers, openPeer, startPoll, sendChat, loadEarlier } from "../chatState.js"

export default {
  name: "ChatView",
  setup() {
    const flow = ref(null)
    const text = ref("")
    const input = ref(null)
    const filter = ref("")

    const enabled = computed(() => state.config?.chat?.enable !== false)
    const idleMin = computed(() => Math.round((state.config?.chat?.idleCloseSec ?? 180) / 60))
    const usable = computed(() => state.accounts.filter(a => a.hasCookie && !a.cookieInvalid))
    const peers = computed(() => {
      const f = filter.value.trim()
      return chat.peers.filter(p => !f || p.peer.includes(f))
    })

    const nearBottom = () => {
      const el = flow.value
      return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 120
    }
    const toBottom = () => nextTick(() => flow.value && (flow.value.scrollTop = flow.value.scrollHeight))

    async function pickPeer(p) {
      const ok = await openPeer(p.peer)
      if (!ok) return
      startPoll(() => {
        if (nearBottom()) toBottom()
      })
      toBottom()
      // 一屏没装满就补一页：容器滚不动时 scroll 事件永远不触发
      nextTick(async () => {
        if (flow.value && flow.value.scrollHeight <= flow.value.clientHeight + 8) await earlier()
      })
    }

    async function earlier() {
      const el = flow.value
      const before = el ? el.scrollHeight : 0
      const n = await loadEarlier()
      if (n && el) nextTick(() => (el.scrollTop = el.scrollHeight - before))
    }

    function onScroll() {
      if (flow.value && flow.value.scrollTop <= 40) earlier()
    }

    async function send() {
      const t = text.value
      if (!t.trim()) return
      if (await sendChat(t)) {
        text.value = ""
        grow()
        toBottom()
      }
      nextTick(() => input.value?.focus())
    }

    /** Enter 发送、Shift+Enter 换行；输入法选词时的 Enter 不算（isComposing） */
    function onKey(e) {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault()
        send()
      }
    }

    function grow() {
      const el = input.value
      if (!el) return
      el.style.height = "auto"
      el.style.height = Math.min(el.scrollHeight, 120) + "px"
    }

    // 从别的视图回来时，若已在会话里，保持贴底
    onMounted(() => {
      if (chat.peer) toBottom()
    })
    watch(() => chat.peer, () => toBottom())

    return {
      state, chat, flow, text, input, filter, enabled, idleMin, usable, peers,
      initial, clockText, busyText, enterChat, leaveChat, refreshPeers, pickPeer, onScroll, send, onKey, grow,
    }
  },
  template: `
<div class="page">
  <header class="page-head">
    <div>
      <h2>私信聊天</h2>
      <p class="tip" v-if="!chat.accId">点一个账号，服务器会打开它的抖音私信页（空闲 {{ idleMin }} 分钟自动收）。同一个账号不能一边续火一边聊天。</p>
      <p class="tip" v-else>{{ chat.db ? '聊天记录存在本机 sqlite 里，不过期，往上滚能翻更早的。' : '本机 sqlite 不可用，这次的消息不会存下来（需要 Node ≥ 22.5）。' }}</p>
    </div>
    <div class="row" v-if="chat.accId">
      <span class="tag ok">● {{ chat.accName }}</span>
      <button class="ghost sm" :disabled="chat.refreshing" @click="refreshPeers()">{{ chat.refreshing ? '读取中…' : '刷新会话' }}</button>
      <button class="danger sm" @click="leaveChat()">退出聊天</button>
    </div>
  </header>

  <div v-if="!enabled" class="card"><h3>私信聊天已关闭</h3><p class="tip">在「设置」里打开，或发送 <span class="mono">#抖音设置 聊天 开</span>。</p></div>

  <template v-else-if="!chat.accId">
    <div v-if="chat.opening" class="banner"><div class="spinner sm-spin"></div>正在为「{{ chat.openingName }}」打开抖音聊天页，首次要十几秒…</div>
    <div v-else-if="chat.notice" class="banner warn">{{ chat.notice }}</div>
    <div class="acc-pick">
      <button v-for="a in state.accounts" :key="a.id" class="pick-card" :disabled="!a.hasCookie || a.cookieInvalid || chat.opening" @click="enterChat(a.id)">
        <div class="av">{{ initial(a.name) }}</div>
        <div class="minw0"><b class="ellip">{{ a.name }}</b>
          <span class="tip">{{ !a.hasCookie ? '未登录' : a.cookieInvalid ? '凭证失效' : a.running ? busyText(a) + '，稍后再试' : '点击进入私信' }}</span></div>
      </button>
      <p v-if="!state.accounts.length" class="tip">还没有账号</p>
    </div>
  </template>

  <div v-else class="chat" :class="{ 'has-peer': !!chat.peer }">
    <div class="chat-side">
      <div class="chat-side-head"><input v-model="filter" class="sm-input" placeholder="搜索会话"><span class="tip">{{ chat.peers.length }}</span></div>
      <div class="chat-side-list">
        <div v-for="p in peers" :key="p.peer" class="peer" :class="{ on: p.peer === chat.peer }" @click="pickPeer(p)">
          <div class="av">{{ initial(p.peer) }}</div>
          <div class="peer-text"><div class="peer-name">{{ p.peer }}</div><div class="peer-prev">{{ p.preview || '还没有消息' }}</div></div>
          <div class="peer-meta">{{ p.stamp || '' }}<div v-if="p.unread" class="peer-unread">{{ p.unread > 99 ? '99+' : p.unread }}</div></div>
        </div>
        <p v-if="!peers.length" class="tip pad">{{ chat.refreshing ? '正在读取会话…' : '没有会话。点「刷新会话」去抖音读一遍' }}</p>
      </div>
    </div>
    <div class="chat-main">
      <div class="chat-head">
        <button class="icon back-btn" @click="chat.peer = ''" title="返回会话列表">‹</button>
        <span class="who">{{ chat.peer || '未选会话' }}</span>
        <span class="tip spread">{{ chat.headTip || (chat.peer ? '每 ' + Math.round(chat.pollMs / 1000) + ' 秒收一次新消息' : '') }}</span>
      </div>
      <div class="chat-flow" ref="flow" @scroll="onScroll">
        <div v-if="!chat.peer" class="chat-empty"><div class="big">💬</div><div>从左边挑一个会话开始</div></div>
        <template v-else>
          <div v-if="chat.noMore && chat.msgs.length" class="chat-sep">已经是最早的消息</div>
          <div v-for="m in chat.msgs" :key="m.id" class="msg" :class="{ me: m.self }">
            <div class="av">{{ initial(m.self ? chat.accName : chat.peer) }}</div>
            <div><div class="bubble">{{ m.text }}</div><div class="msg-stamp">{{ m.stamp || clockText(m.at) }}</div></div>
          </div>
          <div v-if="!chat.msgs.length" class="chat-empty"><div>还没有消息，直接在下面发一条</div></div>
        </template>
      </div>
      <div class="chat-input">
        <textarea ref="input" v-model="text" rows="1" placeholder="Enter 发送，Shift+Enter 换行" :disabled="!chat.peer || chat.sending" @keydown="onKey" @input="grow"></textarea>
        <button class="primary" :disabled="!chat.peer || chat.sending || !text.trim()" @click="send">{{ chat.sending ? '…' : '发送' }}</button>
      </div>
    </div>
  </div>
</div>
`,
}
