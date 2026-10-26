/**
 * 好友方案：可复用的续火好友清单（可带消息模板）。
 *
 * 左侧方案列表，右侧编辑区（复用 TargetsEditor）；「套用到账号」可一次勾选多个账号。
 * 删除账号时后端会自动存一份「xxx（删除前备份）」方案，也会出现在这里。
 */
import { ref, computed, watch } from "../../vendor/vue.esm-browser.prod.js"
import { api, targetLabel, clockText } from "../api.js"
import { state, toast, loadSchemes, loadAccounts, confirmBox } from "../store.js"
import TargetsEditor from "../components/TargetsEditor.js"

const blank = () => ({ id: "", name: "", targets: [], messageTemplate: "", note: "" })

export default {
  name: "SchemesView",
  components: { TargetsEditor },
  setup() {
    const selId = ref("")
    const draft = ref(blank())
    const saving = ref(false)
    const applyTo = ref([])
    const applyMode = ref("replace")
    const withTemplate = ref(false)
    const applying = ref(false)
    const fromAcc = ref("")

    const current = computed(() => state.schemes.find(s => s.id === selId.value) || null)

    function select(s) {
      selId.value = s?.id || ""
      draft.value = s ? { ...JSON.parse(JSON.stringify(s)) } : blank()
      applyTo.value = []
    }
    watch(
      () => state.schemes,
      list => {
        if (selId.value && !list.some(s => s.id === selId.value)) select(null)
        if (!selId.value && list.length && !draft.value.name) select(list[0])
      },
      { immediate: true }
    )

    async function save() {
      if (!draft.value.name.trim()) return toast("方案名称不能为空", "err")
      if (!draft.value.targets.length) return toast("至少添加一个好友", "err")
      saving.value = true
      try {
        const r = await api("/schemes", { method: "POST", body: draft.value })
        await loadSchemes()
        select(state.schemes.find(s => s.id === r.scheme.id))
        toast("方案已保存", "ok")
      } catch (error) {
        toast(error.message, "err")
      } finally {
        saving.value = false
      }
    }

    async function remove() {
      if (!current.value) return
      if (!(await confirmBox({ title: `删除方案「${current.value.name}」`, text: "只删方案本身，已经套用过的账号不受影响。", okText: "删除", danger: true }))) return
      await api(`/schemes/${current.value.id}`, { method: "DELETE" }).catch(e => toast(e.message, "err"))
      await loadSchemes()
      select(state.schemes[0] || null)
    }

    async function fromAccount() {
      if (!fromAcc.value) return
      try {
        const r = await api("/schemes", { method: "POST", body: { fromAccount: fromAcc.value } })
        await loadSchemes()
        select(state.schemes.find(s => s.id === r.scheme.id))
        fromAcc.value = ""
        toast(`已从账号生成方案「${r.scheme.name}」`, "ok")
      } catch (error) {
        toast(error.message, "err")
      }
    }

    async function apply() {
      if (!current.value || !applyTo.value.length) return
      const names = applyTo.value.map(id => state.accounts.find(a => a.id === id)?.name).filter(Boolean)
      const ok = await confirmBox({
        title: "套用方案",
        text: `把「${current.value.name}」的 ${current.value.count} 个好友${applyMode.value === "merge" ? "合并进" : "替换掉"}：${names.join("、")} 的续火好友${withTemplate.value && current.value.messageTemplate ? "，并套用消息模板" : ""}。`,
        okText: "套用",
      })
      if (!ok) return
      applying.value = true
      let done = 0
      for (const id of applyTo.value) {
        try {
          await api(`/schemes/${current.value.id}/apply`, {
            method: "POST",
            body: { accountId: id, mode: applyMode.value, withTemplate: withTemplate.value },
          })
          done++
        } catch (error) {
          toast(error.message, "err")
        }
      }
      applying.value = false
      applyTo.value = []
      toast(`已套用到 ${done} 个账号`, "ok")
      loadAccounts()
    }

    const dirty = computed(() => {
      if (!current.value) return Boolean(draft.value.name || draft.value.targets.length)
      const pick = s => JSON.stringify({ n: s.name, t: s.targets.map(x => [x.name, x.alias || [], x.note || ""]), m: s.messageTemplate || "", o: s.note || "" })
      return pick(current.value) !== pick(draft.value)
    })

    const accountsWithTargets = computed(() => state.accounts.filter(a => a.targets?.length))

    return {
      state, selId, draft, saving, applyTo, applyMode, withTemplate, applying, fromAcc, current, dirty, accountsWithTargets,
      select, save, remove, fromAccount, apply, targetLabel, clockText, blank,
    }
  },
  template: `
<div class="page">
  <header class="page-head">
    <div>
      <h2>好友方案</h2>
      <p class="tip">把一套续火好友存成方案，换号、加新号时一键套用。删除账号时会自动备份成方案。</p>
    </div>
    <div class="row">
      <select v-model="fromAcc" class="sm-select">
        <option value="">从账号生成…</option>
        <option v-for="a in accountsWithTargets" :key="a.id" :value="a.id">{{ a.name }}（{{ a.targets.length }} 个）</option>
      </select>
      <button class="ghost" :disabled="!fromAcc" @click="fromAccount">生成</button>
      <button class="primary" @click="select(null)">＋ 新建方案</button>
    </div>
  </header>

  <div class="split">
    <div class="split-list">
      <button v-for="s in state.schemes" :key="s.id" class="list-item" :class="{ on: s.id === selId }" @click="select(s)">
        <b class="ellip">{{ s.name }}</b>
        <span class="tip ellip">{{ s.count }} 个好友{{ s.messageTemplate ? ' · 含模板' : '' }}{{ s.source ? ' · 来自 ' + s.source : '' }}</span>
        <span class="tip">{{ clockText(s.updatedAt) }}</span>
      </button>
      <div v-if="!state.schemes.length" class="empty sm-empty">
        <p class="tip">还没有方案</p>
      </div>
    </div>

    <div class="split-main card">
      <div class="grid2">
        <div><label>方案名称</label><input v-model="draft.name" maxlength="40" placeholder="例如：家人群"></div>
        <div><label>备注</label><input v-model="draft.note" maxlength="60" placeholder="可留空"></div>
      </div>
      <label>续火好友</label>
      <TargetsEditor v-model="draft.targets" />
      <label>消息模板（可留空；套用时可选是否一起套）</label>
      <textarea v-model="draft.messageTemplate" rows="2" placeholder="{{friend}} 早上好"></textarea>
      <div class="row mt">
        <button class="primary" :disabled="saving || !dirty" @click="save">{{ saving ? '保存中…' : (current ? '保存修改' : '创建方案') }}</button>
        <button v-if="current" class="danger" @click="remove">删除方案</button>
        <span class="tip" v-if="dirty">有未保存的修改</span>
      </div>

      <template v-if="current">
        <h4 class="sec">套用到账号</h4>
        <div class="pick-grid">
          <label v-for="a in state.accounts" :key="a.id" class="pick-item" :class="{ on: applyTo.includes(a.id) }">
            <input type="checkbox" :value="a.id" v-model="applyTo">
            <span class="grow minw0"><b>{{ a.name }}</b><span class="tip">现有 {{ a.targets?.length || 0 }} 个好友</span></span>
          </label>
        </div>
        <div class="row">
          <div class="seg"><button :class="{ on: applyMode === 'replace' }" @click="applyMode = 'replace'">替换</button><button :class="{ on: applyMode === 'merge' }" @click="applyMode = 'merge'">合并</button></div>
          <label class="check" v-if="current.messageTemplate"><input type="checkbox" v-model="withTemplate"> 连模板一起</label>
          <button class="primary sm" :disabled="!applyTo.length || applying || dirty" @click="apply">{{ applying ? '套用中…' : '套用到 ' + applyTo.length + ' 个账号' }}</button>
          <span class="tip" v-if="dirty">先保存修改再套用</span>
        </div>
      </template>
    </div>
  </div>
</div>
`,
}
