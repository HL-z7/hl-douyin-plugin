/**
 * 账号详情抽屉。三个分页：
 *   好友配置 —— 续火好友编辑（TargetsEditor）、消息模板、启用开关；「套用方案」「从别的账号复制」
 *               「存为方案」三个快捷入口就在编辑器上方
 *   登录凭证 —— 状态、到期、身份；检查 / 刷新 / 重新登录 / 导入 Cookie；合并账号；删除
 *   发消息   —— 给指定好友发一条自定义消息
 *
 * 好友配置是「编辑 → 保存」模型：改动先留在本地，点保存才提交，未保存时关闭会提醒。
 * 套用方案与复制好友也只改本地草稿，看过再保存 —— 方案套错了不至于直接覆盖线上配置。
 */
import { ref, computed, watch, onMounted } from "../../vendor/vue.esm-browser.prod.js"
import { api, initial, clockText, relText, dateText, credentialState, targetLabel } from "../api.js"
import { state, toast, loadAccounts, loadSchemes, patchAccount, accountById, confirmBox } from "../store.js"
import { enterChat, chat, resetChat } from "../chatState.js"
import TargetsEditor from "./TargetsEditor.js"

export default {
  name: "AccountDrawer",
  components: { TargetsEditor },
  props: { accountId: { type: String, required: true } },
  emits: ["close", "relogin", "switch"],
  setup(props, { emit }) {
    const tab = ref("targets")
    const acc = computed(() => accountById(props.accountId))
    const draft = ref({ name: "", enable: true, targets: [], messageTemplate: "", note: "" })
    const saving = ref(false)
    const friends = ref({ list: [], at: 0, cached: false, loading: false, error: "" })
    const act = ref("")
    const panel = ref("") // scheme | copy | saveScheme | cookie | merge
    const pick = ref({ schemeId: "", from: "", mode: "replace", withTemplate: false, name: "", cookie: "", mergeFrom: "" })
    const send = ref({ friends: "", text: "", hint: "", sending: false })

    function reset() {
      const a = acc.value
      if (!a) return
      draft.value = {
        name: a.name,
        enable: a.enable !== false,
        targets: JSON.parse(JSON.stringify(a.targets || [])),
        messageTemplate: a.messageTemplate || "",
        note: a.note || "",
      }
    }
    reset()
    watch(() => props.accountId, () => {
      reset()
      panel.value = ""
      friends.value = { list: [], at: 0, cached: false, loading: false, error: "" }
      loadFriends(false, true)
    })

    const snapshot = () => JSON.stringify({ ...draft.value, targets: draft.value.targets.map(t => ({ name: t.name, alias: t.alias || [], note: t.note || "" })) })
    const original = computed(() => {
      const a = acc.value
      if (!a) return ""
      return JSON.stringify({
        name: a.name, enable: a.enable !== false,
        targets: (a.targets || []).map(t => ({ name: t.name, alias: t.alias || [], note: t.note || "" })),
        messageTemplate: a.messageTemplate || "", note: a.note || "",
      })
    })
    const dirty = computed(() => acc.value && snapshot() !== original.value)

    async function close() {
      if (dirty.value && !(await confirmBox({ title: "放弃修改？", text: "好友配置有未保存的修改。", okText: "放弃", danger: true }))) return false
      emit("close")
      return true
    }

    /** 进私信要离开抽屉，同样先问一句未保存的修改 */
    async function goChat() {
      const id = props.accountId
      if (await close()) enterChat(id)
    }

    async function save() {
      if (!draft.value.name.trim()) return toast("账号名称不能为空", "err")
      saving.value = true
      try {
        const r = await api("/accounts", {
          method: "POST",
          body: {
            id: props.accountId,
            name: draft.value.name.trim(),
            enable: draft.value.enable,
            targets: draft.value.targets,
            messageTemplate: draft.value.messageTemplate,
            note: draft.value.note,
          },
        })
        patchAccount(r.account)
        reset()
        toast("已保存", "ok")
      } catch (error) {
        toast(error.message, "err", 5000)
      } finally {
        saving.value = false
      }
    }

    /**
     * 会话列表。quiet（打开抽屉时自动调）只读缓存、不管过没过期，绝不开浏览器；
     * 用户点「拉取 / 重新拉取」才真去抖音读（十几秒）。
     */
    async function loadFriends(refresh = false, quiet = false) {
      const a = acc.value
      if (!a) return
      if (quiet && !a.friendsCached) return
      if (!quiet && (!a.hasCookie || (a.cookieInvalid && !refresh))) return
      friends.value.loading = !quiet
      friends.value.error = ""
      try {
        const q = quiet ? "?cacheOnly=1" : refresh ? "?refresh=1" : ""
        const r = await api(`/accounts/${props.accountId}/friends${q}`)
        friends.value = { list: r.friends || [], at: r.at, cached: r.cached, loading: false, error: "" }
        if (refresh) loadAccounts()
      } catch (error) {
        friends.value.loading = false
        friends.value.error = error.message
        if (!quiet) toast(error.message, "err", 5000)
      }
    }
    onMounted(() => loadFriends(false, true))

    // ---------- 方案 / 复制 ----------

    const otherAccounts = computed(() => state.accounts.filter(a => a.id !== props.accountId && a.targets?.length))
    const pickedScheme = computed(() => state.schemes.find(s => s.id === pick.value.schemeId))
    const pickedFrom = computed(() => state.accounts.find(a => a.id === pick.value.from))

    function mergeTargets(base, extra) {
      const out = base.map(t => ({ ...t, alias: [...(t.alias || [])] }))
      for (const t of extra) {
        const hit = out.find(o => o.name === t.name)
        if (hit) {
          hit.alias = [...new Set([...hit.alias, ...(t.alias || [])])].filter(x => x !== hit.name)
          hit.note = hit.note || t.note || ""
        } else out.push({ name: t.name, alias: [...(t.alias || [])], note: t.note || "" })
      }
      return out
    }

    /** 把方案 / 别的账号的好友套进草稿（不直接提交） */
    function applyToDraft(source) {
      const list = JSON.parse(JSON.stringify(source.targets || []))
      draft.value.targets = pick.value.mode === "merge" ? mergeTargets(draft.value.targets, list) : list
      if (pick.value.withTemplate && source.messageTemplate) draft.value.messageTemplate = source.messageTemplate
      panel.value = ""
      toast(`已${pick.value.mode === "merge" ? "合并" : "替换"}到草稿，确认无误后点「保存」`, "info", 4000)
    }

    async function saveAsScheme() {
      try {
        const name = pick.value.name.trim() || `${draft.value.name} 的好友`
        if (!draft.value.targets.length) return toast("当前没有续火好友可存", "err")
        await api("/schemes", {
          method: "POST",
          body: { name, targets: draft.value.targets, messageTemplate: draft.value.messageTemplate, source: draft.value.name },
        })
        await loadSchemes()
        panel.value = ""
        toast(`已存为方案「${name}」`, "ok")
      } catch (error) {
        toast(error.message, "err")
      }
    }

    // ---------- 凭证 ----------

    async function credAction(kind) {
      act.value = kind
      try {
        if (kind === "check") {
          const r = await api(`/accounts/${props.accountId}/check?force=1`, { method: "POST" })
          toast(r.message, r.ok ? "ok" : "err", 5000)
        } else if (kind === "refresh") {
          const r = await api(`/accounts/${props.accountId}/refresh`, { method: "POST" })
          toast(r.message, r.ok ? "ok" : "err", 8000)
        }
      } catch (error) {
        toast(error.message, "err", 5000)
      } finally {
        act.value = ""
        loadAccounts()
      }
    }

    async function importCookie() {
      if (!pick.value.cookie.trim()) return toast("请粘贴 Cookie", "err")
      act.value = "cookie"
      try {
        await api("/login/manual", { method: "POST", body: { accountId: props.accountId, cookie: pick.value.cookie } })
        pick.value.cookie = ""
        panel.value = ""
        toast("Cookie 已导入并加密保存", "ok")
        loadAccounts()
      } catch (error) {
        toast(error.message, "err", 5000)
      } finally {
        act.value = ""
      }
    }

    /** 合并候选：本账号的提示里点名的旧账号，以及「谁把本账号列为候选」 */
    const hintOlds = computed(() => (acc.value?.mergeHint?.ids || []).map(id => accountById(id)).filter(Boolean))
    const mergeOptions = computed(() => state.accounts.filter(a => a.id !== props.accountId))

    /**
     * 合并方向固定为「新凭证 → 旧配置」：from 提供凭证（会被删掉），into 保留名字与好友。
     * 在新账号的抽屉里点「并入旧账号」，就是把自己并进去；在旧账号里选「用某个新账号的凭证」反过来。
     */
    async function merge(intoId, fromId) {
      const into = accountById(intoId)
      const from = accountById(fromId)
      if (!into || !from) return
      const ok = await confirmBox({
        title: "合并账号",
        text: `把「${from.name}」的登录凭证并进「${into.name}」：保留「${into.name}」的名字、${into.targets?.length || 0} 个续火好友和模板，然后删掉「${from.name}」。`,
        okText: "合并",
      })
      if (!ok) return
      act.value = "merge"
      try {
        if (chat.accId === fromId || chat.accId === intoId) resetChat()
        const r = await api(`/accounts/${intoId}/merge`, { method: "POST", body: { from: fromId } })
        toast(`已合并到「${r.account.name}」`, "ok")
        await loadAccounts()
        panel.value = ""
        if (intoId !== props.accountId) emit("switch", intoId)
      } catch (error) {
        toast(error.message, "err", 6000)
      } finally {
        act.value = ""
      }
    }

    async function dismissHint() {
      await api(`/accounts/${props.accountId}/merge-dismiss`, { method: "POST" }).catch(() => {})
      loadAccounts()
    }

    async function remove() {
      const a = acc.value
      const ok = await confirmBox({
        title: `删除账号「${a.name}」`,
        text: `Cookie 与本地聊天记录会一并删除。${a.targets?.length ? `它的 ${a.targets.length} 个续火好友会自动留成一份方案，之后可以套回来。` : ""}`,
        okText: "删除",
        danger: true,
      })
      if (!ok) return
      try {
        await api(`/accounts/${props.accountId}`, { method: "DELETE" })
        if (chat.accId === props.accountId) resetChat()
        toast(`已删除「${a.name}」`, "ok")
        await Promise.all([loadAccounts(), loadSchemes()])
        emit("close")
      } catch (error) {
        toast(error.message, "err")
      }
    }

    // ---------- 发消息 ----------

    async function sendNow() {
      const list = send.value.friends.split(/[\s,，、;；\n]+/).map(s => s.trim()).filter(Boolean)
      if (!list.length) return toast("请填写好友", "err")
      if (!send.value.text.trim()) return toast("请填写消息内容", "err")
      send.value.sending = true
      send.value.hint = "正在打开抖音发送…"
      try {
        const r = await api(`/accounts/${props.accountId}/send`, { method: "POST", body: { friends: list, text: send.value.text } })
        send.value.hint = r.ok ? `已发送 ${r.sent.length} 条` : `发送 ${r.sent.length} 条，失败：${r.error || ""}`
        if (r.ok) send.value.text = ""
      } catch (error) {
        send.value.hint = error.message
      } finally {
        send.value.sending = false
      }
    }
    function addSendFriend(n) {
      const cur = send.value.friends.trim()
      if (cur.split(/[\s,，、;；\n]+/).includes(n)) return
      send.value.friends = cur ? `${cur}，${n}` : n
    }

    // 占位符文本在这里拼：写进模板插值里的话，字符串里的 }} 会提前结束插值
    const phText = computed(() => state.placeholders.map(p => `{{${p}}}`).join(" "))

    return {
      tab, acc, draft, saving, dirty, friends, act, panel, pick, send, phText,
      otherAccounts, pickedScheme, pickedFrom, hintOlds, mergeOptions, state, chat,
      initial, clockText, relText, dateText, credentialState, targetLabel,
      close, save, reset, loadFriends, applyToDraft, saveAsScheme, credAction, importCookie,
      merge, dismissHint, remove, sendNow, addSendFriend, goChat,
      relogin: () => emit("relogin", acc.value),
    }
  },
  template: `
<div class="drawer-mask" @click.self="close">
  <aside class="drawer" v-if="acc" role="dialog" aria-modal="true">
    <header class="drawer-head">
      <div class="av lg">{{ initial(acc.name) }}</div>
      <div class="grow minw0">
        <div class="drawer-title">{{ acc.name }}</div>
        <div class="tip ellip">
          <span class="tag" :class="credentialState(acc).level === 'none' ? '' : credentialState(acc).level">{{ credentialState(acc).text }}</span>
          {{ credentialState(acc).detail }}
        </div>
      </div>
      <button class="icon close-x" @click="close" title="关闭">✕</button>
    </header>

    <div v-if="hintOlds.length" class="banner warn in-drawer">
      <div>
        <b>这可能是旧账号重新登录。</b>
        登录时没认出身份（旧账号是升级前登录的，没记抖音 uid）。如果它就是下面这个号，合并后旧账号的好友配置直接可用：
      </div>
      <div class="row">
        <button v-for="o in hintOlds" :key="o.id" class="primary sm" :disabled="act === 'merge'" @click="merge(o.id, acc.id)">并入「{{ o.name }}」</button>
        <button class="ghost sm" @click="dismissHint">不是，这是新号</button>
      </div>
    </div>

    <nav class="drawer-tabs">
      <button :class="{ on: tab === 'targets' }" @click="tab = 'targets'">好友配置<span v-if="dirty" class="dirty-dot"></span></button>
      <button :class="{ on: tab === 'cred' }" @click="tab = 'cred'">登录凭证</button>
      <button :class="{ on: tab === 'send' }" @click="tab = 'send'">发消息</button>
    </nav>

    <div class="drawer-body">
      <!-- 好友配置 -->
      <template v-if="tab === 'targets'">
        <div class="quick">
          <button class="quick-btn" @click="panel = panel === 'scheme' ? '' : 'scheme'" :class="{ on: panel === 'scheme' }">
            <span>📋</span><b>套用方案</b><small>{{ state.schemes.length }} 个可用</small>
          </button>
          <button class="quick-btn" @click="panel = panel === 'copy' ? '' : 'copy'" :class="{ on: panel === 'copy' }">
            <span>👥</span><b>从其他账号复制</b><small>{{ otherAccounts.length }} 个账号</small>
          </button>
          <button class="quick-btn" @click="panel = panel === 'saveScheme' ? '' : 'saveScheme'" :class="{ on: panel === 'saveScheme' }">
            <span>💾</span><b>存为方案</b><small>留一份，以后一键套</small>
          </button>
        </div>

        <div v-if="panel === 'scheme'" class="subpanel">
          <p v-if="!state.schemes.length" class="tip">还没有方案。先在别的账号上「存为方案」，或去「好友方案」页新建。</p>
          <template v-else>
            <div class="pick-list">
              <label v-for="s in state.schemes" :key="s.id" class="pick-item" :class="{ on: pick.schemeId === s.id }">
                <input type="radio" :value="s.id" v-model="pick.schemeId">
                <span class="grow minw0"><b>{{ s.name }}</b><span class="tip ellip">{{ s.count }} 个：{{ s.targets.slice(0, 6).map(targetLabel).join('、') }}{{ s.count > 6 ? '…' : '' }}</span></span>
              </label>
            </div>
            <div class="row">
              <div class="seg"><button :class="{ on: pick.mode === 'replace' }" @click="pick.mode = 'replace'">替换现有</button><button :class="{ on: pick.mode === 'merge' }" @click="pick.mode = 'merge'">合并进现有</button></div>
              <label class="check"><input type="checkbox" v-model="pick.withTemplate"> 连消息模板一起</label>
              <button class="primary sm" :disabled="!pickedScheme" @click="applyToDraft(pickedScheme)">套用到草稿</button>
            </div>
          </template>
        </div>

        <div v-if="panel === 'copy'" class="subpanel">
          <p v-if="!otherAccounts.length" class="tip">没有其他配置过好友的账号。</p>
          <template v-else>
            <div class="pick-list">
              <label v-for="a in otherAccounts" :key="a.id" class="pick-item" :class="{ on: pick.from === a.id }">
                <input type="radio" :value="a.id" v-model="pick.from">
                <span class="grow minw0"><b>{{ a.name }}</b><span class="tip ellip">{{ a.targets.length }} 个：{{ a.targets.slice(0, 6).map(targetLabel).join('、') }}</span></span>
              </label>
            </div>
            <div class="row">
              <div class="seg"><button :class="{ on: pick.mode === 'replace' }" @click="pick.mode = 'replace'">替换现有</button><button :class="{ on: pick.mode === 'merge' }" @click="pick.mode = 'merge'">合并进现有</button></div>
              <label class="check"><input type="checkbox" v-model="pick.withTemplate"> 连消息模板一起</label>
              <button class="primary sm" :disabled="!pickedFrom" @click="applyToDraft(pickedFrom)">复制到草稿</button>
            </div>
          </template>
        </div>

        <div v-if="panel === 'saveScheme'" class="subpanel row">
          <input v-model="pick.name" class="grow" :placeholder="draft.name + ' 的好友'" maxlength="40">
          <button class="primary sm" @click="saveAsScheme">保存方案</button>
          <span class="tip">存的是当前草稿里的 {{ draft.targets.length }} 个好友{{ draft.messageTemplate ? '和消息模板' : '' }}，同名方案会被覆盖。</span>
        </div>

        <TargetsEditor v-model="draft.targets" :suggestions="friends.list" />
        <div class="row friends-bar">
          <span class="tip" v-if="friends.loading">正在打开抖音拉取会话列表…（十几秒）</span>
          <span class="tip" v-else-if="friends.error">拉取失败：{{ friends.error }}</span>
          <span class="tip" v-else-if="friends.list.length">{{ friends.list.length }} 个会话{{ friends.cached ? '（' + clockText(friends.at) + ' 的缓存）' : '' }}</span>
          <span class="tip" v-else>拉一下会话列表，就能点选好友而不用手打昵称</span>
          <button class="ghost sm" :disabled="friends.loading || !acc.hasCookie || acc.cookieInvalid || acc.running" @click="loadFriends(true)">{{ friends.list.length ? '重新拉取' : '拉取会话列表' }}</button>
        </div>

        <label>消息模板（留空用全局模板，全局也空则发随机一言）</label>
        <textarea v-model="draft.messageTemplate" rows="3" placeholder="{{friend}} 早上好，今天是 {{date}} {{weekday}}"></textarea>
        <p class="tip">可用占位符：<span class="mono">{{ phText }}</span></p>

        <div class="grid2">
          <div><label>账号名称</label><input v-model="draft.name" maxlength="40"></div>
          <div><label>备注（只给自己看）</label><input v-model="draft.note" maxlength="60"></div>
        </div>
        <label class="check mt"><input type="checkbox" v-model="draft.enable"> 启用（关掉后定时续火跳过这个账号）</label>
      </template>

      <!-- 登录凭证 -->
      <template v-else-if="tab === 'cred'">
        <div class="kv">
          <div><span class="k">状态</span><span><span class="tag" :class="credentialState(acc).level === 'none' ? '' : credentialState(acc).level">{{ credentialState(acc).text }}</span> {{ credentialState(acc).detail }}</span></div>
          <div><span class="k">最晚到期</span><span>{{ acc.cookieExpireAt ? dateText(acc.cookieExpireAt) + '（' + relText(acc.cookieExpireAt) + '）' : '—' }}</span></div>
          <div><span class="k">会话上次续期</span><span>{{ acc.sessionRefreshedAt ? clockText(acc.sessionRefreshedAt) : '—' }}</span></div>
          <div><span class="k">上次同步</span><span>{{ acc.syncedAt ? clockText(acc.syncedAt) + (acc.syncSource ? '（' + acc.syncSource + '后）' : '') : '—' }}</span></div>
          <div><span class="k">上次验证</span><span>{{ acc.cookieCheck ? (acc.cookieCheck.ok ? '有效' : '失效') + ' · ' + clockText(acc.cookieCheck.at) : '—' }}</span></div>
          <div><span class="k">抖音身份</span><span>{{ acc.profile?.nickname || '—' }}{{ acc.profile?.uniqueId ? ' · 抖音号 ' + acc.profile.uniqueId : '' }}{{ acc.profile?.uid ? ' · 已记录 uid' : '' }}</span></div>
          <div><span class="k">浏览器存储</span><span>{{ acc.hasStorage ? '已保存（续火时一起带上）' : '没有（重新扫码登录后会有）' }}</span></div>
        </div>
        <div class="note cyan sm-note">
          「到期」是抖音服务端给的最晚期限，不是保证：在别处登录被顶掉、风控都会让它提前失效。
          插件现在每次续火、聊天、检查后都会把抖音轮换过的凭证写回来，刷新会如实告诉你这次有没有续期成功。
          <template v-if="!acc.profile?.uid && !acc.profile?.secUid"> 这个账号还没记录抖音身份，点一次「刷新凭证」就会补上，之后重新扫码能自动认回这个账号。</template>
        </div>
        <div class="btn-grid">
          <button :disabled="!!act || !acc.hasCookie || acc.running" @click="credAction('check')">{{ act === 'check' ? '检查中…' : '🔍 检查是否有效' }}</button>
          <button :disabled="!!act || !acc.hasCookie || acc.running" @click="credAction('refresh')">{{ act === 'refresh' ? '刷新中…' : '♻️ 刷新凭证' }}</button>
          <button class="primary" :disabled="!!act" @click="relogin">📱 重新扫码登录</button>
          <button class="ghost" :disabled="!!act" @click="panel = panel === 'cookie' ? '' : 'cookie'">📄 粘贴 Cookie</button>
        </div>
        <p class="tip">重新扫码登录会把新凭证落到「{{ acc.name }}」这条记录上，名字、续火好友、模板都不变；扫的不是同一个号会被拒绝。</p>

        <div v-if="panel === 'cookie'" class="subpanel">
          <textarea v-model="pick.cookie" rows="4" class="mono" placeholder="sessionid=xxx; sessionid_ss=xxx; ... 或 Cookie 导出插件的 JSON 数组"></textarea>
          <div class="row"><button class="primary sm" :disabled="act === 'cookie'" @click="importCookie">导入到「{{ acc.name }}」</button><span class="tip">只更新这个账号，加密后落盘</span></div>
        </div>

        <h4 class="sec">合并账号</h4>
        <p class="tip">旧号过期后重新扫码，列表里多出个「抖音账号1234」时用：把新账号的凭证并进旧账号，旧账号的好友配置原样保留，新账号删掉。</p>
        <div class="row">
          <select v-model="pick.mergeFrom" class="grow">
            <option value="">选择另一个账号…</option>
            <option v-for="a in mergeOptions" :key="a.id" :value="a.id">{{ a.name }}（{{ a.targets?.length || 0 }} 个好友{{ a.cookieInvalid ? '，凭证失效' : '' }}）</option>
          </select>
        </div>
        <div class="row" v-if="pick.mergeFrom">
          <button class="sm" :disabled="act === 'merge'" @click="merge(acc.id, pick.mergeFrom)">用它的凭证，保留「{{ acc.name }}」的配置</button>
          <button class="sm ghost" :disabled="act === 'merge'" @click="merge(pick.mergeFrom, acc.id)">把「{{ acc.name }}」的凭证并过去</button>
        </div>

        <h4 class="sec danger-sec">危险操作</h4>
        <div class="row">
          <button class="danger" @click="remove">删除账号</button>
          <span class="tip">好友配置会自动留成备份方案</span>
        </div>
      </template>

      <!-- 发消息 -->
      <template v-else>
        <div class="row">
          <button class="ghost sm" :disabled="!acc.hasCookie || acc.cookieInvalid" @click="goChat">💬 进入私信聊天</button>
          <span class="tip">要看历史、来回聊用私信；这里只是一次性发一条，不走模板、不计入续火记录。</span>
        </div>
        <label>发给（逗号或换行分隔）</label>
        <input v-model="send.friends" placeholder="好友昵称">
        <div class="chips mt-s" v-if="friends.list.length || acc.targets?.length">
          <button v-for="t in acc.targets || []" :key="'t' + t.name" class="chip" @click="addSendFriend(t.name)">{{ t.name }}</button>
          <button v-for="n in friends.list.filter(n => !(acc.targets || []).some(t => t.name === n)).slice(0, 40)" :key="n" class="chip dim-chip" @click="addSendFriend(n)">{{ n }}</button>
        </div>
        <label>消息内容</label>
        <textarea v-model="send.text" rows="4" placeholder="支持换行与 emoji"></textarea>
        <div class="row mt">
          <button class="primary" :disabled="send.sending || !acc.hasCookie" @click="sendNow">{{ send.sending ? '发送中…' : '发送' }}</button>
          <span class="tip">{{ send.hint }}</span>
        </div>
      </template>
    </div>

    <footer class="drawer-foot" v-if="tab === 'targets'">
      <span class="tip">{{ dirty ? '有未保存的修改' : '已是最新' }}</span>
      <button class="ghost" :disabled="!dirty" @click="reset">撤销</button>
      <button class="primary" :disabled="!dirty || saving" @click="save">{{ saving ? '保存中…' : '保存' }}</button>
    </footer>
  </aside>
</div>
`,
}
