// 分类下的叶子是具体证书。部分模板则把证书名放在父级，以短横线代表唯一子项。
export function certificateKey(raw: string) {
  const key = raw.normalize('NFKC').replace(/\s/g, '').toLowerCase();
  // 只合并考试体系和级别均吻合的标准简称，不能一律去掉括号（等级、方向可能不同）。
  const cet = /^大学英语([四六])级(?:\(cet-?([46])\))?$/.exec(key);
  if (cet && (!cet[2] || cet[2] === (cet[1] === '四' ? '4' : '6'))) return 'cet-' + (cet[1] === '四' ? '4' : '6');
  return key.replace(/^cet([46])$/, 'cet-$1');
}

export function certificateOption(parent: string, leaf: string, value: string): boolean {
  const requested = certificateKey(value);
  return !!requested && requested !== '-' && certificateKey(leaf === '-' ? parent : leaf) === requested;
}

export const otherLabel = /^其[他它]证书(?:名称)?$/;
export const certLabel = /^(证书名称|资格证书|职称\/资格证书|资格证书\/职称)$/;
export const dateLabel = /^(获证|取证|获得)(日期|时间)$/;

export function savedCertificate(values: [string, string][]) {
  const get = (label: RegExp) => values.filter(([k, v]) => label.test(k) && v.trim()).map(([, v]) => v);
  const names = get(certLabel);
  const others = get(otherLabel);
  if (others.length === 1 && (!names.length || (names.length === 1 && /^其[他它]$/.test(names[0])))) return others[0];
  return names.length === 1 && !others.length ? names[0] : '';
}

export function certificateBlock(name: string, archive: string[], page: string[]): string {
  const key = certificateKey(name);
  if (!key || /^第\d+条$/.test(key)) return '缺少名称';
  if (page.some(n => !certificateKey(n))) return '网页记录待核';
  if (page.some(n => certificateKey(n) === key)) return '网页已有';
  if (archive.filter(n => certificateKey(n) === key).length !== 1) return '档案同名';
  return '';
}
