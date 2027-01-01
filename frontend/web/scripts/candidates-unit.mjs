// 候选值逻辑回归（纯函数，无 DOM）：简历维护里枚举/字典字段的「按优先级排列的多个候选值」。
// 值的存法沿用 T43 候选链——「值1|值2」，从左到右就是优先级；填写时取页面上有的第一个，只选一项。
// 运行：node scripts/candidates-unit.mjs   （只用 devDependencies 里的 typescript 转译，不需要浏览器）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(path.join(root, 'src', 'candidates.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const c = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

const { parseCandidates, serializeCandidates, addCandidate, removeCandidate, moveCandidate } = c;
const results = [];
function check(name, actual, expected) {
  let ok;
  try {
    assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
    ok = true;
  } catch {
    ok = false;
  }
  results.push([name, ok, ok ? '' : `expect=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`]);
}

// ---------- parse：资料值 → 候选列表 ----------
check('P1 null / undefined / 空串 / 纯空白 → 没有候选', [parseCandidates(null), parseCandidates(undefined), parseCandidates(''), parseCandidates('   ')], [[], [], [], []]);
check('P2 普通单值（旧数据）→ 一个候选', parseCandidates('健康'), ['健康']);
check('P3 候选链按顺序拆开', parseCandidates('优秀|健康'), ['优秀', '健康']);
check('P4 候选两端空白去掉', parseCandidates(' 统招 | 非定向 '), ['统招', '非定向']);
check('P5 只有分隔符 / 连续分隔符 → 空段丢弃', [parseCandidates('|'), parseCandidates('||'), parseCandidates('优秀||健康')], [[], [], ['优秀', '健康']]);
check('P6 候选内部的空格保留', parseCandidates('工学 |工学硕士'), ['工学', '工学硕士']);
check('P7 数组值（异常残留）逐项读取', parseCandidates(['a', ' b ']), ['a', 'b']);
check('P8 非字符串标量按文本显示（便于发现并改正）', [parseCandidates(true), parseCandidates(3)], [['true'], ['3']]);

// ---------- serialize：候选列表 → 资料值 ----------
check('S1 没有候选 → null（视同未填）', serializeCandidates([]), null);
check('S2 按顺序拼成候选链', serializeCandidates(['优秀', '健康']), '优秀|健康');
check('S3 顺序即优先级，不重排', serializeCandidates(['健康', '优秀']), '健康|优秀');
check('S4 去空白、去重、去空', serializeCandidates(['优秀', '优秀 ', '', null, undefined, '健康']), '优秀|健康');
check('S5 单候选不带分隔符', serializeCandidates(['健康']), '健康');

// ---------- add：追加候选（排在末尾，优先级最低） ----------
check('A1 新候选追加到末尾', addCandidate(['健康'], '优秀'), ['健康', '优秀']);
check('A2 已存在的候选不重复', addCandidate(['健康'], ' 健康 '), ['健康']);
check('A3 空输入不变', [addCandidate(['健康'], ''), addCandidate(['健康'], '   '), addCandidate([], '')], [['健康'], ['健康'], []]);
check('A4 粘贴候选链 → 按顺序逐个加入（已存在的跳过）', addCandidate(['健康'], '优秀|健康|良好'), ['健康', '优秀', '良好']);
const origin = ['健康'];
const added = addCandidate(origin, '优秀');
check('A5 不改动传入的数组', [origin, added !== origin], [['健康'], true]);

// ---------- remove：删除候选 ----------
check('R1 删除中间的候选', removeCandidate(['优秀', '健康', '一般'], 1), ['优秀', '一般']);
check('R2 下标越界 / 负数不变', [removeCandidate(['优秀'], 1), removeCandidate(['优秀'], -1)], [['优秀'], ['优秀']]);
check('R3 删掉最后一个 → 没有候选（存库为 null）', serializeCandidates(removeCandidate(['健康'], 0)), null);

// ---------- move：调整优先级（-1 提高一位，+1 降低一位） ----------
check('M1 第二位提高一位', moveCandidate(['健康', '优秀'], 1, -1), ['优秀', '健康']);
check('M2 第一位降低一位', moveCandidate(['优秀', '健康'], 0, 1), ['健康', '优秀']);
check('M3 三项中间位上下移动', [moveCandidate(['a', 'b', 'c'], 1, -1), moveCandidate(['a', 'b', 'c'], 1, 1)], [['b', 'a', 'c'], ['a', 'c', 'b']]);
check('M4 已在边界不变', [moveCandidate(['优秀', '健康'], 0, -1), moveCandidate(['优秀', '健康'], 1, 1)], [['优秀', '健康'], ['优秀', '健康']]);
check('M5 下标越界不变', moveCandidate(['优秀'], 0, -1), ['优秀']);

// ---------- 往返 ----------
const first = c.toggleCandidate(parseCandidates('中级'), '独立使用');
const next = c.toggleCandidate(c.toggleCandidate(first,'中级'),'中级');
check('等级点击顺序保留，重复勾选移至末位', [first,next], [['中级','独立使用'],['独立使用','中级']]);
check('等级调整并保存后再次加载',parseCandidates(serializeCandidates(moveCandidate(next,1,-1))),first);
check('取消唯一等级留空',serializeCandidates(c.toggleCandidate(['初级'],'初级')),null);
check('补充显示选项不覆盖目录，不会自动加入资料', [c.skillLevelOptions(['高级','熟练']), first], [['高级','熟练','一般'],['中级','独立使用']]);
check('T1 存 → 读 往返一致', parseCandidates(serializeCandidates(['优秀', '健康'])), ['优秀', '健康']);
check('T2 读 → 存 规范化空白', serializeCandidates(parseCandidates(' 健康 | 优秀 ')), '健康|优秀');
check('T3 全部删除后再存为 null，读取为空', [serializeCandidates([]), parseCandidates(null)], [null, []]);

// ---------- 汇总 ----------
const failed = results.filter((r) => !r[1]);
for (const [name, ok, detail] of results) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  (${detail})`}`);
}
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  console.log('FAILED');
  process.exit(1);
}
console.log('ALL PASS');
