/**
 * 运行状态与操作审计。只读，切进来刷新一次，另有手动刷新按钮。
 */
import { ref, onMounted } from "../../vendor/vue.esm-browser.prod.js"
import { api } from "../api.js"
import { state, toast } from "../store.js"

/** 审计动作的中文名，没收录的原样显示 */
const ACTION = {
  "account.upsert": "保存账号",
  "account.remove": "删除账号",
  "account.merge": "合并账号",
  "login.qrcode": "扫码登录",
  "login.manual": "导入 Cookie",
  "cookie.refresh": "刷新凭证",
  "spark.run": "续火",
  "spark.batch": "批量续火",
  "spark.custom": "自定义发信",
  "web.send": "面板发信",
  "config.update": "改配置",
  "chat.open": "打开私信",
  "chat.send": "私信发送",
  "scheme.save": "保存方案",
  "scheme.remove": "删除方案",
  "scheme.apply": "套用方案",
}

export default {
  name: "StatusView",
  setup() {
    const st = ref(null)
    const items = ref([])
    const loading = ref(false)

    async function load() {
      loading.value = true
      try {
        st.value = await api("/status")
        items.value = (await api("/audit?limit=80")).items || []
      } catch (error) {
        toast(error.message, "err")
      } finally {
        loading.value = false
      }
    }
    onMounted(load)

    function detail(i) {
      return Object.entries(i)
        .filter(([k]) => !["at", "time", "action"].includes(k))
        .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)
        .join("  ")
    }

    function mySessions(chat) {
      return (chat?.sessions || []).filter(s => String(s.botId) === String(state.botId))
    }

    return { st, items, loading, load, detail, ACTION, mySessions, state }
  },
  template: `
<div class="page">
  <header class="page-head">
    <div><h2>运行状态</h2><p class="tip">定时任务、推送、面板会话与操作记录。</p></div>
    <button class="ghost" :disabled="loading" @click="load">{{ loading ? '刷新中…' : '刷新' }}</button>
  </header>
  <div v-if="st" class="status-grid">
    <div class="cell"><div class="k">定时状态</div><div class="v">
      <span v-if="!st.scheduler.enable" class="tag">已关闭</span>
      <span v-else-if="st.scheduler.registered" class="tag ok">已注册</span>
      <span v-else class="tag err">注册失败（cron 无效）</span>
    </div></div>
    <div class="cell"><div class="k">cron</div><div class="v mono">{{ st.scheduler.cron || '-' }}</div></div>
    <div class="cell"><div class="k">下次执行</div><div class="v">{{ st.scheduler.nextTime }}</div></div>
    <div class="cell"><div class="k">当前</div><div class="v">{{ st.scheduler.busy ? '续火进行中' : '空闲' }}</div></div>
    <div class="cell"><div class="k">本机器人账号</div><div class="v">{{ st.spark?.enabled ?? 0 }} / {{ st.spark?.total ?? 0 }} 启用{{ st.spark?.invalid ? '，' + st.spark.invalid + ' 个凭证失效' : '' }}</div></div>
    <div class="cell"><div class="k">今日已续火</div><div class="v">{{ st.spark?.doneToday ?? 0 }} 个账号</div></div>
    <div class="cell"><div class="k">上次续火</div><div class="v">{{ st.spark?.lastTime || '从未运行' }}</div></div>
    <div class="cell"><div class="k">上次批量</div><div class="v">{{ st.scheduler.lastRun ? st.scheduler.lastRun.trigger + ' · 成功 ' + st.scheduler.lastRun.ok + ' / 失败 ' + st.scheduler.lastRun.fail : '无记录' }}</div></div>
    <div class="cell"><div class="k">推送</div><div class="v">{{ st.push.enable ? st.push.targetLabel + ' · ' + st.push.groupCount + ' 群 / ' + st.push.friendCount + ' 好友' : '已关闭' }}</div></div>
    <div class="cell"><div class="k">面板安全</div><div class="v">会话 {{ st.auth.activeSessions }}，验证码 {{ st.auth.activeCodes }}，封禁 IP {{ st.auth.bannedIps }}</div></div>
    <div class="cell"><div class="k">私信会话</div><div class="v">{{ mySessions(st.chat).length ? mySessions(st.chat).map(s => s.account + (s.peer ? ' → ' + s.peer : '')).join('、') : '空闲' }}</div></div>
    <div class="cell"><div class="k">聊天记录</div><div class="v">{{ st.chat.db?.ok ? st.chat.db.messages + ' 条 / ' + st.chat.db.conversations + ' 个会话' : '不可用 ' + (st.chat.db?.reason || '') }}</div></div>
  </div>

  <section class="card mt">
    <h3>操作审计<span class="sp">最近 {{ items.length }} 条</span></h3>
    <div class="audit">
      <div v-for="(i, n) in items" :key="n" class="audit-row">
        <span class="mono tip">{{ i.time }}</span>
        <span class="audit-act">{{ ACTION[i.action] || i.action }}</span>
        <span class="mono tip audit-detail">{{ detail(i) }}</span>
      </div>
      <p v-if="!items.length" class="tip">暂无记录</p>
    </div>
  </section>
</div>
`,
}
