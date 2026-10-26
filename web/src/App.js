/**
 * 根组件：鉴权流程（验证码 → 选机器人）与主框架（侧栏 + 内容区 + 全局 toast/确认框）。
 *
 * 鉴权沿用旧面板的做法：启动先问 /auth/state；hash 里带验证码（私信里那条一键链接）就自动
 * 提交，读完立刻 replaceState 抹掉，地址栏与截图里都不留这 6 位码。
 */
import { ref, computed, onMounted, onBeforeUnmount, watch } from "../vendor/vue.esm-browser.prod.js"
import { api } from "./api.js"
import { state, toast, closeConfirm, loadAccounts, loadSchemes, loadConfig } from "./store.js"
import { chat, leaveChat } from "./chatState.js"
import AccountsView from "./views/AccountsView.js"
import SchemesView from "./views/SchemesView.js"
import ChatView from "./views/ChatView.js"
import SettingsView from "./views/SettingsView.js"
import StatusView from "./views/StatusView.js"

const VIEWS = [
  { key: "accounts", icon: "👤", label: "账号" },
  { key: "schemes", icon: "📋", label: "好友方案" },
  { key: "chat", icon: "💬", label: "私信" },
  { key: "settings", icon: "⚙️", label: "设置" },
  { key: "status", icon: "📊", label: "状态" },
]

/** 从 hash 里取一键进入的验证码，取完即抹。字符集见 lib/crypto.js 的 randomCode */
function takeHashCode() {
  const raw = decodeURIComponent(location.hash.slice(1)).trim().toUpperCase()
  if (/^[A-Z0-9]{4,8}$/.test(raw)) {
    history.replaceState(null, "", location.pathname + location.search)
    return raw
  }
  return ""
}

