# 智联网申真站 DOM 校准笔记（P4.2 输入）

> 2026-11-01 主会话在 Playwright 浏览器（登录态）实测采集。只读分析 + 弹层结构采集 + 一次级联点选实验（已取消，未保存任何数据）。
> 用途：P4.2 将本笔记的选择器/交互规则写入 drivers/panel.ts 与 zhaopin-campus.ts，并同步夹具结构。

## 1. 组件库判定（关键结论）

智联编辑态表单 = **Vue + Element Plus**（el-form / el-select / el-date-picker）+ **智联自研 `s-cascader`**（地区级联）。表单行 = `.el-form-item`（必填加 `is-required`），行标签 `.el-form-item__label`。

## 2. 三类控件结构

### 2.1 el-select（证件类型/性别/民族/政治面貌/学历/健康/婚姻/生育…）

- 触发：`.el-select.apply-form-select__node` 内 input
- 弹层：`.el-select-dropdown.el-popper`，挂 body 级，**position:fixed**
- 选项：`.el-select-dropdown__item`，选中态 `.selected`
- **可见性判定陷阱**：fixed 元素 `offsetParent===null`——必须用 `getBoundingClientRect>0 + computedStyle(display/visibility/opacity)` 判定（P4.1 驱动需按此修正）
- **placeholder 陷阱**：已选值的 select，placeholder=当前值（性别显示"男"）——placeholder 不可作定位器，必须**按行标签（.el-form-item__label 文本）定位行内 input**

### 2.2 日期（出生日期/学历证明时间…）

- 触发：`.el-date-editor.el-input` 内 input
- 面板：`.el-picker-panel.el-date-picker.el-popper`；头部 `.el-date-picker__header`（如"1998 年 7 月"）；翻页 `.el-picker-panel__icon-btn`（双箭头=年、单箭头=月）
- **驱动策略**：el-date-editor 默认可输入——P4.2 优先试"直接 fill(YYYY-MM-DD)+Enter/blur 回读"，失败再驱动面板（面板需目标年月与当前展示年月的差值翻页算法）

### 2.3 地区级联（籍贯/现居住城市/家庭住址…）——自研 s-cascader

- 触发：`.el-input.apply-form-input__node` 内 input（籍贯的 placeholder 是**通用文案"请按照要求填写"**，再次证明必须按行标签定位）
- 弹层三级：`.s-cascader__first-level / __second-level / __third-level`（各含 `s-scrollbar__wrap`）
- 选项：`.s-cascader__option`（选中 `--selected`），文本 `.s-cascader__option-content`，箭头图标 `.s-cascader__option-icon`
- 第三级可能是按钮列表：`.s-cascader__select-options` 内 `.s-cascader__select-button-wrapper`
- 值格式：`河南-郑州-高新区`（**简称连字符串**）——与资料侧"河南省/郑州市/郑州高新技术产业开发区"需要段名等价匹配（P4.1 的 regionSegmentEquivalent 已备）

## 3. 交互实验结论

- 一次完整的 L1(河南)→L2(郑州)→L3(高新) 点选全部命中**可见选项**——DOM 结构与等待节奏可行
- 但目标输入框值未更新：疑似残留的旧面板（之前打开的现居住城市级联未关）导致点选写入错面板。**驱动必须：打开目标面板前先关全部已开弹层（Escape/点空白），且每次点选后断言目标行 input 值变化**
- 事件序列：原生 `.click()` 能触发选项（选项能被点中），值绑定未证实——若值不更新，改派 `pointerdown/pointerup` 或 `mousedown/mouseup` 序列再验

## 4. 个人信息编辑态字段清单（placeholder 实测）

姓名/请选择您的证件类型/证件号码/请选择您的出生日期/性别(placeholder=当前值)/请按照要求填写(籍贯!)/请选择民族/请选择您的政治面貌/请选择最高学历是否统招/请选择最高学历/请填写学历证明时间(境内…落款时间)/请选择您的健康状况/请填写您的身高/请填写您的体重/请选择您的婚姻状况/请选择生育状况/请选择(手机区号)/请准确填写您的手机号码/请选择您的现居住城市/请填写有效的电子邮箱地址/请输入您的紧急联系电话/请填写您的紧急联系人姓名/请填写详细地址，省-市-区/县-路/请选择过往是否签订劳动合同…/是否在2026年1月1日-2027年7月31日间落实机关事业单位…

## 5. P4.2 改造清单（给执行者的输入）

1. drivers/panel.ts：el-select 模式（body 级 el-popper + fixed 可见性判定 + 选项 .el-select-dropdown__item）；s-cascader 三级模式；日期 fill-first 策略 + 面板翻页算法兜底
2. 打开面板前清场（关已开弹层）+ 点选后断言目标行值（防串面板）
3. zhaopin-campus.ts：行定位基于 .el-form-item__label 文本（placeholder 不可靠）
4. 夹具 zhaopin-like：结构改为 el-form-item/el-select-dropdown/s-cascader 真实类名（保留合成数据）
5. 值绑定失败时的 pointer 事件序列备选

## 6. 学习经历分区校准（2026-11-02 补采，P4.3 输入）

编辑态 13 行（.el-form-item）：

