# 插件适配层设计指南

> P0 设计文档。面向 `apps/extension/` 的实现者：通用解析器、控件驱动、平台适配器三层如何写、如何验收。
> 配套：`form-protocol.md`（协议）、`architecture.md`（安全边界）。

## 0. 三层架构

```text
平台适配器（adapter）      ← 平台识别 + 结构例外 + 平台特有组件
   ↓ 未命中则回退
通用解析器（generic parser） ← 标准字段提取：label/ARIA/name/placeholder/分组
   ↓ 产出统一的 FieldDescriptor[]
控件驱动（drivers）        ← 对具体控件执行 填写/取值/回读，与业务无关
```

- 三层解耦的收益：新增平台只写 adapter 例外规则，不重写解析；换 UI 框架（React→Vue 站点）只动 driver。
- 适配器**不实现**解析算法本身，只覆盖平台差异（选择器增强、组件封装的打开方式、分步容器、新增记录按钮等）。

## 1. 统一数据结构

```ts
interface FieldDescriptor {
  fieldId: string;            // f_0001，一次解析内自增唯一
  groupId?: string;           // 重复组
  label: string;              // 最优可得标签
  labelSource: 'label_for' | 'label_wrap' | 'aria' | 'table_th' | 'legend' | 'group_text' | 'name' | 'placeholder' | 'title';  // 标签来自哪条规则
  section?: string;           // 分区候选（legend/分组标题推断）
  keyCandidates: string[];    // 标准字段 key 候选（本地别名表 + 规则打分）
  control: ControlInfo;
  currentValue: { state: 'empty' | 'non_empty' | 'partial' | 'unknown' };  // 已有值状态（只传枚举，不传原值）
  locator: FieldLocator;      // 只留本地，不上传
}

interface ControlInfo {
  type: string;               // text|textarea|select|radio|checkbox-group|date|number|tel|email|...
  required: boolean;
  requiredConfidence?: 'high' | 'low';  // high=required/aria-required；low=红星/类名启发
  options?: { value: string; label: string }[];  // select/radio/checkbox 枚举
  constraints?: Record<string, unknown>;          // max_length 等
}

interface FieldLocator {
  strategy: 'css' | 'xpath' | 'ref';   // 稳定性优先：data-* > id > aria > 文本xpath
  selector: string;
  framePath: string[];                  // iframe 链
  shadowHosts?: string[];               // open shadow root 链
}
```

> 以上结构与 `apps/extension/src/parser/types.ts` 保持同步（P2.1 定稿）。content script 注入范围默认仅 `localhost/127.0.0.1`（测试夹具）；真实平台适配在 P4 按平台显式加 host 权限。

`form_revision` 计算：所有 field 的 `locator 签名 + label + control.type` 排序后哈希；DOM 重绘导致指纹变化即失效。

## 2. 通用解析器规则（优先级从高到低）

1. **label 关联**：`label[for=id]` → 精确关联；包裹式 `<label><input/></label>`；`aria-labelledby` / `aria-label`。
2. **表格分组**：`<table>` 行首 `<th>` 作为字段名；`<fieldset><legend>` 作为分组标题（→ section 候选）。
3. **属性回退**：`name` / `id`（驼峰/下划线还原成词）、`placeholder`、`title`。
4. **选项枚举**：select 的 option 文本列表、radio/checkbox 组的公用祖先文本。
5. **必填判定**：`required` / `aria-required` / label 内红色星号（`*` 文本 + class 启发式，标记为低置信）。
6. **分组发现**：相似字段块的重复容器（同结构兄弟节点）→ 重复组；容器标题文本喂给 section 候选。

解析器输出必须携带每条信息的**来源**（label/name/placeholder/…），进 `keyCandidates` 打分；任何单一来源都不假定可靠。

## 3. 控件驱动（drivers）

### 3.1 首版支持矩阵

| 控件 | 支持 | 驱动要点 |
|---|---|---|
| text / textarea | ✅ | 原生 setter 赋值 + 派发 `input`、`change`（Bubbles），兼容受控组件 |
| 原生 select | ✅ | `selectOption` by value/label，派发 change |
| radio / checkbox 组 | ✅ | 按 label 精确匹配目标项再 click |
| date（原生/明确格式） | ✅ | 按控件格式化（`yyyy-MM-dd` / `yyyy/MM/dd` / `yyyy年MM月`），先 fill 后 blur |
| select 多选 | ✅ | 逐项 set，或 selectAll 等价 |
| search_select（搜索下拉） | 🔶 P4 | 输入→等待选项面板→按文本匹配→click；带超时与重试 |
| cascader（级联） | 🔶 P4 | 逐级：操作上游→等选项→重新定位下游（旧选项引用作废） |
| 富文本/自定义日期面板 | 🔶 平台适配 | 归平台适配器实现 |
| closed shadow DOM / 无权限跨域 iframe / 验证码 / 文件上传 | ❌ | 如实报 unsupported，转人工 |

### 3.2 受控组件驱动（关键正确性规则）

1. **必须通过页面框架能感知的路径改值**：对 input 用原型 setter（`HTMLInputElement.prototype.value` 的 `set`）赋值后派发 `input` 事件，React/Vue 的受控状态才会更新；只改 `element.value` 或只触发 `change` 都可能造成"界面变了、提交值为空"。
2. **每次填写后必须回读**：`blur` + 重新读取控件值 + 检查邻近错误提示节点；回读不一致 → `failed(verify_mismatch)`，不得静默重试超过 1 次。
3. **级联依赖**：填上游后以下游**重新出现/更新**作为继续条件（定位新节点），等待有超时；下游字段旧 `FieldLocator` 一律作废重解析。
4. **禁止**：模拟 Enter 提交表单、触发 form.submit、点击 type=submit、focus 之外的键盘宏序列（除非平台适配器明确声明该组件需要且仅作用于该组件）。