function viewFromHash() {
  const key = location.hash.replace(/^#\/?/, "")
  return VIEWS.some(v => v.key === key) ? key : "accounts"
}

export default {
  name: "App",
  components: { AccountsView, SchemesView, ChatView, SettingsView, StatusView },
  setup() {
    const code = ref("")
    const loginErr = ref("")
    const verifying = ref(false)
    const botErr = ref("")
    const view = ref("accounts")

    const bot = computed(() => state.bots.find(b => b.uin === state.botId))

    async function boot() {
      const hashCode = takeHashCode()
      try {
        const st = await api("/auth/state")
        if (!st.authed) {
          state.stage = "login"
          if (hashCode) {
            code.value = hashCode
            verify()
          }
          return
        }
        state.userId = st.userId
        state.bots = st.bots || []
        if (st.botId) await enterMain(st.botId)
        else state.stage = "bots"
      } catch {
        state.stage = "login"
      }
    }

    async function verify() {
      const c = code.value.trim().toUpperCase()
      loginErr.value = ""
      if (c.length < 4) return (loginErr.value = "请输入完整验证码")
      verifying.value = true
      try {
        const r = await api("/auth/verify", { method: "POST", body: { code: c } })
        state.bots = r.bots || []
        // 只有一台可选时直接进，省一次点击
        if (state.bots.length === 1) await selectBot(state.bots[0].uin)
        else state.stage = "bots"
      } catch (error) {
        loginErr.value = error.message
      } finally {
        verifying.value = false
      }
    }

    async function selectBot(uin) {
      botErr.value = ""
      try {
        await api("/bot/select", { method: "POST", body: { botId: uin } })
        await enterMain(uin)
      } catch (error) {
        botErr.value = error.message
      }
    }

    async function enterMain(uin) {
      state.botId = uin
      state.stage = "main"
      view.value = viewFromHash()
      await Promise.all([loadAccounts(), loadSchemes(), loadConfig()])
    }

    async function switchBot() {
      // 聊天会话绑在 botId:accountId 上，换机器人前先收掉
      await leaveChat({ silent: true })
      state.accounts = []
      state.schemes = []
      state.stage = "bots"
    }

    async function logout() {
      await leaveChat({ silent: true })
      await api("/auth/logout", { method: "POST" }).catch(() => {})
      location.hash = ""
      location.reload()
    }

    function go(key) {
      view.value = key
      history.replaceState(null, "", `${location.pathname}#/${key}`)
    }

    // 其它组件（账号卡片的「聊天」按钮）通过 chat.requestView 让根组件切页
    watch(
      () => chat.requestView,
      v => {
        if (v) {
          go(v)
          chat.requestView = ""
        }
      }
    )

    const onHash = () => {
      if (state.stage === "main") view.value = viewFromHash()
    }
    onMounted(() => {
      boot()
      window.addEventListener("hashchange", onHash)
    })
    onBeforeUnmount(() => window.removeEventListener("hashchange", onHash))

    const invalidCount = computed(() => state.accounts.filter(a => a.hasCookie && a.cookieInvalid).length)
    const mergeCount = computed(() => state.accounts.filter(a => a.mergeHint?.ids?.length).length)

    return {
      state, code, loginErr, verifying, botErr, view, bot, VIEWS, chat,
      verify, selectBot, switchBot, logout, go, closeConfirm, invalidCount, mergeCount, toast,
    }
  },
  template: `
<div v-if="state.stage === 'boot'" class="boot"><div class="logo">🔥</div><div class="tip">正在连接…</div></div>

<section v-else-if="state.stage === 'login'" class="center">
  <div class="card auth-card">
    <div class="auth-head">
      <div class="logo">🔥</div>
      <div class="hero-kicker">HL DOUYIN PLUGIN</div>
      <div class="hero-title">抖音续火控制台</div>
      <p class="tip">输入机器人私信发来的临时验证码<br>私信里那条链接点开即进，不用手输</p>
    </div>
    <input v-model="code" maxlength="8" autocomplete="off" placeholder="6 位验证码" class="code-input"
      @keydown.enter="verify" autofocus>
    <div class="err-text">{{ loginErr }}</div>
    <button class="primary block" :disabled="verifying" @click="verify">{{ verifying ? '验证中…' : '验证并进入' }}</button>
    <p class="tip mt">验证码有效期很短，过期请重新发送 <span class="mono">#抖音web</span> 获取。</p>
  </div>
</section>

<section v-else-if="state.stage === 'bots'" class="center">
  <div class="card auth-card wide">
    <h3>选择要操作的机器人</h3>
    <p class="tip">每个机器人的抖音账号互相隔离，这里只列出你有权限操作的。</p>
    <div class="bot-list">
      <button v-for="b in state.bots" :key="b.uin" class="bot-item" @click="selectBot(b.uin)">
        <span class="dot" :class="{ on: b.online }"></span>
        <span class="bot-text"><b>{{ b.nickname }}</b><span class="tip">{{ b.uin }} · {{ b.adapter }} · {{ b.online ? '在线' : '离线' }}</span></span>
        <span class="chev">›</span>
      </button>
      <p v-if="!state.bots.length" class="tip">没有可操作的机器人</p>
    </div>
    <div class="err-text">{{ botErr }}</div>
    <button class="ghost sm" @click="logout">退出登录</button>
  </div>
</section>

<div v-else class="shell">
  <aside class="side">
    <div class="brand">
      <div class="logo sm">🔥</div>
      <div class="brand-text"><b>抖音续火</b><span class="tip">控制台</span></div>
    </div>
    <nav class="nav">
      <button v-for="v in VIEWS" :key="v.key" :class="{ on: view === v.key }" @click="go(v.key)">
        <span class="nav-ic">{{ v.icon }}</span><span class="nav-label">{{ v.label }}</span>
        <span v-if="v.key === 'accounts' && (invalidCount || mergeCount)" class="nav-badge">{{ invalidCount + mergeCount }}</span>
        <span v-if="v.key === 'chat' && chat.accId" class="nav-live"></span>
      </button>
    </nav>
    <div class="side-foot">
      <div class="bot-chip" :title="state.botId">
        <span class="dot" :class="{ on: bot?.online }"></span>
        <span class="bot-chip-text">{{ bot?.nickname || state.botId }}<span class="tip">{{ state.botId }}</span></span>
      </div>
      <div class="row tight">
        <button class="ghost sm grow" @click="switchBot">切换机器人</button>
        <button class="ghost sm" @click="logout" title="退出登录">退出</button>
      </div>
    </div>
  </aside>

  <main class="content">
    <AccountsView v-if="view === 'accounts'" />
    <SchemesView v-else-if="view === 'schemes'" />
    <ChatView v-else-if="view === 'chat'" />
    <SettingsView v-else-if="view === 'settings'" />
    <StatusView v-else-if="view === 'status'" />
  </main>
</div>

<div class="toasts">
  <div v-for="t in state.toasts" :key="t.id" class="toast-item" :class="t.kind">{{ t.text }}</div>
</div>

<div v-if="state.confirm" class="modal-mask" @click.self="closeConfirm(false)">
  <div class="modal sm-modal" role="dialog" aria-modal="true">
    <h3>{{ state.confirm.title }}</h3>
    <p class="modal-text">{{ state.confirm.text }}</p>
    <div class="row end">
      <button class="ghost" @click="closeConfirm(false)">取消</button>
      <button :class="state.confirm.danger ? 'danger-solid' : 'primary'" @click="closeConfirm(true)">{{ state.confirm.okText }}</button>
    </div>
  </div>
</div>
`,
}
