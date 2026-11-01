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
