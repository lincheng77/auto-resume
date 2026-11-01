# 字段字典初稿（v0，16 分区）

> 来源：来个简历闪填管理端（cv.playoffer.cn/resumes）实测快照。用途：auto-resume 的 field_definitions 初始数据 + 管理端/插件的字段协议基础。
> 标注【推】的分区/字段为同类结构推断，未逐字段核对；其余为快照实测。
>
> **⚠️ 定位变更（2026-11-01）**：本文已转为**调研底稿**。正式字段定义以 `docs/field-catalog-v1.json` 为准（16 分区 / 256 个唯一字段 / 程序校验无重复 key）；本文的"400+"指竞品单份资料展开多条经历后的字段实例量级，不是唯一字段数。两者差异源于：目录对推断分区做了明确产品定义、补充了学位/卷期等字段、并将部分原字段拆分。

## 控件类型约定

`text` 单行文本 ｜ `textarea` 多行 ｜ `select` 下拉 ｜ `number` 数字(spin) ｜ `date` 日期 ｜ `cascader` 级联(省市区/行业/学科目录) ｜ `multiselect` 多选 ｜ `bool` 是/否

通用推导规则：`起止时间 = 开始时间 ~ 结束时间`（自动拼接）；`年龄 = 今天 - 出生日期`；个人信息中的"毕业院校/毕业专业/最高学历"自动取教育背景第 1 条。

## 1. basics 个人信息（~60 字段，实测）

姓名、姓名拼音(text)、英文姓名(text)、性别(select)、电话(text)、邮箱(text)、出生日期(date)、年龄(number,推导)、国籍(text)、民族(text)、政治面貌(select)、婚姻状况(select)、证件类型(select)、身份证号(text)、现居住地址(cascader 省/市/区)、籍贯(cascader)、生源地(cascader)、户口性质(select: 城镇/农村)、户口所在地(cascader)、最高学历(select)、学位(select)、毕业院校(text,推导)、毕业专业(text,推导)、学习形式(select: 全日制/非全日制)、毕业时间(date)、是否应届生(bool)、工作状态(select: 在校/在职…)、工作年限(number)、上一家公司(text)、微信号(text)、QQ号(text)、个人主页/作品链接(text)、英语等级(select: CET-4/CET-6/TOEFL/IELTS…)、高考时间(date)、高考分数(number)、高考科目(text)、专业技术职级(select)、紧急联系人姓名(text)、紧急联系人关系(select)、紧急联系电话(text)、邮政编码(text)、健康状况(select)、是否有长期病史(bool)、是否有犯罪记录(bool)、是否服兵役(bool)、是否退伍军人(bool)、血型(select)、入党时间(date)、是否保研(bool)、是否有留学经历(bool)、是否贫困生(bool)、是否色弱(bool)、入团/入党时间(date)、档案所在地(cascader)、身高(number cm)、体重(number kg)、自我介绍（自我评价）(textarea)、个人优势(textarea)、兴趣爱好(textarea)、职业规划(textarea)、是否具有境外身份(bool)

## 2. intention 求职意向（12 字段，实测）

目标岗位(text)、期望行业(cascader 行业目录)、当前行业(cascader)、预计入职时间(date)、期望城市(multiselect ≤5 + "任意城市"bool)、面试城市(cascader)、期望薪资(number 月)、期望年薪(number)、当前薪资(number 月)、是否有亲人在当前求职公司(bool)、招聘信息来源(select: 公众号/招聘网站/内推…)、是否接受调剂(bool)

## 3. education 教育背景（重复分组，~38 字段/条，实测 3 条）

学校(text)、学历(select: 高中/本科/硕士研究生/博士研究生)、是否专升本(bool)、院系(text)、专业(text)、专业类别(cascader 教育部学科目录三级)、学校城市(cascader)、学校类型(select: 普通本科/985/211/其他)、学历状态(select: 在读/毕业/肄业)、学制（年）(text)、入学时间(date)、毕业时间(date)、起止时间(text,推导)、学历授予日期(date)、学位(select: 学士/硕士/博士)、学位类型(select: 学术学位/专业学位)、学位类别(select: 工学硕士…)、教育方式(select: 全日制/非全日制/函授)、招生类别(select: 统招/单招/专升本/定向)、是否统招(bool)、成绩绩点(number 1位小数)、挂科数(number)、班级排名(number %)、专业排名(number %)、专业人数(number)、学历证书编号(text)、学位证书编号(text)、学号(text)、导师姓名(text)、实验室名称(text)、是否国家重点实验室(bool)、是否联合培养(bool)、辅导员姓名(text)、辅导员联系方式(text)、是否海外学校(bool)、教育描述(textarea)、专业描述(textarea)、专业课程(textarea)、研究方向(text)、毕业论文(text)

保存时按学历层次从高到低自动排序；支持手动"上移"。

## 4. internship 实习经历（重复分组，~16 字段/条，实测）

实习公司(text)、公司规模(select)、是否海外经历(bool)、部门(text)、实习职位(text)、开始时间(date)、结束时间(date)、起止时间(text,推导)、实习地址(cascader)、所属行业(select)、用工性质(select: 实习/兼职/外包)、职位年薪(number)、证明人姓名(text)、证明人联系方式(text)、证明人职位(text)、实习描述(textarea)、离职原因(textarea)