| 行标签 | 控件 | 类型 |
|---|---|---|
| 学校名称 | el-input--suffix，placeholder"请填写学校全称" | **search_select：Element Plus autocomplete** |
| 入学时间 / 毕业时间 | el-date-editor | date_panel |
| 学制时间 / 受教育类型 / 学位 / 学历 / 是否有补考情况 | el-input--suffix | panel_select |
| 本教育阶段是否为2027年应届毕业生（超长标签含时间窗） | el-input--suffix | panel_select（application 级语义） |
| 研究方向 / 院系 / 专业课程 | el-input | text |
| 专业（label 超长："请填写专业名称，所填专业须与毕业证/…一致"） | el-input--suffix | **已实测（11-02）：同为 autocomplete search_select**——键入"软件"出建议（软件工程/软件技术/…），P4.3 fillAutocomplete 直接适用 |

- **学校 autocomplete 实测**：focus + 原生 setter 键入"郑州" + input 事件 → 1.2s 内出现 `el-autocomplete-suggestion el-popper`（apply-autocomplete 类前缀），建议项为 `li/[class*=item]`（郑州大学/郑州财经学院/…）。驱动=search_select：清场→键入→轮询建议面板→归一化匹配→pointerTap 选项→断言行值
- 重复条目新增按钮文本=「添加」；多条教育经历=多组同构表单（每条自带添加/删除）
- 长标签处理：parser 的 label 归一化需容忍"括号补充说明"（"本教育阶段是否为2027年应届毕业生（毕业时间在…）"→主标签+括注拆分，matching 已有去括注归一化）

## 7. P4.3 改造清单（给执行者）

1. drivers/panel.ts 新增 `fillAutocomplete(input, text)`：search_select 驱动（键入→el-autocomplete-suggestion 匹配→pointerTap→断言）
2. parser 识别：`.el-autocomplete` 或 el-input--suffix 且键入出建议 → search_select 类型
3. zhaopin-campus.ts：学习经历分区表单=多组同构+「添加」按钮（只读已有条目优先，新增待用户确认后点「添加」）
4. 夹具补学习经历分区（autocomplete+添加按钮）

## §8 网申锁定与表单模板情报（2026-11-07 实测）

### 8.1 网申锁定信号
`POST /api/scrd/resume/detail` 响应含 `modifyPermission`：
- `canModify: false, reason: "该公司下职位已全部下线，无法修改简历"` → 简历被平台锁定；
  表现：点「编辑」后 `.el-form` **骨架+label 渲染但 input/textarea/select 全部不挂载**（inputCount=0），
  且可能渲染出重复的 form 骨架。此时 enterEdit 的「表单出现」判定会超时——
  未来适配器可读页面状态提前识别并在面板提示「该网申已锁定（职位下线）」而非报编辑失败。
- 职位下线是常态（招聘周期），E2E 前先确认网申仍开放。

### 8.2 表单模板接口（字段内部名/条件依赖一手来源）
同一响应 `data.template.moduleList[]` 给出**全部分区的字段定义**：
`field_name`（内部稳定名，如 姓名=name、学制时间=FIELD1119、受教育类型=edu_type、
专业=major_name）、`item_type`（控件类型编码：1 文本/3 下拉/6 日期/8 自动完成/9 语义搜索/
11 文件上传/14,18 日期变体/31 地区级联/55,56 语言证书）、`relate_field`+`relate_content`
（条件依赖，如 FIELD1104 起始时间仅当 FIELD1097=1 显示）。
用途：适配器字段对齐的一手校准资料（比 DOM 反推可靠）；条件依赖图可用于 T12 预判条件字段。

## §9 跨公司模板差异（2026-11-07 监控中心 cid=10146014 实测）

### 9.1 分区名可自定义（detect 陷阱·事故#12）
同平台不同公司的模板分区名不同：大商所「学习经历」↔ 监控中心「教育背景」。
平台模板接口的 alias_caption/caption 双名（学习经历/教育经历）即证据。
detect 的结构证据已放宽为：个人信息 + 教育分区任一（学习经历/教育背景/教育经历）；
SECTION_MAP 补了 7 个新分区别名（见 zhaopin-campus.ts 2026-11-07 注释）。

### 9.2 编辑表单懒挂载（parse 竞态）
监控中心模板点「编辑」后控件逐个挂载（~300ms 内 22 个）；hasEditForm 见到第一个
input 即放行会让 parse 扫空并缓存 0 字段（表象：无报错、进度走完、字段恒 0——
极具迷惑性）。enterEdit 已加稳定窗口（控件数连续两次采样一致且 >0）。

### 9.3 教育背景=固定两槽（T14 立项依据）
监控中心「教育背景」不是重复组列表（无「添加」按钮），而是**固定两槽**：
第一学历/最高学历各 5 字段（开始时间/毕业时间/学历/学校/专业，全为 date/text 键入式）。
label 前缀即槽位语义（「第一学历学校」「最高学历学校」…）。
→ 匹配层需"前缀槽位"概念：第一学历→教育记录中最早非高中记录；最高学历→最高水平记录。

### 9.4 杂项
- 部分下拉（是否海归）单击/键盘均不开，dblclick 才开——真站 popper 状态偶发锁死，人工兜底手法。
- 户籍所在地/计算机水平/英语水平在此模板为纯文本框（其他模板多为选择/级联）——控件形态也随模板变化。
- 本机隧道端口 8320→8321（Windows 僵尸 socket；扩展 API_BASE 已切，host_permissions 为通配无需改）。
