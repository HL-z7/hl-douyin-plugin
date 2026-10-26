/**
 * 账号视图：顶部概览条 + 账号卡片网格。点卡片打开详情抽屉（AccountDrawer），
 * 好友配置、方案、凭证维护、合并、发信都在抽屉里。
 *
 * 卡片上只放三样最常用的：凭证状态（色条 + 文案）、续火好友数与上次结果、两个快捷按钮
 * （续火 / 凭证失效时换成「重新登录」）。用户说「不好用」的旧面板是一张五列表格加五个
 * 小按钮挤在一行，手机上横向滚动才能点到。
 */
import { ref, computed } from "../../vendor/vue.esm-browser.prod.js"
import { api, initial, clockText, relText, credentialState, busyText } from "../api.js"
import { state, toast, loadAccounts, confirmBox } from "../store.js"
import AccountDrawer from "../components/AccountDrawer.js"
import LoginDialog from "../components/LoginDialog.js"

export default {
  name: "AccountsView",
  components: { AccountDrawer, LoginDialog },
  setup() {
    const openId = ref("")
    const login = ref(null)
    const busy = ref({})
    const runningAll = ref(false)

    const summary = computed(() => {
      const list = state.accounts
      return {
        total: list.length,
        enabled: list.filter(a => a.enable !== false).length,
        bad: list.filter(a => !a.hasCookie || a.cookieInvalid).length,
        done: list.filter(a => a.doneToday).length,
        targets: list.reduce((n, a) => n + (a.targets?.length || 0), 0),
      }
    })

    /** 有合并提示的新账号，顶部单独给一条提醒 */
    const mergeHints = computed(() =>
      state.accounts
        .filter(a => a.mergeHint?.ids?.length)
        .map(a => ({ acc: a, olds: a.mergeHint.ids.map(id => state.accounts.find(x => x.id === id)).filter(Boolean) }))
        .filter(h => h.olds.length)
    )

    /** 卡片第二行：抖音那边是谁。没记过身份的老账号提示刷新一次补上（之后重新扫码才能自动认回） */
    function identityText(acc) {
      const p = acc.profile || {}
      if (p.nickname && p.nickname !== acc.name) return `抖音昵称 ${p.nickname}`
      if (p.uniqueId) return `抖音号 ${p.uniqueId}`
      if (p.uid || p.secUid) return "已记录抖音身份"
      return acc.hasCookie && !acc.cookieInvalid ? "未记录身份，刷新一次凭证即可补上" : "未记录抖音身份"
    }

    function lastText(acc) {
      const r = acc.lastRun
      if (!r) return "从未续火"
      const base = r.ok ? `发了 ${r.sent?.length || 0} 条` : `失败${r.missing?.length ? `，${r.missing.length} 个没找到` : ""}`
      return `${clockText(r.at)} · ${base}`
    }

    async function spark(acc) {
      busy.value = { ...busy.value, [acc.id]: "spark" }
      try {
        const r = await api(`/accounts/${acc.id}/spark`, { method: "POST" })
        toast(r.ok ? `「${acc.name}」续火完成，发送 ${r.sent.length} 条` : `续火失败：${r.error || "未知"}`, r.ok ? "ok" : "err", 5000)
      } catch (error) {
        toast(error.message, "err", 5000)
      } finally {
        busy.value = { ...busy.value, [acc.id]: "" }
        loadAccounts()
      }
    }

    async function runAll() {
      const ok = await confirmBox({
        title: "立即续火",
        text: "将为所有机器人的所有启用账号执行一次续火，并按配置推送结果。",
        okText: "开始",
      })
      if (!ok) return
      runningAll.value = true
      try {
        const r = await api("/spark/all", { method: "POST" })
        toast(`完成：账号 ${r.total}，成功 ${r.ok}，失败 ${r.fail}`, r.fail ? "err" : "ok", 6000)
      } catch (error) {
        toast(error.message, "err", 5000)
      } finally {
        runningAll.value = false
        loadAccounts()
      }
    }

    async function pushTest() {
      try {
        const r = await api("/push/test", { method: "POST" })
        toast(`已推送到 ${r.sent} 个目标${r.errors?.length ? `，${r.errors.length} 个失败` : ""}`, "ok", 4000)
      } catch (error) {
        toast(error.message, "err", 4000)
      }
    }

    /** 新登录 / 重新登录某个账号 */
    function openLogin(acc = null) {
      login.value = { accountId: acc?.id || "", name: acc?.name || "" }
    }

    function onLoginDone(accountId) {
      login.value = null
      loadAccounts().then(() => {
        if (accountId) openId.value = accountId
      })
    }

    return {
      state, openId, login, busy, runningAll, summary, mergeHints,
      initial, clockText, relText, credentialState, lastText, identityText, busyText,
      spark, runAll, pushTest, openLogin, onLoginDone, loadAccounts,
    }
  },
  template: `
<div class="page">
  <header class="page-head">
    <div>
      <h2>抖音账号</h2>
      <p class="tip">点账号卡片配置续火好友、套用方案、刷新凭证。</p>
    </div>
    <div class="row">
      <button class="ghost" @click="loadAccounts" :disabled="state.loading">{{ state.loading ? '刷新中…' : '刷新' }}</button>
      <button class="primary" @click="openLogin()">＋ 添加账号</button>
    </div>
  </header>

  <div class="stats">
    <div class="stat"><span class="k">账号</span><b>{{ summary.enabled }}<small> / {{ summary.total }} 启用</small></b></div>
    <div class="stat"><span class="k">续火好友</span><b>{{ summary.targets }}</b></div>
    <div class="stat"><span class="k">今日已续火</span><b>{{ summary.done }}<small> 个账号</small></b></div>
    <div class="stat" :class="{ bad: summary.bad }"><span class="k">需要处理</span><b>{{ summary.bad }}<small> 个凭证</small></b></div>
    <div class="stat"><span class="k">下次定时</span><b class="sm-b">{{ state.scheduler?.registered ? state.scheduler.nextTime : (state.scheduler?.enable === false ? '已关闭' : '未注册') }}</b></div>
  </div>

  <div v-for="h in mergeHints" :key="h.acc.id" class="banner warn">
    <span>🔁 新登录的「<b>{{ h.acc.name }}</b>」可能是「<b>{{ h.olds.map(o => o.name).join('」或「') }}</b>」重新登录 —— 合并后旧账号的好友配置直接可用。</span>
    <button class="sm" @click="openId = h.acc.id">去处理</button>
  </div>

  <div v-if="!state.accounts.length && !state.loading" class="empty">
    <div class="empty-ic">🎬</div>
    <p>还没有抖音账号</p>
    <button class="primary" @click="openLogin()">扫码添加第一个账号</button>
  </div>

  <div class="acc-grid">
    <article v-for="acc in state.accounts" :key="acc.id" class="acc-card" :class="['lv-' + credentialState(acc).level, { off: acc.enable === false }]"
      @click="openId = acc.id" tabindex="0" @keydown.enter="openId = acc.id">
      <div class="acc-top">
        <div class="av lg">{{ initial(acc.name) }}</div>
        <div class="acc-id">
          <div class="acc-name">{{ acc.name }}</div>
          <div class="tip ellip">{{ identityText(acc) }}</div>
        </div>
        <span class="tag" :class="credentialState(acc).level === 'none' ? '' : credentialState(acc).level">{{ credentialState(acc).text }}</span>
      </div>
      <div class="acc-meta">
        <div><span class="k">续火好友</span><span>{{ acc.targets?.length || 0 }} 个</span></div>
        <div><span class="k">上次</span><span :class="{ 'txt-err': acc.lastRun && !acc.lastRun.ok }">{{ lastText(acc) }}</span></div>
        <div><span class="k">凭证</span><span class="ellip">{{ credentialState(acc).detail }}</span></div>
      </div>
      <div class="acc-flags">
        <span v-if="acc.enable === false" class="tag">已停用</span>
        <span v-if="acc.doneToday" class="tag ok">今日已续火</span>
        <span v-if="acc.running" class="tag warn">{{ busyText(acc) }}</span>
        <span v-if="acc.mergeHint?.ids?.length" class="tag warn">可能是旧账号</span>
      </div>
      <div class="acc-actions" @click.stop>
        <button v-if="!acc.hasCookie || acc.cookieInvalid" class="primary sm" @click="openLogin(acc)">重新登录</button>
        <button v-else class="sm" :disabled="!!busy[acc.id] || acc.running || !acc.targets?.length" @click="spark(acc)"
          :title="acc.targets?.length ? '' : '先配置续火好友'">{{ busy[acc.id] === 'spark' ? '续火中…' : '🔥 续火' }}</button>
        <button class="ghost sm" @click="openId = acc.id">配置</button>
      </div>
    </article>
  </div>

  <div class="row foot-actions" v-if="state.accounts.length">
    <button class="primary" :disabled="runningAll" @click="runAll">{{ runningAll ? '执行中，请稍候…' : '立即续火（全部账号）' }}</button>
    <button class="ghost" @click="pushTest">推送上次结果</button>
  </div>

  <AccountDrawer v-if="openId" :account-id="openId" @close="openId = ''" @relogin="openLogin" @switch="id => openId = id" />
  <LoginDialog v-if="login" :account-id="login.accountId" :name="login.name" @close="login = null" @done="onLoginDone" />
</div>
`,
}