## 5. project 项目经历（重复分组，~15 字段/条，实测）

项目名称(text)、团队规模(select: 1-5人…)、是否海外经历(bool)、项目职务(text)、实践方式(select: 个人项目/团队项目…)、开始时间(date)、结束时间(date)、起止时间(text,推导)、项目地址(cascader)、项目链接(text)、证明人姓名(text)、证明人联系方式(text)、证明人职位(text)、项目描述(textarea)、项目职责(textarea)、项目成果(textarea)

## 6. campus 校园经历（重复分组，8 字段/条，实测）

组织名称(text)、级别(select: 院系级/校级…)、职位(text)、开始时间(date)、结束时间(date)、起止时间(text,推导)、工作内容(textarea)、本人职责(textarea)

## 7. work 工作经历（重复分组，~17 字段/条）

结构与实习经历同构：公司、公司规模(select)、是否海外经历(bool)、部门、职位、开始/结束/起止时间、实习地址→工作地址(cascader)、所属行业、用工性质、职位年薪、证明人三件套、工作描述(textarea)、离职原因(textarea)【推：与快照第 7 区开头一致，尾部未逐字核对】

## 8. social_practice 社会实践（重复分组）

实测账号未新增。结构【推】同校园经历。

## 9. skills 技能专长（4 字段，实测计数）

实测账号 4/4 已填。具体字段结构未逐条读取【推】：技能名称(text)、熟练程度(select) 等，落地前核对。

## 10. certificates 证书（重复分组，8 字段/条，实测 2 条 16 字段）

字段结构未逐条读取【推】：证书名称、证书等级/类别(select)、颁发机构、证书编号、获得时间(date)、有效期、证书描述、附件。

## 11. language 外语能力（7 字段，实测计数）

字段结构未逐条读取【推】：语种(select)、考试类型(select: CET/TOEFL/IELTS…)、总分(number)、单项分(text)、获得时间(date)、证书编号、备注。

## 12. family 家庭情况（重复分组，13 字段/人，实测 2 人）

姓名(text)、关系(select: 父亲/母亲…)、性别(select)、教育程度(select)、民族(text)、身份证号(text)、出生日期(date)、年龄(text,推导)、联系电话(text)、工作单位(text)、职位(text)、政治面貌(select)、联系地址(cascader)

## 13. awards 获奖经历（奖学金）（重复分组，9 字段/条，实测）

奖项名称(text)、颁发机构(text)、获奖时间(date)、结束时间(date)、起止时间(text,推导)、奖项级别(select: 国家级/省级/校级)、奖励类型(select: 个人/团体)、奖励等级(select: 一/二/三等/特等/优秀/其他)、获奖描述(textarea)

## 14. patents 专利信息（重复分组，6 字段/条，实测）

专利名称(text)、专利号(text)、申请日期(date)、专利状态(select: 公开/授权…)、发明人(text: "第 N 发明人")、专利描述(textarea)

## 15. papers 论文发表（重复分组，11 字段/条，实测）

论文标题(text)、发表期刊(text)、作者(text)、期刊卷期(text)、影响因子(number)、刊物等级(select: SCI/EI/核心…)、作者顺序(select: 第一作者…)、发表时间(date)、DOI号(text)、论文链接(text)、论文摘要(textarea)

## 16. training 培训经历（重复分组）

实测账号未新增。结构【推】同教育背景精简版：培训机构、课程名称、开始/结束/起止时间、地点、证书、描述。

## 汇总统计

| 分区 | 字段数(估) | 分组 | 实测程度 |
|---|---|---|---|
| 个人信息 | 60 | - | 全量实测 |
| 求职意向 | 12 | - | 全量实测 |
| 教育背景 | 38/条 | ✅ | 全量实测 |
| 实习经历 | 17/条 | ✅ | 全量实测 |
| 项目经历 | 16/条 | ✅ | 全量实测 |
| 校园经历 | 8/条 | ✅ | 全量实测 |
| 工作经历 | 17/条 | ✅ | 结构实测 |
| 社会实践 | ~8/条 | ✅ | 推断 |
| 技能专长 | 4 | - | 计数实测 |
| 证书 | 8/条 | ✅ | 推断 |
| 外语能力 | 7 | - | 推断 |
| 家庭情况 | 13/条 | ✅ | 全量实测 |
| 获奖经历 | 9/条 | ✅ | 全量实测 |
| 专利信息 | 6/条 | ✅ | 全量实测 |
| 论文发表 | 11/条 | ✅ | 全量实测 |
| 培训经历 | ~7/条 | ✅ | 推断 |

总计约 **400+ 字段**（含重复分组的每条记录字段），与来个简历完成度统计"323/406"量级一致。

## 落地备注（给后续规划）

1. 每字段除标签/类型外，还需：**placeholder、说明文字、别名词表、是否可推导、推导规则、是否敏感**（身份证/家庭信息标记 sensitive，管理端提示"敏感信息可按需填写"——来个简历原话）。
2. 分区分两批交付：第一批 basics/intention/education/work/internship/project/skills+certificates；第二批其余。
3. `multiselect`（期望城市）和 `cascader`（省市区、学科目录）需要字典表数据源（行政区划、教育部学科目录、行业目录）。