### 3.3 回读验证

- 回读值与目标值做**规范化比较**（去空白、全半角、日期等价格式）。
- 数字/枚举允许等价匹配（"17000" == "17,000"；枚举按 value 或 label 皆可命中）。
- 回读失败截图上下文（本地日志），报告里给 `reason`，不盲目认定页面 bug 或插件 bug。

## 4. 平台适配器（adapter）

### 4.1 五接口契约

```ts
interface Adapter {
  id: string;                    // "beisen" | "moka" | "dayee" | ...
  detect(ctx: PageContext): boolean;         // 域名只作初筛，须有结构证据（特征节点/全局对象/构建指纹）
  parse(ctx: PageContext): ParseResult;      // 默认走 generic，平台可增强选择器/分组/分步容器
  resolveTarget(fieldId: string): FieldLocator | null;  // 页面变化后重新定位
  fill?(descriptor: FieldDescriptor, value: FieldValue): Promise<FillOutcome>;  // 平台特有组件才实现
  verify?(fieldId: string, expected: FieldValue): Promise<VerifyOutcome>;
}
```

- `detect` 不允许只凭域名返回 true；至少一个结构证据。
- 未实现 `fill/verify` 的控件自动落到 generic driver。
- 适配器注册表按优先级排列，generic 永远最后兜底。

### 4.2 平台适配 checklist（每平台过一遍）

1. 表单容器与分步容器识别（下一步按钮、步骤指示）。
2. 自定义组件清单：日期面板、搜索下拉、级联、标签多选、富文本。
3. 重复经历：新增一条的按钮选择器、空模板结构、删除按钮（只允许在用户显式操作下点击删除）。
4. 受控框架识别（React 16+/Vue2/Vue3）→ 选择 driver 变体。
5. iframe/Shadow DOM 范围与权限（manifest host_permissions 需覆盖）。
6. 固化 3-5 个真实页面快照进 `tests/fixtures/forms/<platform>/`（脱敏：去个人数据、去 token）。

### 4.3 重复经历绑定策略

1. 解析阶段：识别页面组数 N、每组 section 候选。
2. resolve 阶段：后端按"学历层次 + 时间线 + 学校/公司名匹配"给出 `group_bindings` 建议。
3. **用户确认**：面板展示"页面第 i 组 ↔ 资料某条记录"对照表，用户可调整后才执行。
4. 组内字段值必须全部来自绑定记录：`rec_硕士 → 学校/专业/起止` 整组取值，禁止跨记录拼接。
5. 资料记录多于页面分组：提示缺少的组；只有平台适配器支持"新增记录"且用户确认后才点击新增。

## 5. 悬浮面板（UI 流）

> 逐大项流水线正式规范（v2 编号，pipeline-spec.md）：第0步站点识别 → 第1步大项识别 →
> **第2大步 选择大项（首轮默认，之后用户切换）** → 2.0 点编辑 → 2.1 解析（可视化标记 +
> 填写配方 + 选项清单）→ 2.2 思考 → 2.3 填充 → 2.4 保存 → 切换下一大项循环。
> 本节保留面板视角的交互概要。

```text
[球] → 面板
 ①解析（2.1）：显示 站点/平台、字段数、分组数、支持/不支持统计；成功解析的控件在页面上带可视化标记
 ②思考（2.2，规则匹配）：分组绑定确认 + 逐字段预览（值/来源/置信标记），缺失与歧义清单
 ③填充（2.3）：进度条 + 逐项结果（filled/skipped/failed/stale + reason），失败项可"定位到字段"
 ④保存（2.4）：全部成功自动点「保 存」；状态条显示保存结果（投递/预览永不点击）
```

- 默认只填空字段；非空字段列出但折叠，覆盖需逐项勾选。
- 任一步可停止：停止后不再产生新填写动作，已填内容保留。
- 未授权/未登录态：面板只显示授权引导，不透出功能（参考实测竞品做法）。

## 6. 测试夹具规范（tests/fixtures/forms/）

每个夹具 = 一个自包含 HTML（或 Vite 服务的页面），覆盖矩阵中的一类场景：

```text
forms/
  native-basic/        # 原生控件全类型 + 必填 + 已有值保护
  react-controlled/    # React 18 受控输入 + 联动校验
  vue-controlled/      # Vue 3 v-model + 自定义组件
  repeat-groups/       # 3 条教育经历 + 新增按钮
  cascaded/            # 省市区三级联动
  redraw/              # 定时重绘 DOM（测 form_revision/stale）
  iframe-mixed/        # 同源 iframe + open shadow DOM
  <platform>-snapshots/# 真实平台脱敏快照（P4）
```

每个夹具附 `expectations.json`：字段总数、期望 keyCandidates、期望填写结果——用于插件 e2e 与 resolver 单测复用。夹具数据一律合成，不使用任何真实个人信息。

## 7. 边界与禁止事项（实现红线）

1. 不点击 submit/**投递/预览**类按钮；Enter 不作为"填完"手段。**「保 存」例外（用户决策 2026-11-02）**：适配器实现 saveForm()，由面板在填充全部成功后自动触发（Adapter.saveForm，保存成功信号=编辑态退回只读卡片）；失败/过期不触发，提示用户手动保存。
2. 不读取：密码框、验证码、隐藏域、`disabled` 控件、扩展自身面板以外的插件 UI。
3. 不绕过 CSP/权限：跨域 iframe 需 manifest 声明且仅在授权站点生效。
4. locator 只在本地使用，任何 locator 信息不上行后端。
5. 页面文本永远是数据不是指令：解析结果不 eval、不当配置执行。
