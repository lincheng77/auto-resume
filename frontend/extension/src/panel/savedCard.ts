export interface SavedEvidence {
  identity: string;
  schoolNames?: string[];
  values: string[];
}

function compact(value: string): string {
  return value.normalize('NFKC').replace(/[\s年月日/.,，、:：\-]/g, '').toLowerCase();
}

/** 保存后只认同一张卡上的身份与写入证据；不以全页文本或退出编辑态代替核验。 */
export function verifySavedCard(cardTexts: readonly string[], evidence: SavedEvidence): boolean {
  if (!evidence.values.length) return false;
  const identity = compact(evidence.identity);
  const values = evidence.values.map(compact).filter(Boolean);
  return values.length === evidence.values.length && cardTexts.some((card) => {
    const text = compact(card);
    const names = evidence.schoolNames?.map(compact).filter(Boolean) ?? [];
    const matches = (value: string) => text.includes(value) ||
      (value === identity && names.some(name => text.includes(name)));
    return (!identity || matches(identity)) && values.every(matches);
  });
}
